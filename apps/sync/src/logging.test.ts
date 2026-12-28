import { CloseCode, encode, encodeAwarenessUpdate, PROTOCOL_VERSION } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "./log.ts";
import { type SyncServer, startSyncServer } from "./server.ts";
import { connectClient } from "./testing/client.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { connectStalledClient } from "./testing/stalled-client.ts";
import { createTokenVerifier } from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

/** Goes into every client-controlled field: document text, presence, frames, close reasons. */
const MARKER = "LockstepPayloadMarker7f3a";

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

async function startLogged(extra: { heartbeatMs?: number } = {}) {
  const lines: string[] = [];
  server = await startSyncServer({
    port: 0,
    verifier,
    logger: createLogger({ level: "debug", write: (line) => lines.push(line) }),
    ...extra,
  });
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { lines, parsed, port: server.port };
}

/**
 * Patterns for every form the marker's bytes could take in a log line, at
 * any position inside a frame: raw, hex, base64 at each of the three byte
 * alignments, a Buffer's or array's JSON (`[76,111,...]`), and a Uint8Array's
 * JSON (`{"0":76,"1":111,...}`).
 */
function leakPatterns(text: string): RegExp[] {
  const bytes = Buffer.from(text);
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  const base64 = [0, 1, 2].flatMap((shift) => {
    const shifted = Buffer.concat([Buffer.alloc(shift), bytes]);
    // Drop the groups that mix in the prefix or the padding.
    const inner = (encoded: string) => encoded.slice(shift === 0 ? 0 : 4, -4);
    return [inner(shifted.toString("base64")), inner(shifted.toString("base64url"))];
  });
  const decimals = [...bytes];
  return [
    ...[text, bytes.toString("hex"), ...base64].map((s) => new RegExp(literal(s))),
    new RegExp(decimals.join(",")),
    // Quotes are escaped (\") when that JSON ends up inside a string field.
    new RegExp(decimals.map((b) => `\\\\?"\\d+\\\\?":${b}`).join(",")),
  ];
}

