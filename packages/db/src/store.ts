// The SQL behind saving documents (RFC 0002). Its own entry point, without
// Drizzle, so the sync server's bundle carries only the Postgres driver.
import { createHash } from "node:crypto";
import pg from "pg";
import type { EndReason } from "./schema.ts";

export type { EndReason } from "./schema.ts";

export type AppendResult =
  | { readonly kind: "stored"; readonly seq: number }
  /** Another server has claimed the document since. Nothing was written. */
  | { readonly kind: "superseded" }
  /** The document is gone. Nothing was written. */
  | { readonly kind: "deleted" };

export type DeleteResult =
  | { readonly kind: "deleted"; readonly updates: number }
  /** Another server has the document, or it's gone. Nothing was deleted. */
  | { readonly kind: "refused" }
  /** The stored snapshot isn't what was sent. It was removed, and every update kept. */
  | { readonly kind: "mismatch" };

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
   * Makes the caller the document's only writer, then reads it. Undefined if
   * there's no such document: only `web` creates them, so a deleted one can't
   * come back. Any server holding an older epoch can no longer write. Doesn't
   * check that every update is there: that's the caller's job.
   */
  load(docId: string): Promise<SavedDocument | undefined>;
  /** Appends one update, if `epoch` is still the current one. */
  append(docId: string, epoch: number, update: Uint8Array): Promise<AppendResult>;
  /**
   * Stores `state` as the whole document up to `uptoSeq`, if `epoch` is still
   * the current one. Returns whether it did. Deletes nothing.
   */
  saveSnapshot(docId: string, epoch: number, uptoSeq: number, state: Uint8Array): Promise<boolean>;
  /**
   * Deletes the updates and older snapshots that the snapshot at `uptoSeq`
   * replaces, but only if that snapshot is stored and is exactly `state`.
   */
  deleteCovered(
    docId: string,
    epoch: number,
    uptoSeq: number,
    state: Uint8Array,
  ): Promise<DeleteResult>;
  /**
   * Access that ended lately (RFC 0003): since a minute before `since`, which is
   * an earlier answer's `asOf`, or in the last 10 minutes. The minute is for a
   * change that was being committed during the earlier read.
   */
  endedGrants(since?: Date): Promise<RecentlyEnded>;
}

export interface RecentlyEnded {
  /** The database's clock, so the sync server's own doesn't matter. */
  readonly asOf: Date;
  readonly grants: readonly { readonly grantId: string; readonly reason: EndReason }[];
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
  UPDATE documents SET writer_epoch = writer_epoch + 1 WHERE id = $1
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

// FOR SHARE makes a server taking the document over wait for this, and this for
// it. There's no ON CONFLICT: a snapshot that's already there may be the only
// copy of its updates, so it's never overwritten.
const SAVE_SNAPSHOT = `
  WITH d AS (SELECT id FROM documents WHERE id = $1 AND writer_epoch = $2 FOR SHARE)
  INSERT INTO doc_snapshots (doc_id, upto_seq, state)
  SELECT id, $3, $4 FROM d
  RETURNING upto_seq`;

// The check and the deletes are one statement, so nothing is deleted unless the
// snapshot that replaces it is there, committed, and has the right checksum.
const DELETE_COVERED = `
  WITH ok AS (
    SELECT s.upto_seq FROM documents d JOIN doc_snapshots s ON s.doc_id = d.id
    WHERE d.id = $1 AND d.writer_epoch = $2 AND s.upto_seq = $3 AND sha256(s.state) = $4
    FOR SHARE OF d
  ), u AS (
    DELETE FROM doc_updates WHERE doc_id = $1 AND seq <= (SELECT upto_seq FROM ok) RETURNING 1
  ), s AS (
    DELETE FROM doc_snapshots WHERE doc_id = $1 AND upto_seq < (SELECT upto_seq FROM ok) RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM ok) AS verified, (SELECT count(*) FROM u) AS updates`;

const REMOVE_BAD_SNAPSHOT = `
  DELETE FROM doc_snapshots s USING documents d
  WHERE d.id = s.doc_id AND d.id = $1 AND d.writer_epoch = $2
    AND s.upto_seq = $3 AND sha256(s.state) <> $4
  RETURNING 1`;

// The join returns the time even when nothing has ended.
const ENDED_GRANTS = `
  SELECT now() AS as_of, g.grant_id, g.reason
  FROM (SELECT 1) AS always LEFT JOIN ended_grants g
    ON g.ended_at > COALESCE($1::timestamptz - interval '1 minute', now() - interval '10 minutes')`;

/** A view of the same memory: `pg` only takes a Buffer as raw bytes. */
const asBuffer = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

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
      if (row === undefined) return undefined;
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
      const { rows } = await pool.query<{ seq: string }>(APPEND, [docId, epoch, asBuffer(update)]);
      if (rows[0] !== undefined) return { kind: "stored", seq: Number(rows[0].seq) };
      const found = await pool.query("SELECT 1 FROM documents WHERE id = $1", [docId]);
      return { kind: found.rows.length > 0 ? "superseded" : "deleted" };
    },
    async saveSnapshot(docId, epoch, uptoSeq, state) {
      const { rows } = await pool.query(SAVE_SNAPSHOT, [docId, epoch, uptoSeq, asBuffer(state)]);
      return rows.length > 0;
    },
    async deleteCovered(docId, epoch, uptoSeq, state) {
      const params = [docId, epoch, uptoSeq, createHash("sha256").update(state).digest()];
      const { rows } = await pool.query<{ verified: boolean; updates: string }>(
        DELETE_COVERED,
        params,
      );
      if (rows[0]?.verified) return { kind: "deleted", updates: Number(rows[0].updates) };
      const bad = await pool.query(REMOVE_BAD_SNAPSHOT, params);
      return { kind: bad.rows.length > 0 ? "mismatch" : "refused" };
    },
    async endedGrants(since) {
      const { rows } = await pool.query<{
        as_of: Date;
        grant_id: string | null;
        reason: EndReason;
      }>(ENDED_GRANTS, [since ?? null]);
      const [first] = rows;
      if (first === undefined) throw new Error("reading ended grants returned no row");
      return {
        asOf: first.as_of,
        grants: rows.flatMap(({ grant_id: grantId, reason }) =>
          grantId === null ? [] : [{ grantId, reason }],
        ),
      };
    },
    close: () => pool.end(),
  };
}
