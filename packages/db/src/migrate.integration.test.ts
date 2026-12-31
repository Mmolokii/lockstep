import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER, readMigrations } from "./files.ts";
import { docSnapshots, docUpdates, documents } from "./index.ts";
import { migrateDatabase } from "./migrate.ts";
import { createTestDatabase, type TestDatabase } from "./testing.ts";

// Real Postgres, one empty database per test.

const DOC = "5d1e3f0a-2b4c-4d6e-8f10-a1b2c3d4e5f6";
const all = readMigrations().map((m) => m.tag);

let database: TestDatabase;
let client: pg.Client;
let folder: string;
beforeEach(async () => {
  database = await createTestDatabase();
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
  folder = mkdtempSync(join(tmpdir(), "lockstep-migrations-"));
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
});
afterEach(async () => {
  await client.end();
  await database.drop();
  rmSync(folder, { recursive: true });
});

async function tables(): Promise<string[]> {
  const { rows } = await client.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  return rows.map((r) => r.tablename);
}

/** Adds a migration to the test's copy of the folder. */
function addMigration(tag: string, sql: string, when?: number): void {
  const path = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8"));
  const last = journal.entries.at(-1);
  journal.entries.push({ ...last, idx: last.idx + 1, tag, when: when ?? last.when + 1000 });
  writeFileSync(path, JSON.stringify(journal));
  writeFileSync(join(folder, `${tag}.sql`), sql);
}

describe("migrateDatabase", () => {
  it("creates the schema on an empty database, then has nothing left to do", async () => {
    expect(await migrateDatabase(database.url)).toEqual(all);
    expect(await tables()).toEqual([
      "accounts",
      "audit_log",
      "doc_snapshots",
      "doc_updates",
      "documents",
      "ended_grants",
      "project_blocks",
      "project_members",
      "projects",
      "rate_limits",
      "sessions",
      "share_links",
      "users",
      "verifications",
    ]);
    expect(await migrateDatabase(database.url)).toEqual([]);
  });

  it("applies only the new migration to an existing database, and keeps its data", async () => {
    await migrateDatabase(database.url, folder);
    await client.query("INSERT INTO documents (id) VALUES ($1)", [DOC]);
    addMigration("9999_note", "ALTER TABLE documents ADD COLUMN note text DEFAULT 'x';");
    expect(await migrateDatabase(database.url, folder)).toEqual(["9999_note"]);
    expect((await client.query("SELECT id, note FROM documents")).rows).toEqual([
      { id: DOC, note: "x" },
    ]);
    // The previous release's migrator still runs against the newer schema.
    expect(await migrateDatabase(database.url)).toEqual([]);
  });

  it("applies each migration once when deploys overlap", async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => migrateDatabase(database.url)));
    expect(results.flat()).toEqual(all);
    const { rows } = await client.query("SELECT hash FROM drizzle.__drizzle_migrations");
    expect(rows).toHaveLength(all.length);
  });

  it("leaves nothing behind when a migration fails", async () => {
    addMigration("9999_broken", "CREATE TABLE half (id int);\n--> statement-breakpoint\nBROKEN;");
    await expect(migrateDatabase(database.url, folder)).rejects.toThrow();
    expect(await tables()).toEqual([]);
    expect(await migrateDatabase(database.url)).toEqual(all);
  });

  it("refuses an edited migration, and one that would be skipped", async () => {
    await migrateDatabase(database.url, folder);
    const file = join(folder, `${all[0]}.sql`);
    const original = readFileSync(file, "utf8");
    writeFileSync(file, `${original}\n-- edited`);
    await expect(migrateDatabase(database.url, folder)).rejects.toThrow(/was changed after/);
    writeFileSync(file, original);

    addMigration("9999_late", "CREATE TABLE late (id int);", 1);
    await expect(migrateDatabase(database.url, folder)).rejects.toThrow(/is not newer/);
    expect(await tables()).not.toContain("late");
  });

  it("gives up on a locked table instead of queueing behind it", async () => {
    await migrateDatabase(database.url, folder);
    addMigration("9999_note", "ALTER TABLE documents ADD COLUMN note text;");
    await client.query("BEGIN; LOCK TABLE documents IN ACCESS SHARE MODE");
    const failure = await migrateDatabase(database.url, folder).catch((e: Error) => e);
    expect(String((failure as Error).cause ?? failure)).toMatch(/lock timeout/);
    await client.query("ROLLBACK");
    expect(await migrateDatabase(database.url, folder)).toEqual(["9999_note"]);
  });

  it("runs from the command line, and never prints the password", async () => {
    const run = (url: string) =>
      promisify(execFile)(process.execPath, [join(import.meta.dirname, "cli.ts")], {
        env: { PATH: process.env.PATH, DATABASE_URL: url },
      });
    const { stdout } = await run(database.url);
    expect(stdout).toContain(`✓ ${all[0]}`);
    expect((await run(database.url)).stdout).toContain("Already up to date");

    const wrong = new URL(database.url);
    wrong.password = "wrong-password-value";
    wrong.pathname = "/no_such_database";
    const failed = await run(wrong.href).catch((e) => e);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("Migration failed");
    expect(failed.stdout + failed.stderr).not.toContain("wrong-password-value");
  });
});

describe("schema", () => {
  let db: NodePgDatabase;
  beforeEach(async () => {
    await migrateDatabase(database.url);
    db = drizzle(client);
    await db.insert(documents).values({ id: DOC });
  });

  it("starts a document at zero and returns numbers, not strings", async () => {
    const [row] = await db.select().from(documents);
    expect(row).toMatchObject({ id: DOC, lastSeq: 0, writerEpoch: 0 });
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it("returns stored bytes unchanged", async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await db.insert(docUpdates).values({ docId: DOC, seq: 1, update: bytes });
    await db.insert(docSnapshots).values({ docId: DOC, uptoSeq: 1, state: bytes });
    const [update] = await db.select().from(docUpdates);
    const [snapshot] = await db.select().from(docSnapshots);
    expect(Uint8Array.from(update?.update ?? [])).toEqual(bytes);
    expect(Uint8Array.from(snapshot?.state ?? [])).toEqual(bytes);
  });

  it("refuses a second row with the same sequence number, or one with no document", async () => {
    const row = { docId: DOC, seq: 1, update: new Uint8Array([1]) };
    await db.insert(docUpdates).values(row);
    await expect(db.insert(docUpdates).values(row)).rejects.toMatchObject({
      cause: { code: "23505" },
    });
    const orphan = { ...row, docId: "00000000-0000-4000-8000-000000000000" };
    await expect(db.insert(docUpdates).values(orphan)).rejects.toMatchObject({
      cause: { code: "23503" },
    });
  });

  it("deletes a document's updates and snapshots with it", async () => {
    const bytes = new Uint8Array([1]);
    await db.insert(docUpdates).values({ docId: DOC, seq: 1, update: bytes });
    await db.insert(docSnapshots).values({ docId: DOC, uptoSeq: 1, state: bytes });
    await db.delete(documents).where(eq(documents.id, DOC));
    expect(await db.select().from(docUpdates)).toEqual([]);
    expect(await db.select().from(docSnapshots)).toEqual([]);
  });
});
