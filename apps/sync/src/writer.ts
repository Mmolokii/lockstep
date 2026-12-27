import type { DocumentStore } from "@lockstep/db/store";
import * as Y from "yjs";
import type { Logger } from "./log.ts";

/** Why a room can no longer write its document. */
export type LostReason = "superseded" | "deleted";

export interface WriterOptions {
  readonly docId: string;
  readonly doc: Y.Doc;
  readonly store: DocumentStore;
  /** From loading the document: the store refuses writes once a newer one exists. */
  readonly epoch: number;
  /** How long the first unsaved update may wait. */
  readonly flushIntervalMs: number;
  /** Flush at once when this many bytes are waiting. */
  readonly flushMaxBytes: number;
  readonly log: Logger;
  /** A batch is in the store. `batch` counts from 1; `seq` is its number in the document. */
  readonly onCommit: (batch: number, seq: number, bytes: number) => void;
  /** The store refused the write for good. Called once, and nothing is written afterwards. */
  readonly onLost: (reason: LostReason) => void;
  /** Jitter for retries, in [0, 1). */
  readonly random?: () => number;
}

const RETRY_BASE_MS = 250;
const RETRY_CAP_MS = 10_000;

/** Capped full jitter, so rooms don't all retry together when Postgres comes back. */
export function writeRetryDelay(attempt: number, random: () => number): number {
  return Math.floor(random() * Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt));
}

/**
 * Saves one room's updates in batches (RFC 0002, Write path). Batches are
 * numbered from 1 and written strictly in order, one at a time, so "batch N is
 * stored" means everything up to N is.
 */
export class RoomWriter {
  private readonly options: WriterOptions;
  private buffer: Uint8Array[] = [];
  private bufferedBytes = 0;
  /** The batch that new updates join. */
  private open = 1;
  private committed = 0;
  private vector: Uint8Array;
  private writing = false;
  /** The interval ran out while another batch was being written. */
  private overdue = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wake: (() => void) | undefined;
  /** Callers of `save`, each waiting for a batch. */
  private waiting: { batch: number; resolve: () => void }[] = [];

  constructor(options: WriterOptions) {
    this.options = options;
    // The document was just loaded, so all of it is stored.
    this.vector = Y.encodeStateVector(options.doc);
  }

  /** The newest batch that is stored; 0 before the first. */
  get stored(): number {
    return this.committed;
  }

  /** The newest batch with anything in it. Once it's stored, so is everything the room holds. */
  get newest(): number {
    return this.buffer.length > 0 ? this.open : this.open - 1;
  }

  /** The document's state vector when the newest stored batch was cut. */
  get storedVector(): Uint8Array {
    return this.vector;
  }

  add(update: Uint8Array): void {
    if (this.stopped) return;
    this.buffer.push(update);
    this.bufferedBytes += update.length;
    if (this.bufferedBytes >= this.options.flushMaxBytes) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), this.options.flushIntervalMs);
  }

  /** Stops writing. What isn't stored was never acknowledged, so clients send it again. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.wake?.();
    for (const { resolve } of this.waiting.splice(0)) resolve();
  }

  /**
   * Writes everything held now without waiting for the interval, or for the
   * pause after a failed write. Resolves when it's stored, or when the writer
   * stops: compare `newest` with `stored` to tell which.
   */
  save(): Promise<void> {
    const batch = this.newest;
    if (this.stopped || batch <= this.committed) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiting.push({ batch, resolve });
      this.flush();
      this.wake?.();
    });
  }

  /** Writes what is waiting now, or right after the write in progress. */
  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing) {
      this.overdue = true;
      return;
    }
    if (this.buffer.length === 0) return;
    const updates = this.buffer;
    const batch = this.open++;
    // Taken now, not after the write: edits that arrive meanwhile aren't in this batch.
    const vector = Y.encodeStateVector(this.options.doc);
    this.buffer = [];
    this.bufferedBytes = 0;
    this.overdue = false;
    this.writing = true;
    void this.write(batch, updates, vector);
  }

  /** Writes one batch, retrying until it's stored, refused or stopped. */
  private async write(batch: number, updates: Uint8Array[], vector: Uint8Array): Promise<void> {
    const { docId, store, epoch, log } = this.options;
    const update = updates.length === 1 ? (updates[0] as Uint8Array) : Y.mergeUpdates(updates);
    for (let attempt = 0; !this.stopped; attempt++) {
      try {
        // A retry may store the same bytes twice, if only the answer was lost. Yjs ignores that.
        const result = await store.append(docId, epoch, update);
        if (this.stopped) return;
        if (result.kind !== "stored") {
          this.stop();
          log.warn("room.write_refused", { docId, reason: result.kind });
          this.options.onLost(result.kind);
          return;
        }
        if (attempt > 0) log.info("room.write_recovered", { docId, attempts: attempt + 1 });
        this.committed = batch;
        this.vector = vector;
        this.writing = false;
        this.options.onCommit(batch, result.seq, update.length);
        // After onCommit, so whoever waits for this knows the acks have gone out.
        const done = this.waiting.filter((w) => w.batch <= batch);
        this.waiting = this.waiting.filter((w) => w.batch > batch);
        for (const { resolve } of done) resolve();
        if (this.overdue || this.bufferedBytes >= this.options.flushMaxBytes) this.flush();
        return;
      } catch (error) {
        if (this.stopped) return;
        // A code or class name only: a driver's message can quote what was sent.
        const { code, name } = error as { code?: string; name?: string };
        log.warn("room.write_failed", {
          docId,
          attempt: attempt + 1,
          bytes: update.length,
          error: code ?? name,
        });
        await this.pause(writeRetryDelay(attempt, this.options.random ?? Math.random));
      }
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      const self = this;
      function done(): void {
        clearTimeout(timer);
        self.wake = undefined;
        resolve();
      }
      this.wake = done;
    });
  }
}
