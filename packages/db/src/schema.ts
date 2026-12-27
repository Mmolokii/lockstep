// The database schema (RFC 0002). To change it: edit this file, then run
// `pnpm --filter @lockstep/db generate --name <what-changed>` and commit the
// new migration. Never edit a migration that has been merged.
import { bigint, customType, pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";

/** Raw bytes. Yjs updates and snapshots are stored exactly as encoded (v1 format). */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const documents = pgTable("documents", {
  id: uuid().primaryKey(),
  /** Sequence number of the newest row in `doc_updates`. Counts per document, so a gap means lost data. */
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  /** Goes up each time a server takes the document over. A server holding an older epoch can't write. */
  writerEpoch: bigint("writer_epoch", { mode: "number" }).notNull().default(0),
  createdAt: createdAt(),
});

/** One row per flushed batch. */
export const docUpdates = pgTable(
  "doc_updates",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    seq: bigint({ mode: "number" }).notNull(),
    update: bytea().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.docId, t.seq] })],
);

/** The whole document as of `upto_seq`. Replaces the update rows up to there. */
export const docSnapshots = pgTable(
  "doc_snapshots",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    uptoSeq: bigint("upto_seq", { mode: "number" }).notNull(),
    state: bytea().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.docId, t.uptoSeq] })],
);
