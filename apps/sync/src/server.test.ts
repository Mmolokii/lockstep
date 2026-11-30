import { once } from "node:events";
import { connect as tcpConnect } from "node:net";
import { CloseCode, encodeAwarenessUpdate, parseAwarenessUpdate } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { roomIdFromPath, type SyncServer, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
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
