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
import { type Logger, silentLogger } from "./log.ts";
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
  readonly log?: Logger;
}

/**
 * One document's in-memory state and the connections editing it.
 *
 * With persistence, updates are saved in batches and acknowledged once they're
 * stored (RFC 0002). Loading a saved document (#61) and idle eviction (#63)
 * come later; until then a restarted server gets its rooms back from clients.
 */
export class Room {
  readonly doc = new Y.Doc();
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

  /** `onLost` runs when this server may no longer write the document. */
  constructor(maxDocBytes: number, docId = "", persistence?: Persistence, onLost?: () => void) {
    this.maxDocBytes = maxDocBytes;
    this.writer =
      persistence &&
      new RoomWriter({
        ...persistence,
        docId,
        doc: this.doc,
        log: persistence.log ?? silentLogger,
        onCommit: (batch) => {
          for (const member of this.acks.stored(batch)) this.sendAck(member);
        },
        onLost: (reason) => {
          onLost?.();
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
  }

  join(member: RoomMember): void {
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

  /** Stops saving. Edits that aren't stored were never acknowledged. */
  stop(): void {
    this.writer?.stop();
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
  private readonly maxDocBytes: number;
  private readonly persistence: Persistence | undefined;

  constructor(maxDocBytes: number, persistence?: Persistence) {
    this.maxDocBytes = maxDocBytes;
    this.persistence = persistence;
  }

  /** The room for `docId`, created on first use. */
  get(docId: string): Room {
    let room = this.rooms.get(docId);
    if (room === undefined) {
      // A lost room is forgotten first, so clients that reconnect get a new one.
      room = new Room(this.maxDocBytes, docId, this.persistence, () => this.rooms.delete(docId));
      this.rooms.set(docId, room);
    }
    return room;
  }

  /** Stops every room's writes. */
  stop(): void {
    for (const room of this.rooms.values()) room.stop();
  }

  get count(): number {
    return this.rooms.size;
  }
}
