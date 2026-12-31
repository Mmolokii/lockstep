import { once } from "node:events";
import { connect as tcpConnect } from "node:net";
import { CloseCode, encodeAwarenessUpdate, parseAwarenessUpdate } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { roomIdFromPath, type SyncServer, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { HeldStore } from "./testing/held-store.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { connectStalledClient } from "./testing/stalled-client.ts";
import { createTokenVerifier } from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

let server: SyncServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("roomIdFromPath", () => {
  it("accepts /rooms/<lowercase uuid> and nothing else", () => {
    expect(roomIdFromPath(`/rooms/${DOC}`)).toBe(DOC);
    expect(roomIdFromPath(`/rooms/${DOC}?x=1`)).toBe(DOC);
    for (const bad of [
      undefined,
      "",
      "/",
      "/rooms/",
      `/rooms/${DOC.toUpperCase()}`,
      `/rooms/${DOC}/x`,
      `/x/rooms/${DOC}`,
      "/rooms/not-a-uuid",
    ]) {
      expect(roomIdFromPath(bad)).toBeUndefined();
    }
  });
});

describe("sync server", () => {
  it("closes a socket on a non-room path with 4404 after the upgrade", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/not-a-room`);
    const closed = await new Promise<CloseEvent>((resolve) =>
      ws.addEventListener("close", resolve),
    );
    expect([closed.code, closed.reason]).toEqual([CloseCode.RoomNotFound, "not a room path"]);
  });

  it("completes the handshake for a client with a real signed token", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const client = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    expect(client.received.map((m) => m.type)).toEqual([
      "auth-ok",
      "sync-step1",
      "sync-step2",
      "doc-meta",
      "ack",
    ]);
    expect(client.isSynced()).toBe(true);
    expect(server.rooms.count).toBe(1);
    client.close();
    await client.closed;
  });

  it("closes with 4401 when auth doesn't arrive in time", async () => {
    server = await startSyncServer({ port: 0, verifier, authTimeoutMs: 50 });
    const client = connectClient({ port: server.port, docId: DOC, token: "", manual: true });
    expect(await client.closed).toEqual({ code: CloseCode.InvalidToken, reason: "auth timeout" });
  });

  it("closes with 4400 on a text frame over a real socket", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const client = connectClient({ port: server.port, docId: DOC, token: "", manual: true });
    await client.opened;
    client.sendRaw("hello");
    expect(await client.closed).toEqual({ code: CloseCode.MalformedMessage, reason: "text frame" });
  });

  it("closes a frame above the transport cap with 1009", async () => {
    server = await startSyncServer({ port: 0, verifier, maxMessageBytes: 16 });
    const client = connectClient({ port: server.port, docId: DOC, token: "", manual: true });
    await client.opened;
    client.sendRaw(new Uint8Array(33));
    expect((await client.closed).code).toBe(CloseCode.MessageTooBig);
  });

  it("close() ends open sockets and resolves", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const client = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    await server.close();
    server = undefined;
    expect((await client.closed).code).toBe(1006);
  });

  it("fails to start on a port that's taken", async () => {
    server = await startSyncServer({ port: 0, verifier });
    await expect(startSyncServer({ port: server.port, verifier })).rejects.toThrow(/EADDRINUSE/);
  });
});

/** Resolves once `condition` holds, checking every 5 ms; rejects after `timeoutMs`. */
async function eventually(condition: () => boolean, what: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("heartbeats (#37)", () => {
  it("destroys a half-open socket within two intervals and drops it from the room", async () => {
    const INTERVAL = 100;
    const closes: { docId: string; code: number; reason: string }[] = [];
    server = await startSyncServer({
      port: 0,
      verifier,
      heartbeatMs: INTERVAL,
      onConnectionClosed: (info) => closes.push(info),
    });
    const watcher = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await watcher.handshake;

    // A peer that authenticates, shares presence, then never reads again: it can't answer pings.
    const dead = await connectStalledClient(server.port, DOC, tokenFor(keys, DOC));
    const joined = Date.now();
    await eventually(() => server?.rooms.get(DOC).size === 2, "the half-open peer to join");

    await eventually(
      () => server?.socketCount() === 1,
      "the half-open socket to be reaped",
      5 * INTERVAL,
    );
    const elapsed = Date.now() - joined;
    expect(elapsed).toBeLessThanOrEqual(2 * INTERVAL + 60); // two intervals, plus timer slack
    expect(server.rooms.get(DOC).size).toBe(1);
    expect(closes).toEqual([{ docId: DOC, code: 1006, reason: "no pong within heartbeat" }]);
    expect(
      await Promise.race([watcher.closed, new Promise((r) => setTimeout(() => r("open"), 0))]),
    ).toBe("open");
    dead.destroy();
    watcher.close();
  });

  it("reaping a dead peer leaves a healthy client's presence in place", async () => {
    server = await startSyncServer({ port: 0, verifier, heartbeatMs: 50 });
    const watcher = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await watcher.handshake;
    watcher.send({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: 77, clock: 1, state: '{"user":"w"}' }]),
    });
    const dead = await connectStalledClient(server.port, DOC, tokenFor(keys, DOC));
    await eventually(() => server?.rooms.get(DOC).size === 2, "the stalled peer to join");
    await eventually(() => server?.socketCount() === 1, "the stalled peer to be reaped");
    const late = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await late.handshake;
    const seen = late.received.flatMap((m) => {
      if (m.type !== "awareness") return [];
      const parsed = parseAwarenessUpdate(m.update);
      return parsed.ok ? parsed.entries : [];
    });
    expect(seen).toEqual([{ clientID: 77, clock: 1, state: '{"user":"w"}' }]);
    dead.destroy();
    watcher.close();
    late.close();
  });

  it("keeps a healthy client, which answers pings itself, across many intervals", async () => {
    const closes: unknown[] = [];
    server = await startSyncServer({
      port: 0,
      verifier,
      heartbeatMs: 20,
      onConnectionClosed: (info) => closes.push(info),
    });
    const client = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    await new Promise((r) => setTimeout(r, 300)); // fifteen intervals
    expect(server.socketCount()).toBe(1);
    expect(closes).toEqual([]);
    client.doc.getText("content").insert(0, "still connected");
    await client.waitUntilSynced();
    client.close();
  });
});

describe("graceful drain (#38)", () => {
  it("closes every client with 1012 and reports each close", async () => {
    const closes: { code: number; reason: string }[] = [];
    server = await startSyncServer({
      port: 0,
      verifier,
      onConnectionClosed: ({ code, reason }) => closes.push({ code, reason }),
    });
    const a = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    const b = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await Promise.all([a.handshake, b.handshake]);
    expect(server.isDraining()).toBe(false);

    const result = await server.drain(2000);
    expect(server.isDraining()).toBe(true);
    expect(result).toMatchObject({ clients: 2, terminated: 0 });
    expect(result.durationMs).toBeLessThan(2000);
    const expected = { code: 1012, reason: "server restarting" };
    expect(await a.closed).toEqual(expected);
    expect(await b.closed).toEqual(expected);
    expect(closes).toEqual([expected, expected]);
  });

  it("stops accepting connections once it begins", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const port = server.port;
    await server.drain();
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    const late = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC) });
    expect((await late.closed).code).toBe(1006); // never opened
  });

  it("while it runs, refuses new WebSockets with 503 but keeps answering health checks", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const port = server.port;
    // A client that never answers the close frame keeps the drain running until its budget.
    const stalled = await connectStalledClient(port, DOC, tokenFor(keys, DOC));
    await eventually(() => server?.rooms.get(DOC).size === 1, "the stalled client to join");
    const drained = server.drain(1000);

    const socket = tcpConnect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      `GET /rooms/${DOC} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    const [reply] = (await once(socket, "data")) as [Buffer];
    expect(reply.toString("latin1").split("\r\n", 1)[0]).toBe("HTTP/1.1 503 Service Unavailable");
    socket.destroy();

    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect([ready.status, await ready.json()]).toEqual([503, { ready: false, reason: "draining" }]);
    const live = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(live.status).toBe(200);

    stalled.destroy();
    expect((await drained).clients).toBe(1);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it("destroys sockets that haven't closed when the budget runs out", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const healthy = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await healthy.handshake;
    // Never reads, so it never answers the close frame.
    const stalled = await connectStalledClient(server.port, DOC, tokenFor(keys, DOC));
    await eventually(() => server?.rooms.get(DOC).size === 2, "the stalled client to join");

    const BUDGET = 200;
    const result = await server.drain(BUDGET);
    expect(result).toMatchObject({ clients: 2, terminated: 1 });
    expect(result.durationMs).toBeGreaterThanOrEqual(BUDGET - 5);
    expect(result.durationMs).toBeLessThan(BUDGET + 100);
    expect(server.socketCount()).toBe(0);
    expect((await healthy.closed).code).toBe(1012);
    stalled.destroy();
  });

  it("resolves at once with no clients, and a second call returns the same drain", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const first = server.drain();
    expect(server.drain()).toBe(first);
    expect(await first).toMatchObject({ clients: 0, terminated: 0 });
  });
});

