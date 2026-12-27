import { connect, createServer, type Socket as NetSocket } from "node:net";
import { createTokenVerifier, type SyncServer, startSyncServer } from "@lockstep/sync";
import { generateKeyPair, HeldStore, tokenFor } from "@lockstep/sync/testing";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { SyncClient, type SyncState } from "./client.ts";

// The client against the real sync server in-process: real sockets (Node's
// WebSocket through webSocketFactory), real encoders, real acks.

const DOC = "5d1e3f0a-2b4c-4d6e-8f10-a1b2c3d4e5f6";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

let server: SyncServer | undefined;
const clients: SyncClient[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await server?.close();
  server = undefined;
});

function client(role: "editor" | "viewer" = "editor", doc = new Y.Doc()): SyncClient {
  if (server === undefined) throw new Error("start the server first");
  const c = new SyncClient({
    url: `ws://127.0.0.1:${server.port}`,
    docId: DOC,
    doc,
    token: () => tokenFor(keys, DOC, role),
    // Short windows so reconnects happen within a test's timeout.
    reconnect: { baseMs: 50, capMs: 200, restartJitterMs: 50 },
  });
  clients.push(c);
  return c;
}

function until(c: SyncClient, test: (s: SyncState) => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (test(c.state)) return resolve();
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out; state ${JSON.stringify(c.state)}`));
    }, timeoutMs);
    const off = c.subscribe((s) => {
      if (!test(s)) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

const synced = (s: SyncState) => s.status === "synced";

describe("against the real sync server", () => {
  it("syncs two editors, and reaches synced after a delete only once it's acknowledged", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = client("editor", docA);
    const b = client("editor", docB);
    a.connect();
    b.connect();
    await Promise.all([until(a, synced), until(b, synced)]);
    expect(a.state.role).toBe("editor");
    expect(a.state.docMeta?.maxDocBytes).toBeGreaterThan(0);

    docA.getText("t").insert(0, "hello world");
    expect(a.state.status).toBe("syncing");
    await until(a, synced);
    await new Promise<void>((resolve) => {
      const check = () => docB.getText("t").toString() === "hello world" && resolve();
      docB.on("update", check);
      check();
    });

    // A delete leaves the state vector as it was; synced has to wait for the fence.
    const before = Y.encodeStateVector(docA);
    docA.getText("t").delete(5, 6);
    expect(Y.encodeStateVector(docA)).toEqual(before);
    expect(a.state).toMatchObject({ status: "syncing", pending: 1 });
    await until(a, synced);
    expect(a.state.pending).toBe(0);
    await new Promise<void>((resolve) => {
      const check = () => docB.getText("t").toString() === "hello" && resolve();
      docB.on("update", check);
      check();
    });
    // B received A's updates and owes nothing.
    expect(b.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("lets a viewer reach synced, and keeps its local edits pending", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const doc = new Y.Doc();
    const v = client("viewer", doc);
    v.connect();
    await until(v, synced);
    expect(v.state.role).toBe("viewer");
    doc.getText("t").insert(0, "nope");
    expect(v.state).toMatchObject({ status: "syncing", pending: 1 });
  });

  it("reconnects on its own after a drain and a restart, and resyncs offline edits", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const doc = new Y.Doc();
    const a = client("editor", doc);
    a.connect();
    await until(a, synced);
    const port = server.port;
    // Record every close as it happens: the client retries within 50 ms, and a
    // failed retry replaces lastClose with 1006 before a slow machine reads it.
    const closes: (number | undefined)[] = [];
    a.subscribe((s) => {
      if (s.status === "offline") closes.push(s.lastClose?.code);
    });
    await server.drain();
    await server.close();
    await until(a, (s) => s.status === "offline");
    expect(closes[0]).toBe(1012);

    doc.getText("t").insert(0, "typed offline");
    expect(a.state.pending).toBe(1);
    // While the server is down, attempts fail and back off.
    await until(a, (s) => (s.retry?.attempt ?? 0) >= 2);
    server = await startSyncServer({ port, verifier });
    await until(a, synced);

    const late = new Y.Doc();
    const c = client("editor", late);
    c.connect();
    await until(c, synced);
    expect(late.getText("t").toString()).toBe("typed offline");
  });

  it("reports a wrong room as access removed", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const c = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: DOC,
      doc: new Y.Doc(),
      token: () => tokenFor(keys, "another-doc"),
    });
    clients.push(c);
    c.connect();
    await until(c, (s) => s.status === "error");
    expect(c.state).toMatchObject({ error: "access-removed", lastClose: { code: 4403 } });
  });
});

/**
 * A TCP proxy to the sync server. `freeze()` stops every open connection
 * passing data either way without closing anything: from both ends it looks
 * like a half-open connection, as when a laptop sleeps or a NAT drops state.
 * Connections made after the freeze pass normally.
 */
async function freezableProxy(targetPort: number): Promise<{ port: number; freeze(): void }> {
  const pairs: [NetSocket, NetSocket][] = [];
  const all = new Set<NetSocket>();
  const proxy = createServer((down) => {
    const up = connect(targetPort, "127.0.0.1");
    const kill = () => {
      down.destroy();
      up.destroy();
    };
    down.on("error", kill);
    up.on("error", kill);
    down.pipe(up);
    up.pipe(down);
    pairs.push([down, up]);
    all.add(down);
    all.add(up);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("no proxy port");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of all) socket.destroy();
        proxy.close(() => resolve());
      }),
  );
  return {
    port: address.port,
    freeze() {
      for (const [down, up] of pairs.splice(0)) {
        down.unpipe(up);
        up.unpipe(down);
        down.pause();
        up.pause();
      }
    },
  };
}

describe("heartbeat against the real sync server (#44)", () => {
  it("finds a half-open connection, reconnects, and keeps syncing", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const proxy = await freezableProxy(server.port);
    const doc = new Y.Doc();
    const a = new SyncClient({
      url: `ws://127.0.0.1:${proxy.port}`,
      docId: DOC,
      doc,
      token: () => tokenFor(keys, DOC),
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 100,
      reconnect: { baseMs: 50, capMs: 200 },
    });
    clients.push(a);
    a.connect();
    await until(a, synced);
    // Several heartbeats answered by the real server: still the first connection.
    await new Promise((r) => setTimeout(r, 450));
    expect(a.state).toMatchObject({ status: "synced", lastClose: undefined });

    proxy.freeze();
    doc.getText("t").insert(0, "typed into a dead connection");
    await until(a, (s) => s.lastClose?.reason === "heartbeat timeout");
    await until(a, synced);

    const late = new Y.Doc();
    const b = client("editor", late);
    b.connect();
    await until(b, synced);
    expect(late.getText("t").toString()).toBe("typed into a dead connection");
  });
});

