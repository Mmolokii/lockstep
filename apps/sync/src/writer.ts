import type { DocumentStore } from "@lockstep/db/store";
import * as Y from "yjs";
import type { Logger } from "./log.ts";
import type { PersistenceMetrics } from "./metrics.ts";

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
  /** Past this many bytes waiting, keep none of them and save from the document instead. */
  readonly maxUnsavedBytes: number;
  readonly log: Logger;
  readonly metrics: PersistenceMetrics;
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

/** One attempt's worth of edits: everything unsaved when the attempt began. */
interface Batch {
  readonly number: number;
  readonly update: Uint8Array;
  /** The document's state vector at that moment. */
  readonly vector: Uint8Array;
  /** When its oldest edit arrived. */
  readonly since: number;
  /** The size of its edits as they arrived. Merged, they can be smaller. */
  readonly bytes: number;
}

/**
 * Saves one room's updates in batches (RFC 0002, Write path). Batches are
 * numbered from 1 and written strictly in order, one at a time, so "batch N is
 * stored" means everything up to N is.
 *
 * While the store is down, edits collect here and each retry sends all of them
 * as one batch. Past `maxUnsavedBytes` they're dropped from the buffer, since
 * the document holds them too, and the next attempt takes them from there.
 */
export class RoomWriter {
  private readonly options: WriterOptions;
  private buffer: Uint8Array[] = [];
  private bufferedBytes = 0;
  /** The buffer grew too large and was dropped: save what the document has beyond `vector`. */
  private collapsed = false;
  /** When the oldest edit in the buffer arrived. */
  private bufferedSince: number | undefined;
  /** The same for the batch being written. */
  private writingSince: number | undefined;
  /** Bytes of edits that arrived and aren't being written, still counted if the buffer is dropped. */
  private waitingBytes = 0;
  /** The same for the batch being written. */
  private writingBytes = 0;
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
    return this.waitingToWrite ? this.open : this.open - 1;
  }

  private get waitingToWrite(): boolean {
    return this.collapsed || this.buffer.length > 0;
  }

  /** When the oldest unsaved edit arrived (`performance.now()`), if there is one. */
  get unsavedSince(): number | undefined {
    return this.stopped ? undefined : (this.writingSince ?? this.bufferedSince);
  }

  /** The size of every unsaved edit, as it arrived. */
  get unsavedBytes(): number {
    return this.stopped ? 0 : this.writingBytes + this.waitingBytes;
  }

  /** The document's state vector when the newest stored batch was cut. */
  get storedVector(): Uint8Array {
    return this.vector;
  }

  add(update: Uint8Array): void {
    if (this.stopped) return;
    this.bufferedSince ??= performance.now();
    this.waitingBytes += update.length;
    if (!this.collapsed) {
      this.buffer.push(update);
      this.bufferedBytes += update.length;
    }
    if (this.bufferedBytes >= this.options.flushMaxBytes) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), this.options.flushIntervalMs);
    this.limitBuffer();
  }

  private limitBuffer(): void {
    const bytes = this.bufferedBytes;
    if (this.collapsed || bytes <= this.options.maxUnsavedBytes) return;
    this.collapsed = true;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.options.log.warn("room.buffer_dropped", { docId: this.options.docId, bytes });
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
    if (this.waitingToWrite) void this.write();
  }

  /** Takes everything unsaved, as one update. Edits that arrive later aren't in it. */
  private cut(): Batch {
    const { doc } = this.options;
    const [first, ...rest] = this.buffer;
    const update =
      this.collapsed || first === undefined
        ? Y.encodeStateAsUpdate(doc, this.vector)
        : rest.length === 0
          ? first
          : Y.mergeUpdates(this.buffer);
    const batch = {
      number: this.open++,
      update,
      vector: Y.encodeStateVector(doc),
      since: this.bufferedSince ?? performance.now(),
      bytes: this.waitingBytes,
    };
    clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.bufferedSince = undefined;
    this.collapsed = false;
    this.overdue = false;
    this.writingSince = batch.since;
    this.waitingBytes = 0;
    this.writingBytes = batch.bytes;
    return batch;
  }

  /** The write failed: its edits go back in front of the ones that arrived since. */
  private putBack(batch: Batch): void {
    this.bufferedSince = batch.since;
    this.writingSince = undefined;
    this.waitingBytes += batch.bytes;
    this.writingBytes = 0;
    // Dropped while this was being written: the document has these edits too.
    if (this.collapsed) return;
    this.buffer.unshift(batch.update);
    this.bufferedBytes += batch.update.length;
    this.limitBuffer();
  }

  /** Writes what is waiting, retrying until it's stored, refused or stopped. */
  private async write(): Promise<void> {
    const { docId, store, epoch, log, metrics } = this.options;
    this.writing = true;
    for (let attempt = 0; !this.stopped; attempt++) {
      const batch = this.cut();
      const startedAt = performance.now();
      try {
        // A retry may store the same edits twice, if only the answer was lost. Yjs ignores that.
        const result = await store.append(docId, epoch, batch.update);
        if (this.stopped) return;
        if (result.kind !== "stored") {
          this.stop();
          log.warn("room.write_refused", { docId, reason: result.kind });
          this.options.onLost(result.kind);
          return;
        }
        metrics.flushed(performance.now() - startedAt);
        if (attempt > 0) log.info("room.write_recovered", { docId, attempts: attempt + 1 });
        this.committed = batch.number;
        this.vector = batch.vector;
        this.writing = false;
        this.writingSince = undefined;
        this.writingBytes = 0;
        this.options.onCommit(batch.number, result.seq, batch.update.length);
        // After onCommit, so whoever waits for this knows the acks have gone out.
        const done = this.waiting.filter((w) => w.batch <= batch.number);
        this.waiting = this.waiting.filter((w) => w.batch > batch.number);
        for (const { resolve } of done) resolve();
        if (this.overdue || this.bufferedBytes >= this.options.flushMaxBytes) {
          this.flush();
        }
        return;
      } catch (error) {
        if (this.stopped) return;
        // A code or class name only: a driver's message can quote what was sent.
        const { code, name } = error as { code?: string; name?: string };
        metrics.flushFailed();
        log.warn("room.write_failed", {
          docId,
          attempt: attempt + 1,
          bytes: batch.update.length,
          error: code ?? name,
        });
        this.putBack(batch);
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
