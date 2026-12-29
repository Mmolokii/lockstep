import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createLogger } from "./log.ts";
import { MAX_NOTICE_BYTES, NOTICE_PATH } from "./notices.ts";
import { type SyncServer, startSyncServer } from "./server.ts";
import { connectClient, type TestClient } from "./testing/client.ts";
import { HeldStore } from "./testing/held-store.ts";
import { generateKeyPair, noticeFor, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier } from "./tokens.ts";

// Real sockets and real HTTP, as `web` would send it.

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

let server: SyncServer;
let lines: string[];
const clients: TestClient[] = [];
beforeEach(async () => {
  lines = [];
  const logger = createLogger({ level: "debug", write: (line) => lines.push(line) });
  server = await startSyncServer({ port: 0, verifier, logger });
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server.close();
});

const url = () => `http://127.0.0.1:${server.port}${NOTICE_PATH}`;
const post = async (body: string) => (await fetch(url(), { method: "POST", body })).status;
function join(grant: string, port = server.port): TestClient {
  const token = tokenFor(keys, DOC, "editor", { grant });
  const client = connectClient({ port, docId: DOC, token });
  clients.push(client);
  return client;
}

it("closes exactly the sockets whose access ended, and refuses their tokens from then on", async () => {
  const [gone, stays] = [randomUUID(), randomUUID()];
  const [a, b, other] = [join(gone), join(gone), join(stays)];
  await Promise.all([a, b, other].map((c) => c.handshake));
  expect(await post(noticeFor(keys, [gone, randomUUID()]))).toBe(204);
  const removed = { code: 4403, reason: "access removed" };
  expect(await Promise.all([a.closed, b.closed])).toEqual([removed, removed]);
  expect(await join(gone).closed).toEqual(removed);
  // Again, as a replay would: nothing new.
  expect(await post(noticeFor(keys, [gone]))).toBe(204);
  expect(server.metrics.render()).toContain('grants_ended_total{source="notice"} 2');
  expect(server.metrics.render()).toContain('auth_failures_total{reason="access-ended"} 1');
  expect(server.socketCount()).toBe(1);
  other.doc.getText("content").insert(0, "still here");
  await other.waitUntilSynced();
});

it.each([
  ["changed", 4401, "access changed"],
  ["deleted", 4404, "project deleted"],
] as const)("closes with the code for access that was %s", async (reason, code, text) => {
  const grant = randomUUID();
  const client = join(grant);
  await client.handshake;
  await post(noticeFor(keys, [grant], { reason }));
  expect(await client.closed).toEqual({ code, reason: text });
  // The client did nothing wrong.
  expect(server.metrics.render()).not.toMatch(/rejects_total\{.*\} [1-9]/);
  expect(lines.join("\n")).not.toContain('"level":"warn"');
});

it("refuses anything that isn't a fresh notice signed by web, and says nothing about why", async () => {
  const grant = randomUUID();
  const client = join(grant);
  await client.handshake;
  const forged = generateKeyPair(keys.kid);
  const past = Math.floor(Date.now() / 1000) - 31;
  const good = noticeFor(keys, [grant]);
  for (const body of [
    "",
    "not a notice",
    JSON.stringify({ grants: [grant], reason: "removed" }),
    noticeFor(forged, [grant]),
    noticeFor(keys, [grant], { exp: past }),
    noticeFor(keys, [grant], { reason: "toString" as "removed" }),
    // A room token anyone may have, signed with the same key.
    tokenFor(keys, DOC, "editor", { grant }),
    `${good.slice(0, -4)}AAAA`,
  ]) {
    const response = await fetch(url(), { method: "POST", body });
    expect([response.status, await response.text()]).toEqual([401, ""]);
  }
  expect((await fetch(url())).status).toBe(405);
  client.doc.getText("content").insert(0, "x");
  await client.waitUntilSynced();
  expect(lines.filter((l) => l.includes("notice.refused"))).toHaveLength(8);
  expect(lines.join("\n")).not.toContain(good);
});

it("stops reading at 64 KiB, whatever length is claimed", async () => {
  expect(await post("x".repeat(MAX_NOTICE_BYTES + 1))).toBe(413);
  expect(await post("x".repeat(MAX_NOTICE_BYTES))).toBe(401);
  // Chunked, so there's no length to check first. It never ends, and still gets an answer.
  const socket = connect(server.port, "127.0.0.1");
  const answer = new Promise<string>((resolve) => socket.once("data", (d) => resolve(`${d}`)));
  socket.on("error", () => undefined);
  socket.write(`POST ${NOTICE_PATH} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`);
  const chunk = "x".repeat(16 * 1024);
  for (let i = 0; i < 5; i++) socket.write(`4000\r\n${chunk}\r\n`);
  expect(await answer).toMatch(/^HTTP\/1\.1 413/);
  socket.destroy();
});

it("survives a caller that goes away halfway", async () => {
  const socket = connect(server.port, "127.0.0.1");
  socket.write(`POST ${NOTICE_PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  socket.destroy();
  expect(await post(noticeFor(keys, [randomUUID()]))).toBe(204);
});

it("counts access that ends while the document is still loading", async () => {
  const store = new HeldStore();
  let load: () => void = () => undefined;
  store.loadGate = new Promise((resolve) => {
    load = resolve;
  });
  const slow = await startSyncServer({ port: 0, verifier, store });
  try {
    const grant = randomUUID();
    const client = join(grant, slow.port);
    await expect.poll(() => store.epoch).toBe(1);
    await fetch(`http://127.0.0.1:${slow.port}${NOTICE_PATH}`, {
      method: "POST",
      body: noticeFor(keys, [grant]),
    });
    expect(await client.closed).toEqual({ code: 4403, reason: "access removed" });
    load();
    expect(client.received).toEqual([]);
  } finally {
    await slow.close();
  }
});

it("lets nobody in until it knows what ended before it started", async () => {
  const store = new HeldStore();
  store.auto = true;
  const grant = randomUUID();
  store.ended = [{ grantId: grant, reason: "removed" }];
  store.down = true;
  const fresh = await startSyncServer({
    port: 0,
    verifier,
    store,
    grantCheckMs: 100,
    loadTimeoutMs: 150,
  });
  try {
    expect(await join(randomUUID(), fresh.port).closed).toMatchObject({ code: 1013 });
    // Not even asked for, since loading takes the document over.
    expect(store.epoch).toBe(0);
    store.down = false;
    expect(await join(grant, fresh.port).closed).toMatchObject({ code: 4403 });
    await join(randomUUID(), fresh.port).handshake;
  } finally {
    await fresh.close();
  }
});