describe("demo hooks against the real sync server (#45)", () => {
  it("holds edits back while simulated offline, and delays them by the added latency", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = client("editor", docA);
    const b = client("editor", docB);
    a.connect();
    b.connect();
    await Promise.all([until(a, synced), until(b, synced)]);
    const arrived = (text: string) =>
      new Promise<number>((resolve) => {
        const check = () => {
          if (docB.getText("t").toString() === text) {
            docB.off("update", check);
            resolve(Date.now());
          }
        };
        docB.on("update", check);
        check();
      });

    a.simulateOffline(true);
    await until(a, (s) => s.status === "offline");
    docA.getText("t").insert(0, "held");
    await new Promise((r) => setTimeout(r, 200));
    expect(docB.getText("t").toString()).toBe("");
    a.simulateOffline(false);
    await arrived("held");
    await until(a, synced);

    a.setArtificialLatency(250);
    const sentAt = Date.now();
    docA.getText("t").insert(4, "!");
    const at = await arrived("held!");
    expect(at - sentAt).toBeGreaterThanOrEqual(250);
    // Synced needs the ack back too: at least one more delay.
    await until(a, synced);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(500);
  });
});

describe("when the server saves in batches (RFC 0002)", () => {
  const start = async () => {
    const store = new HeldStore();
    server = await startSyncServer({ port: 0, verifier, store, flushIntervalMs: 10 });
    return store;
  };
  const writing = (store: HeldStore) => expect.poll(() => store.held.length).toBe(1);
  /** Long enough for a wrong ack to arrive and be believed. */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("isn't synced until the edit is stored", async () => {
    const store = await start();
    const doc = new Y.Doc();
    const a = client("editor", doc);
    a.connect();
    await until(a, synced);
    doc.getText("t").insert(0, "hello");
    await writing(store);
    await pause();
    expect(a.state).toMatchObject({ status: "syncing", pending: 1 });
    await store.only.commit();
    await until(a, synced);
  });

  it("isn't synced after a delete when only the batch before it is stored", async () => {
    const store = await start();
    const doc = new Y.Doc();
    const a = client("editor", doc);
    a.connect();
    await until(a, synced);
    doc.getText("t").insert(0, "hello");
    await writing(store);
    const insert = store.only;
    doc.getText("t").delete(0, 2);
    // The fence's ping, pong and empty update all go through before the commit.
    await expect
      .poll(() => server?.metrics.render())
      .toMatch(/messages_received_total\{type="sync-update"\} 3/);
    await insert.commit();
    await writing(store);
    await pause();
    expect(a.state).toMatchObject({ status: "syncing" });
    await store.only.commit();
    await until(a, synced);
  });

  it.each([
    ["insert", (t: Y.Text) => t.insert(0, "more")],
    ["delete", (t: Y.Text) => t.delete(0, 2)],
  ] as const)(
    "isn't synced on reconnecting until an %s from the last connection is stored",
    async (_, edit) => {
      const store = await start();
      store.auto = true;
      const doc = new Y.Doc();
      doc.getText("t").insert(0, "hello");
      const a = client("editor", doc);
      a.connect();
      await until(a, synced);
      store.auto = false;

      edit(doc.getText("t"));
      await writing(store);
      a.simulateOffline(true);
      await until(a, (s) => s.status === "offline");
      a.simulateOffline(false);
      // The server has the edit in memory, so the client has nothing new to send.
      await expect
        .poll(() => server?.metrics.render())
        .toMatch(/messages_received_total\{type="sync-step2"\} 2/);
      await pause();
      expect(a.state.status).not.toBe("synced");
      await store.only.commit();
      await until(a, synced);
      expect(a.state.pending).toBe(0);
    },
  );
});
