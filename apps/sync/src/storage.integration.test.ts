// Saving and loading against real Postgres (#60, #61, #62, #63, #64, #67, #74, RFC 0002). Needs `pnpm infra:up`.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { migrateDatabase } from "@lockstep/db";
import { createPostgresStore, type PostgresStore } from "@lockstep/db/store";
import {
  addTestDocument,
  asRole,
  createTestDatabase,
  type TestDatabase,
} from "@lockstep/db/testing";
import { CloseCode } from "@lockstep/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type SyncServer, type SyncServerOptions, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { CRASH_POINTS } from "./testing/crash-server.ts";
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
beforeEach(async () => {
  docId = randomUUID();
  await addTestDocument(database.url, docId);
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
async function start(options: Partial<SyncServerOptions> = {}) {
  const store = createPostgresStore({ connectionString: asRole(database.url, "lockstep_sync") });
  stores.push(store);
  const server = await startSyncServer({ port: 0, verifier, store, ...options });
  servers.push(server);
  return server.port;
}

/** The state of the newest server's copy: text, state vector and every deletion. */
function inMemory() {
  const doc = servers.at(-1)?.rooms.get(docId).doc as Y.Doc;
  return { text: doc.getText("content").toString(), snapshot: Y.snapshot(doc) };
}

/** Runs a server as its own process, saving to this test's database. Returns its port. */
async function spawnServer(entry: string, env: Record<string, string>): Promise<number> {
  const server = spawn(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH,
      SYNC_PORT: "0",
      SYNC_METRICS_PORT: "0",
      ROOM_TOKEN_PUBLIC_KEYS: keys.env,
      DATABASE_URL: asRole(database.url, "lockstep_sync"),
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  child = server;
  return new Promise((resolve, reject) => {
    server.once("exit", (code) => reject(new Error(`the server exited with ${code}`)));
    createInterface({ input: server.stdout }).on("line", (line) => {
      const entry = JSON.parse(line) as { msg: string; port: number };
      if (entry.msg === "listening") resolve(entry.port);
    });
  });
}

const connect = (port: number) => connectClient({ port, docId, token: tokenFor(keys, docId) });

async function join(port: number) {
  const client = connect(port);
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
  const { rows: snapshots } = await sql.query<{ state: Buffer }>(
    "SELECT state FROM doc_snapshots WHERE doc_id = $1 ORDER BY upto_seq",
    [docId],
  );
  for (const { state } of snapshots) Y.applyUpdate(doc, state);
  for (const row of await rows()) Y.applyUpdate(doc, row.update);
  return doc.getText("content").toString();
}

describe("the write path", () => {
  it("stores nothing a viewer sends (#74)", async () => {
    const port = await start({ flushIntervalMs: 20 });
    const editor = await join(port);
    editor.doc.getText("content").insert(0, "read only");
    await editor.waitUntilSynced();
    const before = await rows();
    const mine = new Y.Doc();
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(editor.doc));
    const known = Y.encodeStateVector(mine);
    mine.getText("content").delete(0, 5);
    const deletion = Y.encodeStateAsUpdate(mine, known);
    mine.getText("content").insert(0, "hacked ");
    for (const update of [deletion, Y.encodeStateAsUpdate(mine)]) {
      for (const type of ["sync-update", "sync-step2"] as const) {
        const viewer = connectClient({ port, docId, token: tokenFor(keys, docId, "viewer") });
        await viewer.handshake;
        viewer.send({ type, update });
        expect((await viewer.closed).code).toBe(CloseCode.Forbidden);
      }
    }
    // An edit after the attacks: once it's stored, anything saved before it would be too.
    editor.doc.getText("content").insert(9, "!");
    await editor.waitUntilSynced();
    expect(await rows()).toHaveLength(before.length + 1);
    expect(await saved()).toBe("read only!");
  });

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
    // Coming back, with a token that's still good, doesn't bring it back either.
    expect(await connect(servers.at(-1)?.port as number).closed).toEqual({
      code: CloseCode.RoomNotFound,
      reason: "no such document",
    });
    expect((await sql.query("SELECT 1 FROM documents WHERE id = $1", [docId])).rows).toEqual([]);
  });

  it("saves from the real process, configured by environment", async () => {
    const port = await spawnServer("src/main.ts", { SYNC_FLUSH_INTERVAL_MS: "20" });
    const client = await join(port);
    client.doc.getText("content").insert(0, "from the process");
    await client.waitUntilSynced();
    expect(await saved()).toBe("from the process");
  });
});

