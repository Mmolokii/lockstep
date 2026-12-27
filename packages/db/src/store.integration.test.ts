import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "./migrate.ts";
import { createPostgresStore, type PostgresStore } from "./store.ts";
import { createTestDatabase, type TestDatabase } from "./testing.ts";

const DOC = "5d1e3f0a-2b4c-4d6e-8f10-a1b2c3d4e5f6";
const bytes = (...values: number[]) => new Uint8Array(values);

let database: TestDatabase;
let client: pg.Client;
let store: PostgresStore;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
});
afterAll(async () => {
  await client.end();
  await database.drop();
});
beforeEach(() => {
  store = createPostgresStore({ connectionString: database.url });
});
afterEach(async () => {
  await store.close();
  await client.query("DELETE FROM documents");
});

const rows = async () =>
  (await client.query("SELECT seq::int, update FROM doc_updates ORDER BY seq")).rows.map((r) => [
    r.seq,
    ...r.update,
  ]);

describe("the Postgres store", () => {
  it("creates a document on the first claim, and raises the epoch on the next", async () => {
    expect(await store.claim(DOC)).toEqual({ epoch: 1, lastSeq: 0 });
    await store.append(DOC, 1, bytes(7));
    expect(await store.claim(DOC)).toEqual({ epoch: 2, lastSeq: 1 });
  });

  it("numbers updates from 1 without gaps, even when many are written at once", async () => {
    const { epoch } = await store.claim(DOC);
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => store.append(DOC, epoch, bytes(i))),
    );
    const seqs = results.map((r) => (r.kind === "stored" ? r.seq : Number.NaN));
    expect(seqs.sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it("stores only the bytes of a view into a larger buffer", async () => {
    const { epoch } = await store.claim(DOC);
    await store.append(DOC, epoch, bytes(1, 2, 3, 4, 5).subarray(1, 4));
    expect(await rows()).toEqual([[1, 2, 3, 4]]);
  });

  it("refuses a server that lost the document, and writes nothing", async () => {
    const old = await store.claim(DOC);
    const current = await store.claim(DOC);
    expect(await store.append(DOC, old.epoch, bytes(1))).toEqual({ kind: "superseded" });
    expect(await rows()).toEqual([]);
    expect(await store.append(DOC, current.epoch, bytes(2))).toEqual({ kind: "stored", seq: 1 });
  });

  it("doesn't bring back a deleted document", async () => {
    const { epoch } = await store.claim(DOC);
    await client.query("DELETE FROM documents WHERE id = $1", [DOC]);
    expect(await store.append(DOC, epoch, bytes(1))).toEqual({ kind: "deleted" });
    expect((await client.query("SELECT * FROM documents")).rows).toEqual([]);
  });

  it("leaves no gap when an insert fails", async () => {
    const { epoch } = await store.claim(DOC);
    await store.append(DOC, epoch, bytes(1));
    // Take the next number, so the store's insert hits the primary key.
    await client.query("INSERT INTO doc_updates VALUES ($1, 2, '\\x09')", [DOC]);
    await expect(store.append(DOC, epoch, bytes(2))).rejects.toMatchObject({ code: "23505" });
    await client.query("DELETE FROM doc_updates WHERE seq = 2");
    expect(await store.append(DOC, epoch, bytes(2))).toEqual({ kind: "stored", seq: 2 });
  });

  it("survives losing its connections", async () => {
    const errors: Error[] = [];
    const watched = createPostgresStore({
      connectionString: database.url,
      onIdleError: (e) => errors.push(e),
    });
    try {
      const { epoch } = await watched.claim(DOC);
      await client.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
      );
      await expect.poll(() => errors.length).toBeGreaterThan(0);
      expect(await watched.append(DOC, epoch, bytes(1))).toEqual({ kind: "stored", seq: 1 });
    } finally {
      await watched.close();
    }
  });
});
