import { CloseCode } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { roomIdFromPath, type SyncServer, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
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
  it("answers plain HTTP with 404 until the health endpoints land (#39)", async () => {
    server = await startSyncServer({ port: 0, verifier });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(404);
  });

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
