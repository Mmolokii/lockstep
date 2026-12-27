// The SQL behind saving documents (RFC 0002). Its own entry point, without
// Drizzle, so the sync server's bundle carries only the Postgres driver.
import pg from "pg";

export type AppendResult =
  | { readonly kind: "stored"; readonly seq: number }
  /** Another server has claimed the document since. Nothing was written. */
  | { readonly kind: "superseded" }
  /** The document is gone. Nothing was written. */
  | { readonly kind: "deleted" };

/** Everything stored for one document. */
export interface SavedDocument {
  /** Proves the right to write. Pass it to `append`. */
  readonly epoch: number;
  /** The newest update's number; 0 for a document nobody has edited. */
  readonly lastSeq: number;
  /** The newest snapshot: the whole document as of `uptoSeq`. */
  readonly snapshot: { readonly uptoSeq: number; readonly state: Uint8Array } | undefined;
  /** The updates after the snapshot, oldest first. */
  readonly updates: readonly { readonly seq: number; readonly update: Uint8Array }[];
}

export interface DocumentStore {
  /**
   * Makes the caller the document's only writer, then reads it. The document
   * is created on first use. Any server holding an older epoch can no longer
   * write. Doesn't check that every update is there: that's the caller's job.
   */
  load(docId: string): Promise<SavedDocument>;
  /** Appends one update, if `epoch` is still the current one. */
  append(docId: string, epoch: number, update: Uint8Array): Promise<AppendResult>;
}

export interface PostgresStore extends DocumentStore {
  close(): Promise<void>;
}

export interface PostgresStoreOptions {
  readonly connectionString: string;
  /** Called when an idle connection fails, such as when Postgres restarts. The pool replaces it. */
  readonly onIdleError?: (error: Error) => void;
}

const CLAIM = `
  INSERT INTO documents (id, writer_epoch) VALUES ($1, 1)
  ON CONFLICT (id) DO UPDATE SET writer_epoch = documents.writer_epoch + 1
  RETURNING writer_epoch, last_seq`;

// Separate from the claim, and after it. The previous writer may commit one last
// update while the claim waits for its lock. A combined statement would count
// that update in last_seq but not see its row. This is a single statement, so
// it sees one moment: a compaction can't remove rows between two reads.
const READ = `
  WITH s AS (
    SELECT upto_seq, state FROM doc_snapshots
    WHERE doc_id = $1 ORDER BY upto_seq DESC LIMIT 1
  )
  SELECT true AS is_snapshot, upto_seq AS seq, state AS bytes FROM s
  UNION ALL
  SELECT false, seq, update FROM doc_updates
  WHERE doc_id = $1 AND seq > COALESCE((SELECT upto_seq FROM s), 0)
  ORDER BY is_snapshot DESC, seq`;

// One statement, so one round trip and one transaction. If the insert fails,
// last_seq rolls back with it, so sequence numbers have no gaps.
const APPEND = `
  WITH d AS (
    UPDATE documents SET last_seq = last_seq + 1
    WHERE id = $1 AND writer_epoch = $2
    RETURNING id, last_seq
  )
  INSERT INTO doc_updates (doc_id, seq, update)
  SELECT id, last_seq, $3 FROM d
  RETURNING seq`;

export function createPostgresStore(options: PostgresStoreOptions): PostgresStore {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: 10,
    keepAlive: true,
    // Without these, a query on a dead connection would wait for minutes.
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
  });
  // Unhandled, this event would end the process.
  pool.on("error", (error) => options.onIdleError?.(error));

  return {
    async load(docId) {
      const { rows } = await pool.query<{ writer_epoch: string; last_seq: string }>(CLAIM, [docId]);
      const row = rows[0];
      if (row === undefined) throw new Error("claim returned no row");
      // bigint columns arrive as strings; both count far below 2^53.
      const read = await pool.query<{ is_snapshot: boolean; seq: string; bytes: Buffer }>(READ, [
        docId,
      ]);
      const [first] = read.rows;
      const snapshot = first?.is_snapshot
        ? { uptoSeq: Number(first.seq), state: first.bytes }
        : undefined;
      return {
        epoch: Number(row.writer_epoch),
        lastSeq: Number(row.last_seq),
        snapshot,
        updates: read.rows
          .slice(snapshot === undefined ? 0 : 1)
          .map((r) => ({ seq: Number(r.seq), update: r.bytes })),
      };
    },
    async append(docId, epoch, update) {
      const bytes = Buffer.from(update.buffer, update.byteOffset, update.byteLength);
      const { rows } = await pool.query<{ seq: string }>(APPEND, [docId, epoch, bytes]);
      if (rows[0] !== undefined) return { kind: "stored", seq: Number(rows[0].seq) };
      const found = await pool.query("SELECT 1 FROM documents WHERE id = $1", [docId]);
      return { kind: found.rows.length > 0 ? "superseded" : "deleted" };
    },
    close: () => pool.end(),
  };
}