describe("a drain with storage (#64)", () => {
  const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  let store: HeldStore;
  /** A server that saves only when asked, and a client in `docId`. */
  async function start() {
    store = new HeldStore();
    server = await startSyncServer({ port: 0, verifier, store, flushIntervalMs: 60_000 });
    return server;
  }
  async function join(docId = DOC) {
    const port = server?.port as number;
    const client = connectClient({ port, docId, token: tokenFor(keys, docId) });
    await client.handshake;
    return client;
  }
  const textOf = (c: Awaited<ReturnType<typeof join>>) => c.doc.getText("content");
  const typed = async (c: Awaited<ReturnType<typeof join>>, docId: string, text: string) => {
    textOf(c).insert(0, text);
    const room = server?.rooms.get(docId);
    await eventually(
      () => room?.doc.getText("content").toString() === textOf(c).toString(),
      "the edit to arrive",
    );
  };
  const saves = (count: number) => eventually(() => store.held.length === count, `${count} saves`);

  it("saves a room, sends the ack, and only then closes its clients", async () => {
    const { drain } = await start();
    const client = await join();
    await typed(client, DOC, "unsaved");
    expect(client.isSynced()).toBe(false);
    let closed = false;
    void client.closed.then(() => {
      closed = true;
    });
    const drained = drain(2_000);
    await saves(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    await store.only.commit();
    expect((await client.closed).code).toBe(1012);
    expect(client.isSynced()).toBe(true);
    expect(await drained).toMatchObject({ clients: 1, terminated: 0, unsavedRooms: 0 });
  });

  it("doesn't make one room's clients wait for another room", async () => {
    const { drain } = await start();
    const [a, b] = [await join(), await join(OTHER)];
    await typed(a, DOC, "slow");
    const started = performance.now();
    const drained = drain(4_000);
    expect((await b.closed).code).toBe(1012);
    // Well before the drain gives up on saving and closes everyone.
    expect(performance.now() - started).toBeLessThan(1_000);
    await store.only.commit();
    expect((await a.closed).code).toBe(1012);
    await drained;
  });

  it("saves an edit that arrives during the save, though it's too late to acknowledge", async () => {
    const { drain } = await start();
    const client = await join();
    await typed(client, DOC, "one ");
    const drained = drain(2_000);
    await saves(1);
    await typed(client, DOC, "two ");
    await store.only.commit();
    expect((await client.closed).code).toBe(1012);
    expect(client.isSynced()).toBe(false);
    await saves(1);
    await store.only.commit();
    expect(await drained).toMatchObject({ unsavedRooms: 0 });
    expect(store.committed).toHaveLength(2);
  });

  it("stays within its budget when storage is stuck, and closes clients cleanly", async () => {
    const { drain } = await start();
    const client = await join();
    await typed(client, DOC, "unsaved");
    const BUDGET = 400;
    const result = await drain(BUDGET);
    expect(result).toMatchObject({ clients: 1, terminated: 0, unsavedRooms: 1 });
    expect(result.durationMs).toBeLessThan(BUDGET + 100);
    // 1012, not 1006: the client reconnects at once and brings its edit along.
    expect((await client.closed).code).toBe(1012);
    expect(client.isSynced()).toBe(false);
  });

  it("closes a client that is still waiting for its document", async () => {
    const { drain, port } = await start();
    store.loadGate = new Promise(() => undefined);
    const waiting = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC) });
    await eventually(() => store.epoch === 1, "the load to start");
    const result = await drain(2_000);
    expect((await waiting.closed).code).toBe(1012);
    expect(result.durationMs).toBeLessThan(1_000);
  });

  it("saves rooms that nobody is in any more", async () => {
    const { drain } = await start();
    const client = await join();
    await typed(client, DOC, "left behind");
    client.close();
    await eventually(() => server?.socketCount() === 0, "the client to leave");
    store.auto = true;
    expect(await drain(2_000)).toMatchObject({ clients: 0, unsavedRooms: 0 });
    expect(store.committed).toHaveLength(1);
  });

  it("doesn't start a compaction", async () => {
    store = new HeldStore();
    server = await startSyncServer({
      port: 0,
      verifier,
      store,
      flushIntervalMs: 60_000,
      compactRows: 1,
    });
    const client = await join();
    await typed(client, DOC, "x");
    store.auto = true;
    await server.drain(2_000);
    expect(store.committed).toHaveLength(1);
    expect(store.snapshot).toBeUndefined();
  });
});

describe("health endpoints (#39, ADR 0012)", () => {
  const get = (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${server?.port}${path}`, init);

  it("/healthz says the process answers", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const res = await get("/healthz");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("/healthz says which commit is running, when it was told", async () => {
    server = await startSyncServer({ port: 0, verifier, release: "abc123" });
    expect(await (await get("/healthz")).json()).toEqual({ status: "ok", release: "abc123" });
  });

  it("/readyz is true until a drain begins", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const res = await get("/readyz");
    expect([res.status, await res.json()]).toEqual([200, { ready: true }]);
  });

  it("ignores query strings and answers HEAD without a body", async () => {
    server = await startSyncServer({ port: 0, verifier });
    expect((await get("/readyz?probe=fly")).status).toBe(200);
    const head = await get("/healthz", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("refuses other methods with 405 and other paths with 404", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const post = await get("/healthz", { method: "POST" });
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    expect((await get("/")).status).toBe(404);
    expect((await get("/healthz/extra")).status).toBe(404);
  });
});
