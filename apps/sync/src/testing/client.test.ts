import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type SyncServer, startSyncServer } from "../server.ts";
import { createTokenVerifier } from "../tokens.ts";
import { connectClient, type TestClient } from "./client.ts";
import { generateKeyPair, tokenFor } from "./keys.ts";

/** The test client is what verify scenarios trust, so it gets its own tests. */
const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair();

let server: SyncServer;
const clients: TestClient[] = [];
beforeEach(async () => {
  server = await startSyncServer({
    port: 0,
    verifier: createTokenVerifier(new Map([[keys.kid, keys.publicKey]])),
  });
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server.close();
});

function client(doc?: Y.Doc): TestClient {
  const c = connectClient({
    port: server.port,
    docId: DOC,
    token: tokenFor(keys, DOC),
    ...(doc ? { doc } : {}),
  });
  clients.push(c);
  return c;
}

describe("test client", () => {
  it("is not synced before its first ack", () => {
    const c = client();
    expect(c.isSynced()).toBe(false);
    expect(c.lastAck()).toBeUndefined();
  });

  it("sends local edits after the handshake and reports synced only once they're acked", async () => {
    const c = client();
    await c.handshake;
    c.doc.getText("content").insert(0, "typed");
    expect(c.isSynced()).toBe(false);
    await c.waitUntilSynced();
    expect(server.rooms.get(DOC).doc.getText("content").toString()).toBe("typed");
  });

  it("sends state that existed before it connected in its step 2", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "offline");
    const c = client(doc);
    await c.waitUntilSynced();
    expect(server.rooms.get(DOC).doc.getText("content").toString()).toBe("offline");
  });

  it("catches up an edit made between auth-ok and the first ack", async () => {
    const c = client();
    await c.waitFor((m) => m.type === "auth-ok");
    c.doc.getText("content").insert(0, "mid-handshake");
    await c.waitUntilSynced();
    expect(server.rooms.get(DOC).doc.getText("content").toString()).toBe("mid-handshake");
  });

  it("applies updates from other clients", async () => {
    const a = client();
    const b = client();
    await Promise.all([a.handshake, b.handshake]);
    a.doc.getText("content").insert(0, "hello b");
    await b.waitFor((m) => m.type === "sync-update");
    expect(b.doc.getText("content").toString()).toBe("hello b");
  });

  it("rejects waitFor and waitUntilSynced after their timeouts", async () => {
    const c = client();
    await c.handshake;
    await expect(c.waitFor((m) => m.type === "error", 20)).rejects.toThrow(/timed out after 20 ms/);
    const manual = connectClient({ port: server.port, docId: DOC, token: "", manual: true });
    clients.push(manual);
    await expect(manual.waitUntilSynced(20)).rejects.toThrow(/an ack covering local state/);
  });

  it("in manual mode sends nothing on its own", async () => {
    const c = connectClient({
      port: server.port,
      docId: DOC,
      token: tokenFor(keys, DOC),
      manual: true,
    });
    clients.push(c);
    await c.opened;
    c.send({ type: "auth", protocolVersion: 1, token: tokenFor(keys, DOC), traceId: "" });
    await c.waitFor((m) => m.type === "sync-step1");
    expect(c.received.map((m) => m.type)).toEqual(["auth-ok", "sync-step1"]);
  });
});
