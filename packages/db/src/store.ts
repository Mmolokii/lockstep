// The SQL behind saving documents (RFC 0002). Its own entry point, without
// Drizzle, so the sync server's bundle carries only the Postgres driver.
import pg from "pg";

export type AppendResult =
  | { readonly kind: "stored"; readonly seq: number }
  /** Another server has claimed the document since. Nothing was written. */
  | { readonly kind: "superseded" }
  /** The document is gone. Nothing was written. */
  | { readonly kind: "deleted" };

export interface DocumentStore {
  /**
   * Makes the caller the document's only writer, creating the document on first
   * use. Any server holding an older epoch can no longer write.
   */
  claim(docId: string): Promise<{ readonly epoch: number; readonly lastSeq: number }>;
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
    async claim(docId) {
      const { rows } = await pool.query<{ writer_epoch: string; last_seq: string }>(CLAIM, [docId]);
      const row = rows[0];
      if (row === undefined) throw new Error("claim returned no row");
      // bigint columns arrive as strings; both count far below 2^53.
      return { epoch: Number(row.writer_epoch), lastSeq: Number(row.last_seq) };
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
