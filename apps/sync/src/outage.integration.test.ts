// Postgres really down (#65, RFC 0002). Uses its own container, so stopping it
// doesn't disturb the other tests or the local stack.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { migrateDatabase } from "@lockstep/db";
import { createPostgresStore, type PostgresStore } from "@lockstep/db/store";
import { CloseCode } from "@lockstep/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type SyncServer, type SyncServerOptions, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier } from "./tokens.ts";

const run = promisify(execFile);
const docker = (...args: string[]) => run("docker", args);
const compose = readFileSync(new URL("../../../infra/docker-compose.yml", import.meta.url), "utf8");
const image = /image: (postgres:\S+)/.exec(compose)?.[1] as string;
const container = `lockstep-outage-${randomUUID()}`;
const keys = generateKeyPair("k1");
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));
let url: string;
let docId: string;
let server: SyncServer;
const stores: PostgresStore[] = [];
const servers: SyncServer[] = [];

/** Chosen here rather than by Docker, which would pick a new one at each start. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function query<T extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1_000 });
  // Postgres may still be starting, and drops the connection.
  client.on("error", () => undefined);
  try {
    await client.connect();
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end().catch(() => undefined);
  }
}
/** Waits until Postgres answers. */
async function ready(): Promise<void> {
  const deadline = performance.now() + 30_000;
  for (;;) {
    try {
      await query("SELECT 1");
      return;
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

beforeAll(async () => {
  const port = await freePort();
  url = `postgres://lockstep:lockstep@127.0.0.1:${port}/lockstep`;
  const env = ["USER", "PASSWORD", "DB"].flatMap((v) => ["-e", `POSTGRES_${v}=lockstep`]);
  await docker("run", "-d", "--name", container, "-p", `127.0.0.1:${port}:5432`, ...env, image);
  await ready();
  await migrateDatabase(url);
}, 60_000);
afterAll(async () => {
  await docker("rm", "-f", "-v", container);
}, 30_000);
beforeEach(() => {
  docId = randomUUID();
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  await Promise.all(stores.splice(0).map((s) => s.close()));
});

async function start(options: Partial<SyncServerOptions> = {}) {
  const store = createPostgresStore({ connectionString: url });
  stores.push(store);
  server = await startSyncServer({ port: 0, verifier, store, flushIntervalMs: 50, ...options });
  servers.push(server);
}
const connect = (doc = docId) =>
  connectClient({ port: server.port, docId: doc, token: tokenFor(keys, doc) });
async function join() {
  const client = connect();
  await client.handshake;
  return client;
}
const metric = (name: string) =>
  Number(
    server.metrics
      .render()
      .split("\n")
      .find((line) => line.startsWith(`lockstep_sync_${name} `))
      ?.split(" ")[1],
  );
const textOf = (client: ReturnType<typeof connect>) => client.doc.getText("content");
const stored = async () =>
  (
    await query<{ update: Buffer }>(
      "SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY seq",
      [docId],
    )
  ).map((r) => r.update);

describe("Postgres stopped", () => {
  it("keeps open rooms working, refuses new ones, and saves everything on recovery", async () => {
    // Small enough that the outage's edits overflow the buffer.
    await start({ maxUnsavedBytes: 2_000 });
    const [a, b] = [await join(), await join()];
    textOf(a).insert(0, "before. ");
    await expect.poll(() => a.isSynced()).toBe(true);
    const rowsBefore = (await stored()).length;

    await docker("stop", "-t", "2", container);
    textOf(a).insert(0, "during ".repeat(500));
    textOf(a).delete(0, 700);
    textOf(b).insert(0, "and from b. ");
    // They still see each other's edits, and nobody is told they're saved.
    await expect.poll(() => Y.equalSnapshots(Y.snapshot(a.doc), Y.snapshot(b.doc))).toBe(true);
    expect([a.isSynced(), b.isSynced()]).toEqual([false, false]);
    await expect.poll(() => metric("oldest_unsaved_edit_seconds")).toBeGreaterThan(0.3);
    expect(metric("unsaved_rooms")).toBe(1);
    // More than the buffer may hold: it was dropped, and still counts as unsaved.
    expect(metric("unsaved_bytes")).toBeGreaterThan(2_000);
    await expect.poll(() => metric("flush_failures_total")).toBeGreaterThan(0);

    // A document that isn't in memory can't be opened, and the client is told to retry.
    expect(await connect(randomUUID()).closed).toEqual({
      code: CloseCode.TryAgainLater,
      reason: "document unavailable",
    });
    expect(metric('rejects_total{reason="room-unavailable"}')).toBe(1);
    expect(metric('rejects_total{reason="slow-consumer"}')).toBe(0);
    expect(metric('load_failures_total{reason="unavailable"}')).toBe(1);
    // Readiness doesn't depend on Postgres (ADR 0012).
    expect((await fetch(`http://127.0.0.1:${server.port}/readyz`)).status).toBe(200);

    // Someone new in the open room sees the document, but isn't told it's saved.
    const late = connect();
    await expect.poll(() => textOf(late).toString()).toBe(textOf(a).toString());
    expect(late.received.some((m) => m.type === "ack")).toBe(false);

    await docker("start", container);
    await ready();
    // The longest pause between attempts is 10 s.
    await expect
      .poll(() => [a, b, late].every((c) => c.isSynced()), { timeout: 12_000 })
      .toBe(true);
    expect(metric("oldest_unsaved_edit_seconds")).toBe(0);
    expect(metric("unsaved_rooms")).toBe(0);
    expect(metric("unsaved_bytes")).toBe(0);
    // The whole outage took one row.
    expect(await stored()).toHaveLength(rowsBefore + 1);

    const saved = new Y.Doc();
    for (const update of await stored()) Y.applyUpdate(saved, update);
    expect(Y.equalSnapshots(Y.snapshot(saved), Y.snapshot(a.doc))).toBe(true);
    // And new rooms open again.
    const other = connect(randomUUID());
    await other.handshake;
  }, 60_000);

  it("refuses a new room in time when Postgres hangs instead of refusing", async () => {
    await start({ loadTimeoutMs: 300 });
    await docker("pause", container);
    try {
      expect(await connect().closed).toEqual({
        code: CloseCode.TryAgainLater,
        reason: "document load timed out",
      });
      expect(metric('rejects_total{reason="room-unavailable"}')).toBe(1);
    } finally {
      await docker("unpause", container);
    }
    // The load that was waiting finishes, so the retry gets in.
    await join();
  }, 30_000);
});
