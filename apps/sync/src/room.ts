import type { DocumentStore } from "@lockstep/db/store";
import {
  type AwarenessEntry,
  CloseCode,
  encode,
  encodeAwarenessUpdate,
  type Message,
} from "@lockstep/protocol";
import * as Y from "yjs";
import { AckLedger } from "./acks.ts";
import { CompactionQueue, Compactor } from "./compactor.ts";
import { type Logger, silentLogger } from "./log.ts";
import { noopPersistenceMetrics, type PersistenceMetrics } from "./metrics.ts";
import { DamagedDocumentError, restore, UnknownDocumentError } from "./restore.ts";
import { type LostReason, RoomWriter } from "./writer.ts";

/** What a room needs from a connection: somewhere to send frames. */
export interface RoomMember {
  /** `type` is the frame's message type, for the metrics. */
  deliver(frame: Uint8Array, type: Message["type"]): void;
  /** The room is gone from this server: close the connection. */
  evict(code: number, reason: string): void;
}

/** Where rooms are saved. Without it, they live only in memory. */
export interface Persistence {
  readonly store: DocumentStore;
  readonly flushIntervalMs: number;
  readonly flushMaxBytes: number;
  readonly maxUnsavedBytes: number;
  readonly compactRows: number;
  readonly compactBytes: number;
  /** How long a room stays in memory after the last client leaves. */
  readonly roomIdleMs: number;
  readonly log?: Logger;
  readonly metrics?: PersistenceMetrics;
}

/** A loaded document, and what its room needs to save it. */
export interface SavedRoom extends Persistence {
  readonly docId: string;
  readonly doc: Y.Doc;
  readonly epoch: number;
  /** How many updates were loaded on top of the snapshot, and their size. */
  readonly rows: number;
  readonly bytes: number;
  readonly queue: CompactionQueue;
  /** Runs when this server may no longer write the document. */
  readonly onLost: () => void;
  /** Runs when nobody has been here for `roomIdleMs` and everything is stored. */
  readonly onIdle: () => void;
}

/**
 * One document's in-memory state and the connections editing it.
 *
 * With persistence, updates are saved in batches and acknowledged once they're
 * stored (RFC 0002). Once nobody has been in the room for a while, it's freed.
 * Without persistence it never is, because memory holds the only copy.
 */
export class Room {
  readonly doc: Y.Doc;
  readonly maxDocBytes: number;
  private readonly members = new Set<RoomMember>();
  /** The encoded document size at the last exact measurement. */
  private measuredBytes: number;
  /** Bytes of updates applied since then: an upper bound on growth, since deletes count too. */
  private pendingBytes = 0;
  /** The size in the last doc-meta broadcast. */
  private announcedBytes: number;
  private readonly acks = new AckLedger<RoomMember>();
  private readonly writer: RoomWriter | undefined;
  private readonly compactor: Compactor | undefined;
  private readonly saved: SavedRoom | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The idle time has passed, but something still had to be stored. */
  private expired = false;
  private stopped = false;