describe("the load path", () => {
  it("opens a document after a restart exactly as it was in memory before", async () => {
    const first = await start({ flushIntervalMs: 10 });
    const [a, b] = [await join(first), await join(first)];
    for (let i = 0; i < 30; i++) {
      const [ta, tb] = [a.doc.getText("content"), b.doc.getText("content")];
      ta.insert(ta.length, `a${i} `);
      tb.insert(0, `b${i} `);
      if (i % 3 === 0) ta.delete(0, 2);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await Promise.all([a.waitUntilSynced(), b.waitUntilSynced()]);
    // Every edit was acknowledged, but the last ones may be deletes, which acks don't show.
    await expect.poll(async () => (await saved()) === inMemory().text).toBe(true);
    const before = inMemory();
    expect((await rows()).length).toBeGreaterThan(1);
    // Nobody is left to refill the room: what opens next can only come from Postgres.
    a.close();
    b.close();
    await servers.at(-1)?.close();

    const newcomer = await join(await start());
    const after = inMemory();
    expect(after.text).toBe(before.text);
    expect(Y.equalSnapshots(after.snapshot, before.snapshot)).toBe(true);
    await expect.poll(() => newcomer.doc.getText("content").toString()).toBe(before.text);

    // And it carries on from there.
    const count = (await rows()).length;
    newcomer.doc.getText("content").insert(0, "more ");
    await newcomer.waitUntilSynced();
    expect((await rows()).map((r) => r.seq).at(-1)).toBe(count + 1);
    expect(await saved()).toBe(`more ${before.text}`);
  });

  it("refuses a document with a missing row, and leaves the rest as it is", async () => {
    const first = await join(await start({ flushIntervalMs: 5 }));
    for (const word of ["one ", "two ", "three "]) {
      first.doc.getText("content").insert(0, word);
      await first.waitUntilSynced();
    }
    await servers.at(-1)?.close();
    await sql.query("DELETE FROM doc_updates WHERE doc_id = $1 AND seq = 2", [docId]);

    const port = await start();
    const client = connectClient({ port, docId, token: tokenFor(keys, docId) });
    expect(await client.closed).toEqual({
      code: CloseCode.TryAgainLater,
      reason: "document unavailable",
    });
    expect(client.received).toEqual([]);
    expect((await rows()).map((r) => r.seq)).toEqual([1, 3]);
  });

  it("closes with 1013 when Postgres can't be reached, and keeps serving", async () => {
    // Port 1 on localhost: nothing listens there, so the connection is refused at once.
    const store = createPostgresStore({ connectionString: "postgres://x:x@127.0.0.1:1/x" });
    stores.push(store);
    const server = await startSyncServer({ port: 0, verifier, store });
    servers.push(server);
    const client = connectClient({ port: server.port, docId, token: tokenFor(keys, docId) });
    expect((await client.closed).code).toBe(CloseCode.TryAgainLater);
    const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(health.status).toBe(200);
  });
});

describe("compaction", () => {
  const snapshots = async (): Promise<number[]> =>
    (
      await sql.query<{ seq: number }>(
        "SELECT upto_seq::int AS seq FROM doc_snapshots WHERE doc_id = $1 ORDER BY upto_seq",
        [docId],
      )
    ).rows.map((r) => r.seq);
  /** Resolves once the document has this many stored updates in all. */
  const stored = (seq: number) =>
    expect
      .poll(async () => {
        const { rows } = await sql.query("SELECT last_seq::int FROM documents WHERE id = $1", [
          docId,
        ]);
        return rows[0]?.last_seq;
      })
      .toBe(seq);
  /** Five edits, each stored as its own update. The third and fifth delete text. */
  async function fiveEdits(client: Awaited<ReturnType<typeof join>>, from = 0) {
    const text = client.doc.getText("content");
    const edits = [
      () => text.insert(0, "one two "),
      () => text.insert(text.length, "three "),
      () => text.delete(0, 4),
      () => text.insert(2, "four "),
      () => text.delete(1, 3),
    ];
    for (const [i, edit] of edits.entries()) {
      edit();
      await stored(from + i + 1);
    }
  }
  const same = (a: Y.Doc, b: Y.Doc) => Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b));

  it("replaces the updates with one snapshot, and loads the same document", async () => {
    const client = await join(await start({ flushIntervalMs: 5, compactRows: 5 }));
    await fiveEdits(client);
    await expect.poll(rows).toEqual([]);
    expect(await snapshots()).toEqual([5]);
    // Editing goes on, and the next compaction replaces the snapshot too.
    await fiveEdits(client, 5);
    await expect.poll(snapshots).toEqual([10]);
    await expect.poll(rows).toEqual([]);
    client.doc.getText("content").insert(0, "after ");
    await stored(11);
    client.close();
    await servers.at(-1)?.close();

    await join(await start());
    const loaded = servers.at(-1)?.rooms.get(docId).doc as Y.Doc;
    expect(loaded.getText("content").toString()).toBe(client.doc.getText("content").toString());
    expect(same(loaded, client.doc)).toBe(true);
  });

  it.each(CRASH_POINTS)("loses nothing when the process is killed %s", async (at) => {
    const port = await spawnServer("src/testing/crash-server.ts", { CRASH_AT: at });
    const exited = once(child as ChildProcess, "exit");
    const client = await join(port);
    // The fifth update triggers the compaction, which kills the server.
    await fiveEdits(client);
    expect(await exited).toEqual([null, "SIGKILL"]);
    // A query already on its way can still commit after the crash. Wait for that to end.
    await expect
      .poll(async () => {
        const { rows } = await sql.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
        );
        return rows.length;
      })
      .toBe(0);

    const left = { rows: (await rows()).length, snapshots: await snapshots() };
    const [all, none] = [
      { rows: 5, snapshots: [] },
      { rows: 0, snapshots: [5] },
    ];
    const both = { rows: 5, snapshots: [5] };
    const possible = {
      "before-snapshot": [all],
      "during-snapshot": [all, both],
      "after-snapshot": [both],
      "during-delete": [both, none],
      "after-delete": [none],
    }[at];
    expect(possible).toContainEqual(left);

    // A new server, and someone with an empty browser.
    const newcomer = await join(await start({ flushIntervalMs: 5, compactRows: 5 }));
    const loaded = servers.at(-1)?.rooms.get(docId).doc as Y.Doc;
    expect(loaded.getText("content").toString()).toBe(client.doc.getText("content").toString());
    expect(loaded.getText("content").length).toBeGreaterThan(5);
    expect(same(loaded, client.doc)).toBe(true);
    // The next compaction clears up whatever the crash left behind.
    await fiveEdits(newcomer, 5);
    await expect
      .poll(async () => {
        const [snapshot = 0, ...others] = await snapshots();
        const covered = (await rows()).filter((r) => r.seq <= snapshot);
        return { isNew: snapshot > 5, others, covered };
      })
      .toEqual({ isNew: true, others: [], covered: [] });
    expect(await saved()).toBe(newcomer.doc.getText("content").toString());
  });
});

