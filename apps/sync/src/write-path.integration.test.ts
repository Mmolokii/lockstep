// The write path against real Postgres (#60, RFC 0002). Needs `pnpm infra:up`.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { migrateDatabase } from "@lockstep/db";
import { createPostgresStore, type PostgresStore } from "@lockstep/db/store";
import { createTestDatabase, type TestDatabase } from "@lockstep/db/testing";
import { CloseCode } from "@lockstep/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type SyncServer, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier } from "./tokens.ts";

const keys = generateKeyPair("k1");
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));
let database: TestDatabase;
let sql: pg.Client;
let docId: string;
const stores: PostgresStore[] = [];
const servers: SyncServer[] = [];
let child: ChildProcess | undefined;

beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  sql = new pg.Client({ connectionString: database.url });
  await sql.connect();
});
afterAll(async () => {
  await sql.end();
  await database.drop();
});
beforeEach(() => {
  docId = randomUUID();
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  await Promise.all(stores.splice(0).map((s) => s.close()));
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  child = undefined;
});

/** A server with its own connections to the database, as another machine would have. */
async function start(options: { flushIntervalMs?: number; flushMaxBytes?: number } = {}) {
  const store = createPostgresStore({ connectionString: database.url });
  stores.push(store);
  const server = await startSyncServer({ port: 0, verifier, store, ...options });
  servers.push(server);
  return server.port;
}

async function join(port: number) {
  const client = connectClient({ port, docId, token: tokenFor(keys, docId) });
  await client.handshake;
  return client;
}

interface Row {
  seq: number;
  update: Buffer;
  /** Which transaction wrote the row. */
  xmin: string;
}
const rows = async (): Promise<Row[]> =>
  (
    await sql.query<Row>(
      "SELECT seq::int, update, xmin::text FROM doc_updates WHERE doc_id = $1 ORDER BY seq",
      [docId],
    )
  ).rows;

/** The document as rebuilt from the database alone. */
async function saved(): Promise<string> {
  const doc = new Y.Doc();
  for (const row of await rows()) Y.applyUpdate(doc, row.update);
  return doc.getText("content").toString();
}

describe("the write path", () => {
  it("stores edits within the interval, many edits to one row", async () => {
    const interval = 300;
    const client = await join(await start({ flushIntervalMs: interval }));
    const text = client.doc.getText("content");
    const startedAt = performance.now();
    for (const char of "hello world") text.insert(text.length, char);
    text.delete(0, 6);
    expect(await rows()).toEqual([]);
    await client.waitUntilSynced();
    const took = performance.now() - startedAt;
    // An ack means it's already in the database.
    expect(await saved()).toBe("world");
    expect((await rows()).map((r) => r.seq)).toEqual([1]);
    expect(took).toBeGreaterThanOrEqual(interval - 5);
    // The interval, plus a generous allowance for the write on a busy machine.
    expect(took).toBeLessThan(interval + 1_000);
  });

  it("uses one transaction per batch while two people keep typing", async () => {
    const port = await start({ flushIntervalMs: 50 });
    const [a, b] = [await join(port), await join(port)];
    for (let i = 0; i < 40; i++) {
      a.doc.getText("content").insert(0, "a");
      b.doc.getText("content").insert(0, "b");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await Promise.all([a.waitUntilSynced(), b.waitUntilSynced()]);
    const written = await rows();
    expect(written.map((r) => r.seq)).toEqual(written.map((_, i) => i + 1));
    expect(new Set(written.map((r) => r.xmin)).size).toBe(written.length);
    // 80 edits over at least 400 ms: batched, and in more than one batch.
    expect(written.length).toBeGreaterThan(1);
    expect(written.length).toBeLessThan(40);
    const text = await saved();
    expect(text).toHaveLength(80);
    expect(text).toBe(a.doc.getText("content").toString());
  });

  it("doesn't wait for the interval once enough bytes are buffered", async () => {
    const client = await join(await start({ flushIntervalMs: 60_000, flushMaxBytes: 1_000 }));
    client.doc.getText("content").insert(0, "x".repeat(2_000));
    await client.waitUntilSynced();
    expect(await saved()).toHaveLength(2_000);
  });

  it("lets only the newest server write a document, and moves the other's clients", async () => {
    const [first, second] = [
      await start({ flushIntervalMs: 20 }),
      await start({ flushIntervalMs: 20 }),
    ];
    const a = await join(first);
    a.doc.getText("content").insert(0, "one ");
    await a.waitUntilSynced();
    const b = await join(second);
    b.doc.getText("content").insert(0, "two ");
    await b.waitUntilSynced();

    a.doc.getText("content").insert(0, "never stored ");
    expect(await a.closed).toMatchObject({ code: CloseCode.ServiceRestart });
    expect(a.isSynced()).toBe(false);
    expect(await rows()).toHaveLength(2);
    expect(await saved()).not.toContain("never stored");
    b.doc.getText("content").insert(0, "three ");
    await b.waitUntilSynced();
    expect(await rows()).toHaveLength(3);
  });

  it("closes clients with 4404 when the document is deleted", async () => {
    const client = await join(await start({ flushIntervalMs: 20 }));
    client.doc.getText("content").insert(0, "x");
    await client.waitUntilSynced();
    await sql.query("DELETE FROM documents WHERE id = $1", [docId]);
    client.doc.getText("content").insert(0, "y");
    expect(await client.closed).toMatchObject({ code: CloseCode.RoomNotFound });
    expect((await sql.query("SELECT 1 FROM documents WHERE id = $1", [docId])).rows).toEqual([]);
  });

  it("saves from the real process, configured by environment", async () => {
    child = spawn(process.execPath, ["src/main.ts"], {
      env: {
        PATH: process.env.PATH,
        SYNC_PORT: "0",
        SYNC_METRICS_PORT: "0",
        ROOM_TOKEN_PUBLIC_KEYS: keys.env,
        DATABASE_URL: database.url,
        SYNC_FLUSH_INTERVAL_MS: "20",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const port = await new Promise<number>((resolve, reject) => {
      child?.once("exit", (code) => reject(new Error(`the server exited with ${code}`)));
      createInterface({ input: child?.stdout as NodeJS.ReadableStream }).on("line", (line) => {
        const entry = JSON.parse(line) as { msg: string; port: number };
        if (entry.msg === "listening") resolve(entry.port);
      });
    });
    const client = await join(port);
    client.doc.getText("content").insert(0, "from the process");
    await client.waitUntilSynced();
    expect(await saved()).toBe("from the process");
  });
});
