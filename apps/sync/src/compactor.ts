import type { DocumentStore } from "@lockstep/db/store";
import * as Y from "yjs";
import type { Logger } from "./log.ts";
import type { PersistenceMetrics } from "./metrics.ts";

export interface CompactorOptions {
  readonly docId: string;
  readonly doc: Y.Doc;
  readonly store: DocumentStore;
  readonly epoch: number;
  /** Compact once this many updates, or this many bytes of them, follow the last snapshot. */
  readonly compactRows: number;
  readonly compactBytes: number;
  /** What was stored after the last snapshot when the document was loaded. */
  readonly rows: number;
  readonly bytes: number;
  /** Shared by every room: one compaction at a time on this server. */
  readonly queue: CompactionQueue;
  readonly log: Logger;
  readonly metrics: PersistenceMetrics;
  /** Injectable for tests, to prove a bad encoding is caught. */
  readonly encode?: (doc: Y.Doc) => Uint8Array;
}

/** After a failure, a room waits this long before it tries again. */
export const COMPACT_RETRY_MS = 60_000;

/** Runs tasks one after another. Encoding a large document blocks every room, so rooms take turns. */
export class CompactionQueue {
  private tail: Promise<void> = Promise.resolve();

  /** `task` must not reject. */
  run(task: () => Promise<void>): void {
    this.tail = this.tail.then(task);
  }
}

/**
 * Replaces a document's stored updates with one snapshot (RFC 0002, Compaction).
 *
 * This is the only code that deletes stored edits, so the order matters:
 * 1. Encode the document, rebuild it from those bytes and compare. Nothing has
 *    been written yet, so a bad snapshot is never stored.
 * 2. Store the snapshot, and commit.
 * 3. Delete the updates it covers. The database does that only if the snapshot
 *    it holds has the same checksum.
 *
 * A crash at any point leaves the updates, the snapshot, or both.
 */
export class Compactor {
  private readonly options: CompactorOptions;
  private rows: number;
  private bytes: number;
  private seq = 0;
  private queued = false;
  private stopped = false;
  private retryAt = 0;

  constructor(options: CompactorOptions) {
    this.options = options;
    this.rows = options.rows;
    this.bytes = options.bytes;
  }

  /** Update `seq`, of `bytes` bytes, is stored. */
  stored(seq: number, bytes: number): void {
    this.seq = seq;
    this.rows += 1;
    this.bytes += bytes;
    const { compactRows, compactBytes, queue } = this.options;
    if (this.queued || (this.rows < compactRows && this.bytes < compactBytes)) return;
    if (performance.now() < this.retryAt) return;
    this.queued = true;
    queue.run(() => this.compact());
  }

  stop(): void {
    this.stopped = true;
  }

  private async compact(): Promise<void> {
    const { docId, doc, store, epoch, log, metrics } = this.options;
    const { rows, bytes, seq } = this;
    const startedAt = performance.now();
    try {
      if (this.stopped) return;
      // The document may already hold edits newer than `seq`. That's harmless:
      // applying them again when loading changes nothing.
      const state = (this.options.encode ?? Y.encodeStateAsUpdate)(doc);
      if (!rebuilds(state, doc)) {
        this.retryAt = startedAt + COMPACT_RETRY_MS;
        log.error("room.snapshot_invalid", { docId, seq, stage: "encoded" });
        return;
      }
      if (!(await store.saveSnapshot(docId, epoch, seq, state)) || this.stopped) return;
      const result = await store.deleteCovered(docId, epoch, seq, state);
      if (result.kind === "mismatch") {
        this.retryAt = performance.now() + COMPACT_RETRY_MS;
        log.error("room.snapshot_invalid", { docId, seq, stage: "stored" });
      }
      // Refused: another server has the document. The next save finds that out and closes the room.
      if (result.kind !== "deleted") return;
      this.rows -= rows;
      this.bytes -= bytes;
      const ms = performance.now() - startedAt;
      metrics.compacted(ms);
      log.info("room.compacted", {
        docId,
        seq,
        rows: result.updates,
        bytes: state.length,
        durationMs: Math.round(ms),
      });
    } catch (error) {
      this.retryAt = performance.now() + COMPACT_RETRY_MS;
      const { code, name } = error as { code?: string; name?: string };
      log.warn("room.compaction_failed", { docId, seq, error: code ?? name });
    } finally {
      this.queued = false;
    }
  }
}

/** Whether `state` gives back all of `doc`: a state vector alone wouldn't show a lost deletion. */
function rebuilds(state: Uint8Array, doc: Y.Doc): boolean {
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, state);
    // Snapshots leave out what Yjs is holding back, so check that it's there too.
    const held = ({ store }: Y.Doc) => [store.pendingStructs !== null, store.pendingDs !== null];
    return (
      Y.equalSnapshots(Y.snapshot(copy), Y.snapshot(doc)) && held(copy).join() === held(doc).join()
    );
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}
