import { CloseCode, encode, encodeAwarenessUpdate, PROTOCOL_VERSION } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { closeCodeLabel, rejectReason, SyncMetrics } from "./metrics.ts";
import { type SyncServer, startSyncServer } from "./server.ts";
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

async function eventually(condition: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Parses the exposition format into `name{labels}` → value. Fails on any line it can't read. */
function parse(text: string): Map<string, number> {
  const samples = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("# HELP ") || line.startsWith("# TYPE ")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?) (\S+)$/.exec(line);
    if (match === null) throw new Error(`unreadable line: ${line}`);
    samples.set(match[1] as string, Number(match[2]));
  }
  return samples;
}

async function scrape(port: number | undefined): Promise<Map<string, number>> {
  const res = await fetch(`http://127.0.0.1:${port}/metrics`);
  expect(res.status).toBe(200);
  return parse(await res.text());
}

describe("rejectReason", () => {
  it("maps every rejecting close code, and not the routine ones", () => {
    expect(
      [
        CloseCode.MalformedMessage,
        CloseCode.InvalidToken,
        CloseCode.Forbidden,
        CloseCode.RoomNotFound,
        CloseCode.TooLarge,
        CloseCode.MessageTooBig,
        CloseCode.UnsupportedVersion,
        CloseCode.RateLimited,
        CloseCode.TryAgainLater,
      ].map(rejectReason),
    ).toEqual([
      "malformed",
      "unauthenticated",
      "forbidden",
      "room-not-found",
      "too-large",
      "too-large",
      "unsupported-version",
      "rate-limited",
      "slow-consumer",
    ]);
    expect([1000, 1012, 1006].map(rejectReason)).toEqual([undefined, undefined, undefined]);
  });
});

describe("closeCodeLabel", () => {
  it("keeps Lockstep's and the standard codes, and folds client-chosen ones into other", () => {
    expect([1000, 1001, 1005, 1006, 1012, 4403].map(closeCodeLabel)).toEqual([
      "1000",
      "1001",
      "1005",
      "1006",
      "1012",
      "4403",
    ]);
    expect([3000, 4000, 4999, 1002].map(closeCodeLabel)).toEqual([
      "other",
      "other",
      "other",
      "other",
    ]);
    expect(closeCodeLabel(undefined)).toBe("none");
  });
});