describe("idle rooms", () => {
  it("are saved and freed, which the rooms metric shows, and open again from Postgres", async () => {
    const port = await start({ flushIntervalMs: 60_000, roomIdleMs: 100 });
    const server = servers.at(-1) as SyncServer;
    const roomCount = () => /^lockstep_sync_rooms (\d+)$/m.exec(server.metrics.render())?.[1];
    expect(roomCount()).toBe("0");
    const [a, b] = [connect(port), connect(port)];
    await expect.poll(() => a.received.some((m) => m.type === "auth-ok")).toBe(true);
    await a.handshake;
    a.doc.getText("content").insert(0, "saved before it's freed");
    await b.waitFor((m) => m.type === "sync-update");
    expect(roomCount()).toBe("1");
    a.close();
    b.close();
    await expect.poll(roomCount).toBe("0");
    // The flush interval is a minute, so freeing the room is what saved it.
    expect(await saved()).toBe("saved before it's freed");

    const back = await join(port);
    await expect.poll(() => back.doc.getText("content").toString()).toBe("saved before it's freed");
    expect(roomCount()).toBe("1");
  });
});

describe("the metrics (#67)", () => {
  /** Reads one value over HTTP from the given server, as Prometheus does. */
  async function scraped(server: SyncServer, name: string): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${server.metricsPort}/metrics`);
    const line = (await res.text()).split("\n").find((l) => l.startsWith(`lockstep_sync_${name} `));
    if (line === undefined) throw new Error(`no metric ${name}`);
    return Number(line.split(" ")[1]);
  }
  const open = async (options: Partial<SyncServerOptions> = {}) => {
    const port = await start({ metricsPort: 0, flushIntervalMs: 5, ...options });
    return { port, server: servers.at(-1) as SyncServer };
  };
  const word = async (client: Awaited<ReturnType<typeof join>>, text: string) => {
    client.doc.getText("content").insert(0, text);
    await client.waitUntilSynced();
  };

  it("show what saving, compacting and loading did", async () => {
    const first = await open({ compactRows: 3 });
    const a = await join(first.port);
    expect(await scraped(first.server, "load_duration_seconds_count")).toBe(1);
    expect(await scraped(first.server, 'load_rows_bucket{le="0"}')).toBe(1);
    for (const text of ["one ", "two ", "three ", "four ", "five "]) {
      await word(a, text);
      if (text === "three ") await expect.poll(async () => (await rows()).length).toBe(0);
    }
    expect(await scraped(first.server, "flush_duration_seconds_count")).toBe(5);
    expect(await scraped(first.server, "flush_duration_seconds_sum")).toBeGreaterThan(0);
    expect(await scraped(first.server, "flush_failures_total")).toBe(0);
    await expect.poll(() => scraped(first.server, "compaction_duration_seconds_count")).toBe(1);
    expect(await scraped(first.server, "unsaved_bytes")).toBe(0);

    // Two updates follow the snapshot. Opening the document takes it from the first server.
    const second = await open();
    await join(second.port);
    expect(await scraped(second.server, "load_rows_sum")).toBe(2);
    a.doc.getText("content").insert(0, "too late ");
    await a.closed;
    expect(await scraped(first.server, 'writers_lost_total{reason="superseded"}')).toBe(1);
    expect(await scraped(first.server, "flush_duration_seconds_count")).toBe(5);
  });

  it("say why a document couldn't be opened", async () => {
    const writer = await open();
    const client = await join(writer.port);
    for (const text of ["one ", "two ", "three "]) await word(client, text);
    await writer.server.close();
    const { port, server } = await open();
    const failures = () =>
      Promise.all(
        ["missing", "unreadable", "unavailable"].map((reason) =>
          scraped(server, `load_failures_total{reason="${reason}"}`),
        ),
      );
    await sql.query("UPDATE doc_updates SET update = $2 WHERE doc_id = $1 AND seq = 2", [
      docId,
      Buffer.from([9, 9, 9]),
    ]);
    await connect(port).closed;
    expect(await failures()).toEqual([0, 1, 0]);
    await sql.query("DELETE FROM doc_updates WHERE doc_id = $1 AND seq = 2", [docId]);
    await connect(port).closed;
    expect(await failures()).toEqual([1, 1, 0]);
    expect(await scraped(server, "load_duration_seconds_count")).toBe(0);
  });
});

describe("SIGTERM (#64)", () => {
  /** The saved document, opened by a new server for someone with an empty browser. */
  async function reopened(): Promise<Y.Doc> {
    await join(await start());
    return servers.at(-1)?.rooms.get(docId).doc as Y.Doc;
  }

  it("saves and acknowledges everything before the clients are closed", async () => {
    // The interval is a minute, so only the drain can save this.
    const port = await spawnServer("src/main.ts", { SYNC_FLUSH_INTERVAL_MS: "60000" });
    const exited = once(child as ChildProcess, "exit");
    const [a, b] = [await join(port), await join(port)];
    const text = a.doc.getText("content");
    text.insert(0, "hello world");
    text.delete(0, 6);
    b.doc.getText("content").insert(0, "and ");
    const same = () => Y.equalSnapshots(Y.snapshot(a.doc), Y.snapshot(b.doc));
    await expect.poll(same).toBe(true);
    expect([a.isSynced(), b.isSynced()]).toEqual([false, false]);
    expect(await rows()).toEqual([]);

    child?.kill("SIGTERM");
    expect((await a.closed).code).toBe(CloseCode.ServiceRestart);
    expect((await b.closed).code).toBe(CloseCode.ServiceRestart);
    expect([a.isSynced(), b.isSynced()]).toEqual([true, true]);
    expect(await exited).toEqual([0, null]);
    expect(Y.equalSnapshots(Y.snapshot(await reopened()), Y.snapshot(a.doc))).toBe(true);
  });

  it("loses nothing acknowledged when it comes while two people are typing", async () => {
    const port = await spawnServer("src/main.ts", { SYNC_FLUSH_INTERVAL_MS: "20" });
    const exited = once(child as ChildProcess, "exit");
    const people = [await join(port), await join(port)];
    const typing = people.map((p) =>
      setInterval(() => {
        const text = p.doc.getText("content");
        text.insert(text.length, "x");
      }, 2),
    );
    try {
      await expect.poll(async () => (await rows()).length).toBeGreaterThan(5);
      child?.kill("SIGTERM");
      const closes = await Promise.all(people.map((p) => p.closed));
      expect(closes.map((c) => c.code)).toEqual([1012, 1012]);
    } finally {
      for (const t of typing) clearInterval(t);
    }
    expect(await exited).toEqual([0, null]);
    const stored = Y.decodeStateVector(Y.encodeStateVector(await reopened()));
    let acked = 0;
    for (const p of people) {
      for (const [client, clock] of p.lastAck() as Map<number, number>) {
        expect(stored.get(client) ?? 0).toBeGreaterThanOrEqual(clock);
        acked += clock;
      }
    }
    expect(acked).toBeGreaterThan(20);
  });
});