  /** Without `saved`, the document starts empty and lives only in memory. */
  constructor(maxDocBytes: number, saved?: SavedRoom) {
    this.maxDocBytes = maxDocBytes;
    this.doc = saved?.doc ?? new Y.Doc();
    this.saved = saved;
    const log = saved?.log ?? silentLogger;
    const metrics = saved?.metrics ?? noopPersistenceMetrics;
    this.compactor = saved && new Compactor({ ...saved, log, metrics });
    this.writer =
      saved &&
      new RoomWriter({
        ...saved,
        log,
        metrics,
        onCommit: (batch, seq, bytes) => {
          for (const member of this.acks.stored(batch)) this.sendAck(member);
          this.compactor?.stored(seq, bytes);
          if (this.expired) this.freeIfStored();
        },
        onLost: (reason) => {
          metrics.writerLost(reason);
          this.stop();
          saved.onLost();
          this.evictAll(reason);
        },
      });
    this.measuredBytes = Y.encodeStateAsUpdate(this.doc).length;
    this.announcedBytes = this.measuredBytes;
    // Every applied update goes to everyone except the connection it came from,
    // which is passed as the transaction origin.
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      this.writer?.add(update);
      const frame = encode({ type: "sync-update", update });
      for (const member of this.members) {
        if (member !== origin) member.deliver(frame, "sync-update");
      }
    });
    // Whoever asked for this room may have given up while it loaded.
    this.startIdleTimer();
  }

  /** Starts counting down if nobody is here. */
  private startIdleTimer(): void {
    if (this.saved === undefined || this.stopped || this.members.size > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.expired = true;
      void this.save();
      this.freeIfStored();
    }, this.saved.roomIdleMs);
  }

  /** A room with unsaved edits stays, and is freed when they're stored. */
  private freeIfStored(): void {
    if (this.unsaved) return;
    this.stop();
    this.doc.destroy();
    this.saved?.onIdle();
  }

  join(member: RoomMember): void {
    clearTimeout(this.idleTimer);
    this.expired = false;
    this.members.add(member);
    this.acks.join(member);
  }

  /** Removes the member, and its presence if it had any (#34). */
  leave(member: RoomMember): void {
    this.members.delete(member);
    this.acks.leave(member);
    for (const [clientID, owner] of this.awarenessOwners) {
      if (owner.member !== member) continue;
      this.awarenessOwners.delete(clientID);
      this.presence.delete(clientID);
      // y-protocols removes a client with a null state at a higher clock.
      this.broadcastAwareness({ clientID, clock: owner.clock + 1, state: "null" }, member);
    }
    this.startIdleTimer();
  }

  /** Awareness client ID → the connection that owns it, and its latest clock. */
  private readonly awarenessOwners = new Map<number, { member: RoomMember; clock: number }>();
  /** The latest non-null state per client ID: what a newcomer is sent. */
  private readonly presence = new Map<number, AwarenessEntry>();

  /** The connection that owns an awareness client ID, if any. */
  awarenessOwner(clientID: number): RoomMember | undefined {
    return this.awarenessOwners.get(clientID)?.member;
  }

  /** Records a member's awareness entry and relays it to everyone else. */
  updatePresence(member: RoomMember, entry: AwarenessEntry): void {
    const owner = this.awarenessOwners.get(entry.clientID);
    const clock = Math.max(entry.clock, owner?.clock ?? 0);
    this.awarenessOwners.set(entry.clientID, { member, clock });
    if (entry.state === "null") this.presence.delete(entry.clientID);
    else if (entry.clock >= (this.presence.get(entry.clientID)?.clock ?? 0)) {
      this.presence.set(entry.clientID, entry);
    }
    this.broadcastAwareness(entry, member);
  }

  /** Everyone's current presence, as one awareness payload, or undefined if nobody has any. */
  presenceSnapshot(): Uint8Array | undefined {
    if (this.presence.size === 0) return undefined;
    return encodeAwarenessUpdate([...this.presence.values()]);
  }

  private broadcastAwareness(entry: AwarenessEntry, from: RoomMember): void {
    const frame = encode({ type: "awareness", update: encodeAwarenessUpdate([entry]) });
    for (const member of this.members) {
      if (member !== from) member.deliver(frame, "awareness");
    }
  }

  get size(): number {
    return this.members.size;
  }

  /** The document's exact encoded size. Costs O(document), so it's called sparingly. */
  docBytes(): number {
    this.measuredBytes = Y.encodeStateAsUpdate(this.doc).length;
    this.pendingBytes = 0;
    return this.measuredBytes;
  }

  /**
   * Applies a client's update unless the document would exceed maxDocBytes.
   * Throws if the update is malformed (the caller closes with 4400).
   *
   * While the cheap estimate (last exact size + bytes since) stays under the
   * limit, the update is applied directly. Near the limit, it's applied to a
   * throwaway copy first and the result measured exactly, so an edit that
   * shrinks the document, such as a delete, is still accepted at the limit.
   */
  apply(update: Uint8Array, origin: RoomMember): "applied" | "too-large" {
    const step = Math.max(1, Math.ceil(this.maxDocBytes * 0.05));
    if (this.measuredBytes + this.pendingBytes + update.length > this.maxDocBytes) {
      const trial = new Y.Doc();
      try {
        Y.applyUpdate(trial, Y.encodeStateAsUpdate(this.doc));
        Y.applyUpdate(trial, update);
        const size = Y.encodeStateAsUpdate(trial).length;
        if (size > this.maxDocBytes) return "too-large";
      } finally {
        trial.destroy();
      }
      this.integrate(update, origin);
      this.docBytes();
    } else {
      this.integrate(update, origin);
      this.pendingBytes += update.length;
      if (this.pendingBytes >= step) this.docBytes();
    }
    // RFC 0001: doc-meta again whenever the size has moved by 5% of the limit.
    if (Math.abs(this.measuredBytes - this.announcedBytes) >= step) {
      this.announcedBytes = this.measuredBytes;
      const frame = encode({
        type: "doc-meta",
        docBytes: this.measuredBytes,
        maxDocBytes: this.maxDocBytes,
      });
      for (const member of this.members) member.deliver(frame, "doc-meta");
    }
    return "applied";
  }

  private integrate(update: Uint8Array, origin: RoomMember): void {
    Y.applyUpdate(this.doc, update, origin);
    // Yjs holds back what depends on something missing, without an update
    // event. Save the bytes as received, so they survive a restart too.
    const { pendingStructs, pendingDs } = this.doc.store;
    if (pendingStructs !== null || pendingDs !== null) this.writer?.add(update);
  }

  stateVector(): Uint8Array {
    return Y.encodeStateVector(this.doc);
  }

  /**
   * Owes `member` an ack for what it just sent, and sends it once that's stored.
   *
   * - `everything`: a step 2, or an update with content. Whatever it repeats may
   *   still be waiting to be stored, so the ack waits for all the room holds.
   *   That includes an empty step 2: the server's step 1 already listed edits
   *   this client sent on an earlier connection, stored or not.
   * - `own`: an empty update. It adds nothing, so only what this connection sent
   *   before it matters.
   */
  acknowledge(member: RoomMember, covers: "everything" | "own"): void {
    const batch = covers === "everything" ? this.writer?.newest : undefined;
    if (this.acks.sent(member, this.writer?.stored ?? 0, batch)) this.sendAck(member);
  }

  /** `member` pinged. Its next ack must cover everything it sent before this. */
  pinged(member: RoomMember): void {
    this.acks.ping(member);
  }

  /** Stores everything held now, at once. Resolves when that's done, or saving has stopped. */
  save(): Promise<void> {
    return this.writer?.save() ?? Promise.resolve();
  }

  /** Whether some edits exist only in memory. Always false without storage. */
  get unsaved(): boolean {
    return this.writer !== undefined && this.writer.newest > this.writer.stored;
  }

  /** When the oldest unsaved edit arrived (`performance.now()`), if there is one. */
  get unsavedSince(): number | undefined {
    return this.writer?.unsavedSince;
  }

  /** The size of every unsaved edit, as it arrived. */
  get unsavedBytes(): number {
    return this.writer?.unsavedBytes ?? 0;
  }

  /** Starts no more compactions: a drain has better uses for its time. */
  stopCompacting(): void {
    this.compactor?.stop();
  }

  /** Stops saving, and every timer. Edits that aren't stored were never acknowledged. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.idleTimer);
    this.writer?.stop();
    this.compactor?.stop();
  }

  private sendAck(member: RoomMember): void {
    const stateVector = this.writer?.storedVector ?? this.stateVector();
    member.deliver(encode({ type: "ack", stateVector }), "ack");
  }

  private evictAll(reason: LostReason): void {
    const [code, text] =
      reason === "deleted"
        ? [CloseCode.RoomNotFound, "document deleted"]
        : [CloseCode.ServiceRestart, "document moved to another server"];
    for (const member of [...this.members]) member.evict(code, text);
  }
}

export class RoomRegistry {
  private readonly rooms = new Map<string, Room>();
  /** Loads in progress, so everyone joining meanwhile shares one. */
  private readonly loading = new Map<string, Promise<Room>>();
  private readonly queue = new CompactionQueue();
  private stopped = false;
  private readonly maxDocBytes: number;
  private readonly persistence: Persistence | undefined;

  constructor(maxDocBytes: number, persistence?: Persistence) {
    this.maxDocBytes = maxDocBytes;
    this.persistence = persistence;
  }

  /**
   * The room for `docId`, at once if it's in memory. Otherwise it's loaded from
   * storage; the promise rejects if that fails, and the next call tries again.
   *
   * A slow load is never abandoned for a second one. Loading makes this server
   * the document's writer, so two loads would take that role from each other.
   */
  open(docId: string): Room | Promise<Room> {
    const room = this.rooms.get(docId);
    if (room !== undefined) return room;
    if (this.persistence === undefined) return this.get(docId);
    let loading = this.loading.get(docId);
    if (loading === undefined) {
      loading = this.load(docId, this.persistence).finally(() => this.loading.delete(docId));
      this.loading.set(docId, loading);
    }
    return loading;
  }

  /** A room that's already in memory. Without storage, it's created on first use. */
  get(docId: string): Room {
    let room = this.rooms.get(docId);
    if (room === undefined) {
      if (this.persistence !== undefined) throw new Error("the room isn't loaded");
      room = new Room(this.maxDocBytes);
      this.rooms.set(docId, room);
    }
    return room;
  }

  private async load(docId: string, persistence: Persistence): Promise<Room> {
    const log = persistence.log ?? silentLogger;
    const metrics = persistence.metrics ?? noopPersistenceMetrics;
    const startedAt = performance.now();
    try {
      const saved = await persistence.store.load(docId);
      if (saved === undefined) throw new UnknownDocumentError();
      const rows = saved.updates.length;
      const bytes = saved.updates.reduce((n, u) => n + u.update.length, 0);
      const room = new Room(this.maxDocBytes, {
        ...persistence,
        docId,
        doc: restore(saved),
        epoch: saved.epoch,
        rows,
        bytes,
        queue: this.queue,
        // Forgotten before its clients are closed, so when they reconnect it's loaded again.
        onLost: () => this.rooms.delete(docId),
        onIdle: () => {
          this.rooms.delete(docId);
          log.info("room.evicted", { docId, rooms: this.rooms.size });
        },
      });
      // The server stopped while this was loading.
      if (this.stopped) room.stop();
      this.rooms.set(docId, room);
      const ms = performance.now() - startedAt;
      metrics.loaded(ms, rows);
      log.info("room.loaded", {
        docId,
        lastSeq: saved.lastSeq,
        rows,
        bytes: bytes + (saved.snapshot?.state.length ?? 0),
        durationMs: Math.round(ms),
      });
      return room;
    } catch (error) {
      if (error instanceof DamagedDocumentError) {
        metrics.loadFailed(error.problem);
        log.error("room.damaged", { docId, seq: error.seq, problem: error.message });
      } else if (error instanceof UnknownDocumentError) {
        metrics.loadFailed("unknown");
        log.info("room.unknown", { docId });
      } else {
        const { code, name } = error as { code?: string; name?: string };
        metrics.loadFailed("unavailable");
        log.warn("room.load_failed", { docId, error: code ?? name });
      }
      throw error;
    }
  }

  /** For a drain: stores what every room holds now. See `Room.save`. */
  async save(): Promise<void> {
    await Promise.all([...this.rooms.values()].map((room) => room.save()));
  }

  stopCompacting(): void {
    for (const room of this.rooms.values()) room.stopCompacting();
  }

  /** How many rooms hold edits that exist only in memory. */
  get unsavedCount(): number {
    return [...this.rooms.values()].filter((room) => room.unsaved).length;
  }

  /** How long the oldest unsaved edit in any room has waited, in ms; 0 if there is none. */
  oldestUnsavedMs(): number {
    const now = performance.now();
    let oldest = now;
    for (const room of this.rooms.values()) oldest = Math.min(oldest, room.unsavedSince ?? now);
    return now - oldest;
  }

  /** The size of every room's unsaved edits, as they arrived. */
  unsavedBytes(): number {
    return [...this.rooms.values()].reduce((bytes, room) => bytes + room.unsavedBytes, 0);
  }

  /** Stops every room's writes and timers. */
  stop(): void {
    this.stopped = true;
    for (const room of this.rooms.values()) room.stop();
  }

  get count(): number {
    return this.rooms.size;
  }
}