describe("SyncMetrics", () => {
  it("starts every bounded series at 0 so rates work from the first scrape", () => {
    const m = new SyncMetrics({
      connections: () => 0,
      rooms: () => 0,
      unsavedRooms: () => 0,
      oldestUnsavedMs: () => 0,
      unsavedBytes: () => 0,
      draining: () => false,
      grantCheckAgeMs: () => 2_500,
    });
    const samples = parse(m.render());
    m.stop();
    expect(samples.get('lockstep_sync_rejects_total{reason="slow-consumer"}')).toBe(0);
    expect(samples.get('lockstep_sync_auth_failures_total{reason="timeout"}')).toBe(0);
    expect(samples.get('lockstep_sync_messages_received_total{type="unparsed"}')).toBe(0);
    expect(samples.get('lockstep_sync_sent_bytes_total{type="ack"}')).toBe(0);
    expect(samples.get("lockstep_sync_connections_opened_total")).toBe(0);
    for (const reason of ["missing", "unreadable", "unavailable"]) {
      expect(samples.get(`lockstep_sync_load_failures_total{reason="${reason}"}`)).toBe(0);
    }
    for (const reason of ["superseded", "deleted"]) {
      expect(samples.get(`lockstep_sync_writers_lost_total{reason="${reason}"}`)).toBe(0);
    }
    expect(samples.get("lockstep_sync_flush_failures_total")).toBe(0);
    expect(samples.get("process_resident_memory_bytes")).toBeGreaterThan(0);
    expect(samples.get("nodejs_heap_used_bytes")).toBeGreaterThan(0);
  });

  it("reports saving and loading, in seconds (#67)", () => {
    const m = new SyncMetrics({
      connections: () => 0,
      rooms: () => 0,
      unsavedRooms: () => 0,
      oldestUnsavedMs: () => 1_500,
      unsavedBytes: () => 42,
      draining: () => false,
      grantCheckAgeMs: () => 2_500,
    });
    m.ended("check", 3);
    m.flushed(30);
    m.flushFailed();
    m.flushFailed();
    m.loaded(200, 1_000);
    m.loadFailed("missing");
    m.compacted(2_000);
    m.writerLost("deleted");
    const text = m.render();
    m.stop();
    const samples = parse(text);
    const value = (name: string) => samples.get(`lockstep_sync_${name}`);
    expect(value("oldest_unsaved_edit_seconds")).toBe(1.5);
    expect(value("unsaved_bytes")).toBe(42);
    expect(value('grants_ended_total{source="check"}')).toBe(3);
    expect(value('grants_ended_total{source="notice"}')).toBe(0);
    expect(value("grant_check_age_seconds")).toBe(2.5);
    expect(value("flush_duration_seconds_sum")).toBe(0.03);
    expect(value('flush_duration_seconds_bucket{le="0.025"}')).toBe(0);
    expect(value('flush_duration_seconds_bucket{le="0.05"}')).toBe(1);
    expect(value("flush_failures_total")).toBe(2);
    expect(value("load_duration_seconds_sum")).toBe(0.2);
    // A thousand updates is where compaction starts, so it's a bucket's edge.
    expect(value('load_rows_bucket{le="500"}')).toBe(0);
    expect(value('load_rows_bucket{le="1000"}')).toBe(1);
    expect(value('load_failures_total{reason="missing"}')).toBe(1);
    expect(value('load_failures_total{reason="unavailable"}')).toBe(0);
    expect(value("compaction_duration_seconds_sum")).toBe(2);
    expect(value('writers_lost_total{reason="deleted"}')).toBe(1);
    expect(value('writers_lost_total{reason="superseded"}')).toBe(0);
    expect(text).toContain("# TYPE lockstep_sync_flush_duration_seconds histogram");
  });

  it("reports event-loop lag since the last scrape", async () => {
    const m = new SyncMetrics({
      connections: () => 0,
      rooms: () => 0,
      unsavedRooms: () => 0,
      oldestUnsavedMs: () => 0,
      unsavedBytes: () => 0,
      draining: () => false,
      grantCheckAgeMs: () => 2_500,
    });
    // Block the loop for ~60 ms, then let the monitor sample.
    await new Promise((r) => setTimeout(r, 30));
    const until = performance.now() + 60;
    while (performance.now() < until) {
      // busy wait
    }
    await new Promise((r) => setTimeout(r, 30));
    const first = parse(m.render());
    const second = parse(m.render());
    m.stop();
    expect(first.get("lockstep_sync_event_loop_lag_max_seconds")).toBeGreaterThan(0.04);
    // Reset after each scrape: the block doesn't show in the next one.
    expect(second.get("lockstep_sync_event_loop_lag_max_seconds")).toBeLessThan(0.04);
    for (const name of ["p50", "p99"]) {
      expect(first.get(`lockstep_sync_event_loop_lag_${name}_seconds`)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("/metrics endpoint (#41)", () => {
  it("serves only on its own port, GET and HEAD, as Prometheus text", async () => {
    server = await startSyncServer({ port: 0, verifier, metricsPort: 0 });
    expect(server.metricsPort).toBeGreaterThan(0);
    expect(server.metricsPort).not.toBe(server.port);

    const res = await fetch(`http://127.0.0.1:${server.metricsPort}/metrics?x=1`);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.text()).endsWith("\n")).toBe(true);

    const head = await fetch(`http://127.0.0.1:${server.metricsPort}/metrics`, { method: "HEAD" });
    expect([head.status, await head.text()]).toEqual([200, ""]);
    const post = await fetch(`http://127.0.0.1:${server.metricsPort}/metrics`, { method: "POST" });
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    expect((await fetch(`http://127.0.0.1:${server.metricsPort}/healthz`)).status).toBe(404);
    // The public port doesn't serve metrics.
    expect((await fetch(`http://127.0.0.1:${server.port}/metrics`)).status).toBe(404);
  });

  it("has no listener unless asked", async () => {
    server = await startSyncServer({ port: 0, verifier });
    expect(server.metricsPort).toBeUndefined();
  });

  it("counts connections, rooms, messages and bytes by type, rejects, auth failures and closes", async () => {
    server = await startSyncServer({ port: 0, verifier, metricsPort: 0 });
    const port = server.port;
    const before = await scrape(server.metricsPort);
    expect(before.get("lockstep_sync_connections")).toBe(0);
    expect(before.get("lockstep_sync_rooms")).toBe(0);

    const a = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC) });
    const b = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC) });
    await Promise.all([a.handshake, b.handshake]);
    a.doc.getText("t").insert(0, "hello");
    await a.waitUntilSynced();
    await b.waitFor((m) => m.type === "sync-update");
    // Presence that isn't JSON: rejected, socket kept.
    a.send({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: a.doc.clientID, clock: 1, state: "{" }]),
    });
    await a.waitFor((m) => m.type === "error");

    const live = await scrape(server.metricsPort);
    expect(live.get("lockstep_sync_connections")).toBe(2);
    expect(live.get("lockstep_sync_rooms")).toBe(1);
    expect(live.get("lockstep_sync_connections_opened_total")).toBe(2);
    expect(live.get("lockstep_sync_connections_authenticated_total")).toBe(2);
    expect(live.get('lockstep_sync_messages_received_total{type="auth"}')).toBe(2);
    expect(live.get('lockstep_sync_messages_received_total{type="sync-update"}')).toBe(1);
    expect(live.get('lockstep_sync_messages_received_total{type="awareness"}')).toBe(1);
    // A's update goes to B once; every client got auth-ok and its own acks.
    expect(live.get('lockstep_sync_messages_sent_total{type="sync-update"}')).toBe(1);
    expect(live.get('lockstep_sync_messages_sent_total{type="auth-ok"}')).toBe(2);
    expect(live.get('lockstep_sync_messages_sent_total{type="error"}')).toBe(1);
    expect(live.get('lockstep_sync_received_bytes_total{type="sync-update"}')).toBeGreaterThan(5);
    expect(live.get('lockstep_sync_sent_bytes_total{type="sync-update"}')).toBe(
      live.get('lockstep_sync_received_bytes_total{type="sync-update"}'),
    );
    expect(live.get('lockstep_sync_rejects_total{reason="awareness-rejected"}')).toBe(1);

    // Rejects that close the socket.
    const viewer = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC, "viewer") });
    await viewer.handshake;
    viewer.doc.getText("t").insert(0, "x");
    expect((await viewer.closed).code).toBe(CloseCode.Forbidden);
    const garbage = connectClient({ port, docId: DOC, token: "", manual: true });
    await garbage.opened;
    garbage.sendRaw(new Uint8Array([99]));
    expect((await garbage.closed).code).toBe(CloseCode.MalformedMessage);
    const expired = connectClient({
      port,
      docId: DOC,
      token: tokenFor(keys, DOC, "editor", { exp: 1 }),
    });
    expect((await expired.closed).code).toBe(CloseCode.InvalidToken);
    const lost = new WebSocket(`ws://127.0.0.1:${port}/nowhere`);
    await new Promise((r) => lost.addEventListener("close", r));

    // A client that closes with a code of its own choosing.
    const chooser = new WebSocket(`ws://127.0.0.1:${port}/rooms/${DOC}`);
    chooser.binaryType = "arraybuffer";
    await new Promise((r) => chooser.addEventListener("open", r));
    chooser.send(
      encode({
        type: "auth",
        protocolVersion: PROTOCOL_VERSION,
        token: tokenFor(keys, DOC),
        traceId: "",
      }),
    );
    await new Promise((r) => chooser.addEventListener("message", r, { once: true }));
    chooser.close(4321, "bye");
    await new Promise((r) => chooser.addEventListener("close", r));
    a.close();
    b.close();
    await Promise.all([a.closed, b.closed]);
    await eventually(() => server?.socketCount() === 0, "every socket to close");

    const after = await scrape(server.metricsPort);
    expect(after.get("lockstep_sync_connections")).toBe(0);
    expect(after.get('lockstep_sync_rejects_total{reason="forbidden"}')).toBe(1);
    expect(after.get('lockstep_sync_rejects_total{reason="malformed"}')).toBe(1);
    expect(after.get('lockstep_sync_rejects_total{reason="unauthenticated"}')).toBe(1);
    expect(after.get('lockstep_sync_rejects_total{reason="room-not-found"}')).toBe(1);
    expect(after.get('lockstep_sync_auth_failures_total{reason="expired"}')).toBe(1);
    expect(after.get('lockstep_sync_messages_received_total{type="unparsed"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="server",code="4403"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="server",code="4400"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="server",code="4401"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="server",code="4404"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="client",code="other"}')).toBe(1);
    expect(after.get('lockstep_sync_closes_total{initiator="client",code="1005"}')).toBe(2);
    expect(after.get("lockstep_sync_connections_opened_total")).toBe(6);
    expect(after.get("lockstep_sync_connections_authenticated_total")).toBe(4);
  });

  it("counts the library's 1009 for a frame over twice the limit as a server close", async () => {
    server = await startSyncServer({
      port: 0,
      verifier,
      metricsPort: 0,
      maxMessageBytes: 1024,
      maxDocBytes: 1024,
      maxBufferedBytes: 4096,
    });
    const client = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    client.sendRaw(new Uint8Array(4096));
    expect((await client.closed).code).toBe(CloseCode.MessageTooBig);
    await eventually(() => server?.socketCount() === 0, "the socket to close");
    const samples = await scrape(server.metricsPort);
    expect(samples.get('lockstep_sync_rejects_total{reason="too-large"}')).toBe(1);
    expect(samples.get('lockstep_sync_closes_total{initiator="server",code="1009"}')).toBe(1);
  });

  it("reports draining and refused upgrades during a drain", async () => {
    server = await startSyncServer({ port: 0, verifier, metricsPort: 0 });
    // A client that never answers the close keeps the drain open until its budget.
    await connectStalledClient(server.port, DOC, tokenFor(keys, DOC));
    await eventually(() => server?.rooms.get(DOC).size === 1, "the stalled client to join");
    const metricsPort = server.metricsPort;
    const draining = server.drain(1_000);
    const mid = await scrape(metricsPort);
    expect(mid.get("lockstep_sync_draining")).toBe(1);
    const refused = new WebSocket(`ws://127.0.0.1:${server.port}/rooms/${DOC}`);
    await new Promise((r) => refused.addEventListener("close", r));
    const later = await scrape(metricsPort);
    expect(later.get('lockstep_sync_rejects_total{reason="draining"}')).toBe(1);
    await draining;
    // The metrics listener closes with the drain.
    await expect(fetch(`http://127.0.0.1:${metricsPort}/metrics`)).rejects.toThrow();
  });

  it("never puts a document or user ID in a label", async () => {
    server = await startSyncServer({ port: 0, verifier, metricsPort: 0 });
    const client = connectClient({ port: server.port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    const text = await (await fetch(`http://127.0.0.1:${server.metricsPort}/metrics`)).text();
    expect(text).not.toContain(DOC);
    expect(text).not.toContain("user-1");
    client.close();
    await client.closed;
  });
});