describe("structured logs (#40)", () => {
  it("never contain payload bytes, tokens or client-chosen text, whatever clients send", async () => {
    const { lines, parsed, port } = await startLogged();
    const tokens: string[] = [];
    const issue = (role: "editor" | "viewer" = "editor") => {
      const token = tokenFor(keys, DOC, role);
      tokens.push(token);
      return token;
    };

    // An editor writes the marker into the document and into its presence.
    const editor = connectClient({ port, docId: DOC, token: issue() });
    await editor.handshake;
    editor.doc.getText("t").insert(0, `${MARKER} in the text`);
    await editor.waitUntilSynced();
    editor.send({
      type: "awareness",
      update: encodeAwarenessUpdate([
        { clientID: editor.doc.clientID, clock: 1, state: JSON.stringify({ name: MARKER }) },
      ]),
    });
    // Presence that's rejected echoes nothing either.
    editor.send({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: 1, clock: 1, state: MARKER }]),
    });

    // A second editor receives the marker in its step 2, then leaves cleanly.
    const reader = connectClient({ port, docId: DOC, token: issue() });
    await reader.handshake;
    expect(reader.doc.getText("t").toString()).toContain(MARKER);
    reader.close();
    await reader.closed;

    // A viewer tries to write it: 4403.
    const viewer = connectClient({ port, docId: DOC, token: issue("viewer") });
    await viewer.handshake;
    viewer.doc.getText("t").insert(0, MARKER);
    expect((await viewer.closed).code).toBe(CloseCode.Forbidden);

    // The marker as a binary frame, a text frame, and a token.
    const garbage = connectClient({ port, docId: DOC, token: "", manual: true });
    await garbage.opened;
    garbage.sendRaw(new TextEncoder().encode(MARKER));
    expect((await garbage.closed).code).toBe(CloseCode.MalformedMessage);

    const text = connectClient({ port, docId: DOC, token: "", manual: true });
    await text.opened;
    text.sendRaw(MARKER);
    expect((await text.closed).code).toBe(CloseCode.MalformedMessage);

    const forged = connectClient({ port, docId: DOC, token: `${MARKER}.${MARKER}.${MARKER}` });
    expect((await forged.closed).code).toBe(CloseCode.InvalidToken);

    // The marker in the path, which isn't a room.
    const pathWs = new WebSocket(`ws://127.0.0.1:${port}/rooms/${MARKER}`);
    await new Promise((resolve) => pathWs.addEventListener("close", resolve));

    // The marker as the client's own close reason.
    const leaver = new WebSocket(`ws://127.0.0.1:${port}/rooms/${DOC}`);
    leaver.binaryType = "arraybuffer";
    await new Promise((resolve) => leaver.addEventListener("open", resolve));
    leaver.send(
      encode({ type: "auth", protocolVersion: PROTOCOL_VERSION, token: issue(), traceId: "t-1" }),
    );
    await new Promise((resolve) => leaver.addEventListener("message", resolve, { once: true }));
    leaver.close(4000, MARKER);
    await new Promise((resolve) => leaver.addEventListener("close", resolve));

    editor.close();
    await editor.closed;
    // Seven room sockets: editor, reader, viewer, garbage, text, forged, leaver.
    await eventually(
      () => parsed().filter((l) => l.msg === "connection.close").length === 7,
      "a close line for every room socket",
    );

    // The test can see what was logged: one line per event, every one with a connection ID.
    const log = parsed();
    const events = log.filter((l) => String(l.msg).startsWith("connection."));
    expect(events.length).toBeGreaterThan(15);
    for (const line of events) expect(line.connId).toMatch(/^[0-9a-f-]{36}$/);
    const closes = log.filter((l) => l.msg === "connection.close");
    expect(new Set(closes.map((l) => l.connId)).size).toBe(7);
    expect(closes.map((l) => l.code)).toEqual(
      expect.arrayContaining([1005, CloseCode.Forbidden, CloseCode.MalformedMessage, 4000]),
    );
    expect(log.find((l) => l.traceId === "t-1")).toMatchObject({
      msg: "connection.authenticated",
      userId: "user-1",
      role: "editor",
      grantId: expect.any(String),
    });

    // And none of it carries what clients sent.
    const all = lines.join("\n");
    for (const pattern of leakPatterns(MARKER)) expect(all).not.toMatch(pattern);
    for (const token of tokens) {
      const [, payload, signature] = token.split(".");
      expect(all).not.toContain(payload);
      expect(all).not.toContain(signature);
    }
  });

  it("logs each close once, with the server's reason, sizes and duration", async () => {
    const { parsed, port } = await startLogged();
    const client = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC, "viewer") });
    await client.handshake;
    client.send({ type: "sync-update", update: new Uint8Array([0, 0]) });
    await client.closed;
    await eventually(() => parsed().some((l) => l.msg === "connection.close"), "the close line");

    const lines = parsed();
    const close = lines.filter((l) => l.msg === "connection.close");
    expect(close).toHaveLength(1);
    expect(close[0]).toMatchObject({
      level: "warn",
      initiator: "server",
      code: CloseCode.Forbidden,
      reason: "viewer sent an update",
      framesIn: 4, // auth, step 1, empty step 2, the update
      docId: DOC,
    });
    expect(close[0]?.bytesIn).toBeGreaterThan(0);
    expect(close[0]?.bytesOut).toBeGreaterThan(0);
    expect(close[0]?.durationMs).toBeGreaterThanOrEqual(0);
    const connId = close[0]?.connId;
    expect(lines.filter((l) => l.connId === connId).map((l) => l.msg)).toEqual([
      "connection.open",
      "connection.authenticated",
      "connection.close",
    ]);
  });

  it("logs a failed auth at warn with the reason kind only", async () => {
    const { parsed, port } = await startLogged();
    const other = "11111111-2222-4333-8444-555555555555";
    const wrongRoom = connectClient({ port, docId: DOC, token: tokenFor(keys, other) });
    await wrongRoom.closed;
    const expired = connectClient({
      port,
      docId: DOC,
      token: tokenFor(keys, DOC, "editor", { exp: 1 }),
    });
    await expired.closed;
    await eventually(
      () => parsed().filter((l) => l.msg === "connection.close").length === 2,
      "two close lines",
    );
    expect(
      parsed()
        .filter((l) => l.msg === "connection.auth_failed")
        .map((l) => [l.level, l.reason]),
    ).toEqual([
      ["warn", "wrong-room"],
      ["warn", "expired"],
    ]);
  });

  it("says a drain closed the socket, at info", async () => {
    const { parsed, port } = await startLogged();
    const client = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC) });
    await client.handshake;
    await server?.drain(1_000);
    await eventually(() => parsed().some((l) => l.msg === "connection.close"), "the close line");
    expect(parsed().find((l) => l.msg === "connection.close")).toMatchObject({
      level: "info",
      initiator: "server",
      code: CloseCode.ServiceRestart,
      reason: "server restarting",
    });
  });

  it("says a missed heartbeat closed the socket", async () => {
    const { parsed, port } = await startLogged({ heartbeatMs: 100 });
    await connectStalledClient(port, DOC, tokenFor(keys, DOC));
    await eventually(() => parsed().some((l) => l.msg === "connection.close"), "the close line");
    expect(parsed().find((l) => l.msg === "connection.close")).toMatchObject({
      level: "warn",
      initiator: "server",
      code: 1006,
      reason: "no pong within heartbeat",
    });
  });

  it("logs a non-room path without the path, and a refused upgrade while draining", async () => {
    const { lines, parsed, port } = await startLogged();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/elsewhere`);
    await new Promise((resolve) => ws.addEventListener("close", resolve));
    expect(parsed().find((l) => l.msg === "connection.rejected")).toMatchObject({
      code: CloseCode.RoomNotFound,
    });
    expect(lines.join("\n")).not.toContain("elsewhere");

    // A client that never answers the close keeps the drain open until its budget.
    await connectStalledClient(port, DOC, tokenFor(keys, DOC));
    await eventually(() => server?.rooms.get(DOC).size === 1, "the stalled client to join");
    const draining = server?.drain(1_000);
    const refused = new WebSocket(`ws://127.0.0.1:${port}/rooms/${DOC}`);
    await new Promise((resolve) => refused.addEventListener("close", resolve));
    await draining;
    expect(parsed().some((l) => l.msg === "upgrade.refused" && l.reason === "draining")).toBe(true);
  });
});
