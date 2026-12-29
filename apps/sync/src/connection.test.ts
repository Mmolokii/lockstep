import {
  CloseCode,
  decode,
  ErrorCode,
  encode,
  encodeAwarenessUpdate,
  type Message,
  PROTOCOL_VERSION,
  parseAwarenessUpdate,
} from "@lockstep/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Connection, type ConnectionOptions, type Peer } from "./connection.ts";
import { EndedGrants } from "./ended-grants.ts";
import { type Logger, silentLogger } from "./log.ts";
import { noopConnectionMetrics } from "./metrics.ts";
import { RoomRegistry } from "./room.ts";
import { HeldStore } from "./testing/held-store.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier, type TokenRole } from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const HOUR = 3_600_000;
const OTHER_DOC = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

class FakePeer implements Peer {
  readonly sent: Message[] = [];
  closedWith: { code: number; reason: string } | undefined;
  /** What the socket reports as queued; tests raise it to simulate a client that stopped reading. */
  buffered = 0;
  bufferedAmount(): number {
    return this.buffered;
  }
  send(frame: Uint8Array): void {
    const result = decode(frame);
    if (!result.ok) throw new Error(`server encoded an invalid frame: ${result.error.kind}`);
    this.sent.push(result.message);
  }
  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
  }
  types(): string[] {
    return this.sent.map((m) => m.type);
  }
}

let rooms: RoomRegistry;
let ended: EndedGrants;
beforeEach(() => {
  ended = new EndedGrants({ checkMs: HOUR, log: silentLogger });
  rooms = new RoomRegistry(1000);
});
afterEach(() => {
  vi.useRealTimers();
});

function connect(docId = DOC, limits: Partial<ConnectionOptions> = {}) {
  const peer = new FakePeer();
  const connection = new Connection({
    docId,
    peer,
    rooms,
    verifier,
    ended,
    authTimeoutMs: 5000,
    maxMessageBytes: 4096,
    maxBufferedBytes: 10_000,
    loadTimeoutMs: 5000,
    maxSessionMs: HOUR,
    ratePerSecond: 1000,
    rateBurst: 1000,
    ...limits,
  });
  const receive = (message: Message) => connection.receive(encode(message), true);
  return { peer, connection, receive };
}

function auth(token: string): Message {
  return { type: "auth", protocolVersion: PROTOCOL_VERSION, token, traceId: "t-1" };
}

function opened(role: TokenRole = "editor") {
  const c = connect();
  c.receive(auth(tokenFor(keys, DOC, role)));
  expect(c.connection.isOpen).toBe(true);
  c.peer.sent.length = 0;
  return c;
}

/** An update that inserts `text` from a fresh client. */
function insertUpdate(text: string, base?: Y.Doc): Uint8Array {
  const doc = base ?? new Y.Doc();
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(0, text);
  return Y.encodeStateAsUpdate(doc, before);
}

const EMPTY_UPDATE = new Uint8Array([0, 0]);

describe("before auth", () => {
  it("closes with 4401 when no auth arrives within the deadline", () => {
    vi.useFakeTimers();
    const { peer } = connect();
    vi.advanceTimersByTime(4999);
    expect(peer.closedWith).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(peer.closedWith).toEqual({ code: CloseCode.InvalidToken, reason: "auth timeout" });
  });

  it("closes with 4401 on any message other than auth", () => {
    const { peer, receive } = connect();
    receive({ type: "sync-step1", stateVector: new Uint8Array([0]) });
    expect(peer.closedWith).toEqual({
      code: CloseCode.InvalidToken,
      reason: "message before auth",
    });
    expect(rooms.count).toBe(0);
  });

  it("closes with 4401 on an invalid token, naming the reason", () => {
    const { peer, receive } = connect();
    receive(auth("not.a.token"));
    expect(peer.closedWith).toEqual({ code: CloseCode.InvalidToken, reason: "token malformed" });
  });

  it("closes with 4401 on an expired token", () => {
    const { peer, receive } = connect();
    receive(auth(tokenFor(keys, DOC, "editor", { exp: 1 })));
    expect(peer.closedWith).toEqual({ code: CloseCode.InvalidToken, reason: "token expired" });
  });

  it("closes with 4403 when the token is for another room", () => {
    const { peer, receive } = connect();
    receive(auth(tokenFor(keys, OTHER_DOC)));
    expect(peer.closedWith).toEqual({
      code: CloseCode.Forbidden,
      reason: "token is for another room",
    });
    expect(rooms.count).toBe(0);
  });

  it("closes with 4426 on an unsupported protocol version", () => {
    const { peer, connection } = connect();
    connection.receive(new Uint8Array([2, 9, 1, 0x74, 0]), true);
    expect(peer.closedWith).toEqual({
      code: CloseCode.UnsupportedVersion,
      reason: "unsupported protocol version 9",
    });
  });

  it("does not time out once authenticated", () => {
    vi.useFakeTimers();
    const { peer, receive } = connect();
    receive(auth(tokenFor(keys, DOC)));
    vi.advanceTimersByTime(60_000);
    expect(peer.closedWith).toBeUndefined();
  });
});

describe("malformed input (any state)", () => {
  it("closes with 4400 on a text frame", () => {
    const { peer, connection } = connect();
    connection.receive(new TextEncoder().encode("hello"), false);
    expect(peer.closedWith).toEqual({ code: CloseCode.MalformedMessage, reason: "text frame" });
  });

  it("closes with 4400 on an undecodable frame, with the kind and offset but no contents", () => {
    const { peer, connection } = opened();
    connection.receive(new Uint8Array([0, 2, 9, 1]), true);
    expect(peer.closedWith).toEqual({
      code: CloseCode.MalformedMessage,
      reason: "malformed: truncated at 3",
    });
  });

  it("closes with 4400 on a server-only message, before or after auth", () => {
    const before = connect();
    before.receive({ type: "ack", stateVector: new Uint8Array([0]) });
    expect(before.peer.closedWith).toEqual({
      code: CloseCode.MalformedMessage,
      reason: "server-only message: ack",
    });
    const after = opened();
    after.receive({ type: "doc-meta", docBytes: 1, maxDocBytes: 2 });
    expect(after.peer.closedWith?.code).toBe(CloseCode.MalformedMessage);
  });

  it("closes with 4400 on update bytes that aren't a Yjs update, leaving the room unchanged", () => {
    const { peer, receive } = opened();
    const before = Y.encodeStateVector(rooms.get(DOC).doc);
    receive({ type: "sync-update", update: new Uint8Array([0xff]) });
    expect(peer.closedWith).toEqual({
      code: CloseCode.MalformedMessage,
      reason: "malformed: update",
    });
    expect(Y.encodeStateVector(rooms.get(DOC).doc)).toEqual(before);
  });

  it("closes with 4400 on a malformed state vector in step 1", () => {
    const { peer, receive } = opened();
    receive({ type: "sync-step1", stateVector: new Uint8Array([0xff]) });
    expect(peer.closedWith).toEqual({
      code: CloseCode.MalformedMessage,
      reason: "malformed: state vector",
    });
  });

  it("closes with 4400 on a second auth", () => {
    const { peer, receive } = opened();
    receive(auth(tokenFor(keys, DOC)));
    expect(peer.closedWith).toEqual({ code: CloseCode.MalformedMessage, reason: "second auth" });
  });

  it("ignores frames after it has closed", () => {
    const { peer, connection, receive } = connect();
    receive({ type: "ping", nonce: 1 });
    const closedWith = peer.closedWith;
    receive(auth(tokenFor(keys, DOC)));
    connection.receive(new Uint8Array([0xff]), false);
    expect(peer.closedWith).toBe(closedWith);
    expect(peer.sent).toEqual([]);
  });
});

describe("handshake", () => {
  it("answers a valid auth with auth-ok carrying the token's role, then the server's step 1", () => {
    const { peer, receive } = connect();
    rooms.get(DOC).doc.getText("content").insert(0, "hi");
    receive(auth(tokenFor(keys, DOC, "viewer")));
    expect(peer.sent).toEqual([
      { type: "auth-ok", protocolVersion: PROTOCOL_VERSION, role: 0 },
      { type: "sync-step1", stateVector: Y.encodeStateVector(rooms.get(DOC).doc) },
    ]);
  });

  it("answers the client's step 1 with what it lacks, then doc-meta once", () => {
    const server = rooms.get(DOC).doc;
    server.getText("content").insert(0, "hello");
    const { peer, receive } = opened();
    const client = new Y.Doc();
    receive({ type: "sync-step1", stateVector: Y.encodeStateVector(client) });
    expect(peer.types()).toEqual(["sync-step2", "doc-meta"]);
    const step2 = peer.sent[0] as Extract<Message, { type: "sync-step2" }>;
    Y.applyUpdate(client, step2.update);
    expect(client.getText("content").toString()).toBe("hello");
    expect(peer.sent[1]).toEqual({
      type: "doc-meta",
      docBytes: Y.encodeStateAsUpdate(server).length,
      maxDocBytes: 1000,
    });
    receive({ type: "sync-step1", stateVector: Y.encodeStateVector(client) });
    expect(peer.types()).toEqual(["sync-step2", "doc-meta", "sync-step2"]);
  });

  it("acknowledges an empty step 2 with the room's state vector", () => {
    const { peer, receive } = opened();
    receive({ type: "sync-step2", update: EMPTY_UPDATE });
    expect(peer.sent).toEqual([
      { type: "ack", stateVector: Y.encodeStateVector(rooms.get(DOC).doc) },
    ]);
  });
});

describe("editors", () => {
  it("apply a step 2 or update and get an ack whose state vector covers it", () => {
    const { peer, receive } = opened("editor");
    const client = new Y.Doc();
    receive({ type: "sync-step2", update: insertUpdate("abc", client) });
    receive({ type: "sync-update", update: insertUpdate("x", client) });
    const server = rooms.get(DOC).doc;
    expect(server.getText("content").toString()).toBe("xabc");
    expect(peer.types()).toEqual(["ack", "ack"]);
    const last = peer.sent[1] as Extract<Message, { type: "ack" }>;
    const acked = Y.decodeStateVector(last.stateVector);
    for (const [id, clock] of Y.decodeStateVector(Y.encodeStateVector(client))) {
      expect(acked.get(id)).toBeGreaterThanOrEqual(clock);
    }
  });

  it("get an ack for a duplicate update too", () => {
    const { peer, receive } = opened("editor");
    const update = insertUpdate("dup");
    receive({ type: "sync-update", update });
    receive({ type: "sync-update", update });
    expect(peer.types()).toEqual(["ack", "ack"]);
    expect(rooms.get(DOC).doc.getText("content").toString()).toBe("dup");
  });
});

describe("viewers", () => {
  it("may send an empty step 2 and are acknowledged", () => {
    const { peer, receive } = opened("viewer");
    receive({ type: "sync-step2", update: EMPTY_UPDATE });
    expect(peer.closedWith).toBeUndefined();
    expect(peer.types()).toEqual(["ack"]);
  });

  it("are closed with 4403 for a non-empty step 2, and nothing is applied", () => {
    const { peer, receive } = opened("viewer");
    receive({ type: "sync-step2", update: insertUpdate("stale offline edit") });
    expect(peer.closedWith).toEqual({
      code: CloseCode.Forbidden,
      reason: "viewer sent a non-empty step 2",
    });
    expect(rooms.get(DOC).doc.getText("content").toString()).toBe("");
  });

  it("are closed with 4403 for any update, even an empty one", () => {
    for (const update of [insertUpdate("x"), EMPTY_UPDATE]) {
      const { peer, receive } = opened("viewer");
      receive({ type: "sync-update", update });
      expect(peer.closedWith).toEqual({
        code: CloseCode.Forbidden,
        reason: "viewer sent an update",
      });
    }
    expect(rooms.get(DOC).doc.getText("content").toString()).toBe("");
  });

  it("may still ping", () => {
    const { peer, receive } = opened("viewer");
    receive({ type: "ping", nonce: 7 });
    expect(peer.sent).toEqual([{ type: "pong", nonce: 7 }]);
  });
});

describe("rooms", () => {
  it("send updates that don't come from a member (a future restore) to every member", () => {
    const a = opened();
    rooms.get(DOC).doc.getText("content").insert(0, "restored");
    expect(a.peer.types()).toEqual(["sync-update"]);
  });

  it("send an editor's update to every other connection, never back to its sender", () => {
    const a = opened("editor");
    const b = opened("viewer");
    const c = opened("editor");
    a.receive({ type: "sync-update", update: insertUpdate("from a") });
    expect(a.peer.types()).toEqual(["ack"]);
    expect(b.peer.types()).toEqual(["sync-update"]);
    expect(c.peer.types()).toEqual(["sync-update"]);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, (b.peer.sent[0] as Extract<Message, { type: "sync-update" }>).update);
    expect(replica.getText("content").toString()).toBe("from a");
  });

  it("stop sending to a connection once it closes", () => {
    const a = opened("editor");
    const b = opened("editor");
    b.connection.dispose();
    a.receive({ type: "sync-update", update: insertUpdate("after") });
    expect(b.peer.sent).toEqual([]);
    expect(rooms.get(DOC).size).toBe(1);
  });

  it("don't deliver to a connection that hasn't authenticated", () => {
    const pending = connect();
    pending.connection.deliver(
      encode({ type: "sync-update", update: EMPTY_UPDATE }),
      "sync-update",
    );
    expect(pending.peer.sent).toEqual([]);
    pending.connection.dispose();
  });

  it("keep one document per room ID", () => {
    opened();
    const other = connect(OTHER_DOC);
    other.receive(auth(tokenFor(keys, OTHER_DOC)));
    expect(rooms.count).toBe(2);
    expect(rooms.get(DOC)).toBe(rooms.get(DOC));
  });
});

describe("awareness (#34)", () => {
  const presence = (clientID: number, clock: number, state: unknown = { user: { name: "Ada" } }) =>
    encodeAwarenessUpdate([{ clientID, clock, state: JSON.stringify(state) }]);
  const entriesIn = (peer: FakePeer) =>
    peer.sent
      .filter((m): m is Extract<Message, { type: "awareness" }> => m.type === "awareness")
      .flatMap((m) => {
        const parsed = parseAwarenessUpdate(m.update);
        if (!parsed.ok) throw new Error(parsed.reason);
        return parsed.entries;
      });
  const errors = (peer: FakePeer) =>
    peer.sent.filter((m) => m.type === "error").map((m) => (m as { detail: string }).detail);

  it("relays a valid update to everyone else, never back to the sender", () => {
    const a = opened();
    const b = opened("viewer");
    a.receive({ type: "awareness", update: presence(11, 1) });
    expect(a.peer.sent).toEqual([]);
    expect(entriesIn(b.peer)).toEqual([
      { clientID: 11, clock: 1, state: '{"user":{"name":"Ada"}}' },
    ]);
  });

  it("lets viewers share presence too", () => {
    const viewer = opened("viewer");
    const editor = opened();
    viewer.receive({ type: "awareness", update: presence(21, 1) });
    expect(viewer.peer.closedWith).toBeUndefined();
    expect(entriesIn(editor.peer).map((e) => e.clientID)).toEqual([21]);
  });

  it("sends a newcomer everyone's current presence right after its step 1", () => {
    const a = opened();
    a.receive({ type: "awareness", update: presence(11, 1) });
    a.receive({ type: "awareness", update: presence(11, 2, { user: { name: "Ada L" } }) });
    const b = opened();
    b.receive({ type: "awareness", update: presence(12, 1) });
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(late.peer.types()).toEqual(["auth-ok", "sync-step1", "awareness"]);
    expect(entriesIn(late.peer)).toEqual([
      { clientID: 11, clock: 2, state: '{"user":{"name":"Ada L"}}' },
      { clientID: 12, clock: 1, state: '{"user":{"name":"Ada"}}' },
    ]);
  });

  it("sends a newcomer no awareness message when nobody has presence", () => {
    opened();
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(late.peer.types()).toEqual(["auth-ok", "sync-step1"]);
  });

  it("removes a client's presence when its socket closes, at a higher clock", () => {
    const a = opened();
    const b = opened();
    a.receive({ type: "awareness", update: presence(11, 5) });
    b.peer.sent.length = 0;
    a.connection.dispose();
    expect(entriesIn(b.peer)).toEqual([{ clientID: 11, clock: 6, state: "null" }]);
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(late.peer.types()).toEqual(["auth-ok", "sync-step1"]);
  });

  it("removes only the leaving client's presence; others keep theirs", () => {
    const a = opened();
    const b = opened();
    const c = opened();
    a.receive({ type: "awareness", update: presence(11, 1) });
    b.receive({ type: "awareness", update: presence(12, 1) });
    c.peer.sent.length = 0;
    a.connection.dispose();
    expect(entriesIn(c.peer)).toEqual([{ clientID: 11, clock: 2, state: "null" }]);
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(entriesIn(late.peer).map((e) => e.clientID)).toEqual([12]);
  });

  it("removes presence when the server closes the socket too (a viewer's edit)", () => {
    const viewer = opened("viewer");
    const other = opened();
    viewer.receive({ type: "awareness", update: presence(31, 1) });
    other.peer.sent.length = 0;
    viewer.receive({ type: "sync-update", update: insertUpdate("x") });
    expect(viewer.peer.closedWith?.code).toBe(CloseCode.Forbidden);
    expect(entriesIn(other.peer)).toEqual([{ clientID: 31, clock: 2, state: "null" }]);
  });

  it("a client's own null state clears its presence; it keeps its client ID", () => {
    const a = opened();
    a.receive({ type: "awareness", update: presence(11, 1) });
    a.receive({ type: "awareness", update: presence(11, 2, null) });
    a.receive({ type: "awareness", update: presence(12, 3) });
    expect(errors(a.peer)).toEqual(["client ID differs from the one this connection bound"]);
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(late.peer.types()).toEqual(["auth-ok", "sync-step1"]);
  });

  it("an older clock doesn't replace newer presence for newcomers", () => {
    const a = opened();
    a.receive({ type: "awareness", update: presence(11, 5, { v: "new" }) });
    a.receive({ type: "awareness", update: presence(11, 3, { v: "old" }) });
    const late = connect();
    late.receive(auth(tokenFor(keys, DOC)));
    expect(entriesIn(late.peer)).toEqual([{ clientID: 11, clock: 5, state: '{"v":"new"}' }]);
  });

  describe("drops bad updates with error(awareness-rejected) and keeps the socket open", () => {
    const cases: [string, Uint8Array, string][] = [
      ["malformed bytes", new Uint8Array([1, 1]), "malformed: truncated"],
      ["no entries", encodeAwarenessUpdate([]), "expected 1 entry, got 0"],
      [
        "two entries",
        encodeAwarenessUpdate([
          { clientID: 1, clock: 1, state: "{}" },
          { clientID: 2, clock: 1, state: "{}" },
        ]),
        "expected 1 entry, got 2",
      ],
      [
        "a state that isn't JSON",
        encodeAwarenessUpdate([{ clientID: 1, clock: 1, state: "{" }]),
        "state is not JSON",
      ],
    ];
    it.each(cases)("%s", (_, update, detail) => {
      const a = opened();
      const b = opened();
      a.receive({ type: "awareness", update });
      expect(a.peer.sent).toEqual([{ type: "error", code: ErrorCode.AwarenessRejected, detail }]);
      expect(a.peer.closedWith).toBeUndefined();
      expect(b.peer.sent).toEqual([]);
    });

    it("another connection's client ID (spoofing someone else's cursor)", () => {
      const a = opened();
      const b = opened();
      a.receive({ type: "awareness", update: presence(11, 1) });
      a.peer.sent.length = 0;
      b.peer.sent.length = 0;
      b.receive({ type: "awareness", update: presence(11, 2, { user: { name: "Mallory" } }) });
      expect(errors(b.peer)).toEqual(["client ID belongs to another connection"]);
      expect(a.peer.sent).toEqual([]);
    });

    it("a second client ID from the same connection", () => {
      const a = opened();
      const b = opened();
      a.receive({ type: "awareness", update: presence(11, 1) });
      b.peer.sent.length = 0;
      a.receive({ type: "awareness", update: presence(99, 1) });
      expect(errors(a.peer)).toEqual(["client ID differs from the one this connection bound"]);
      expect(b.peer.sent).toEqual([]);
    });
  });
});

describe("limits (#35)", () => {
  function openedWith(limits: Partial<ConnectionOptions>, role: TokenRole = "editor") {
    const c = connect(DOC, limits);
    c.receive(auth(tokenFor(keys, DOC, role)));
    c.peer.sent.length = 0;
    return c;
  }

  describe("message size", () => {
    // Big enough for the auth frame (a signed token is ~250 bytes).
    const LIMIT = 1024;
    /** A valid awareness frame of exactly `size` bytes. */
    function frameOf(size: number): Uint8Array {
      for (let pad = 0; pad < size; pad++) {
        const update = encodeAwarenessUpdate([
          { clientID: 1, clock: 1, state: JSON.stringify("p".repeat(pad)) },
        ]);
        const frame = encode({ type: "awareness", update });
        if (frame.length === size) return frame;
      }
      throw new Error(`no frame of ${size} bytes`);
    }

    it("closes with 4413 on a frame over the limit, before decoding it", () => {
      const { peer, connection } = openedWith({ maxMessageBytes: LIMIT });
      connection.receive(new Uint8Array(LIMIT + 1).fill(0xff), true);
      expect(peer.closedWith).toEqual({
        code: CloseCode.TooLarge,
        reason: `message of ${LIMIT + 1} bytes exceeds ${LIMIT}`,
      });
    });

    it("accepts a frame exactly at the limit", () => {
      const { peer, connection } = openedWith({ maxMessageBytes: LIMIT });
      connection.receive(frameOf(LIMIT), true);
      expect(peer.closedWith).toBeUndefined();
    });

    it("applies before auth too", () => {
      const { peer, connection } = connect(DOC, { maxMessageBytes: 8 });
      connection.receive(new Uint8Array(9), true);
      expect(peer.closedWith?.code).toBe(CloseCode.TooLarge);
    });
  });

  describe("rate (token bucket)", () => {
    it("allows a burst, then closes with 4429", () => {
      const t = 0;
      const { peer, receive } = openedWith({ ratePerSecond: 10, rateBurst: 5, now: () => t });
      // auth used one token; 4 remain.
      for (let i = 0; i < 4; i++) receive({ type: "ping", nonce: i });
      expect(peer.closedWith).toBeUndefined();
      receive({ type: "ping", nonce: 99 });
      expect(peer.closedWith).toEqual({
        code: CloseCode.RateLimited,
        reason: "rate limit exceeded",
      });
    });

    it("refills at the configured rate", () => {
      let t = 0;
      const { peer, receive } = openedWith({ ratePerSecond: 10, rateBurst: 2, now: () => t });
      receive({ type: "ping", nonce: 1 }); // auth + this ping empty the bucket
      t += 100; // 10/s → one token per 100 ms
      receive({ type: "ping", nonce: 2 });
      expect(peer.closedWith).toBeUndefined();
      t += 50;
      receive({ type: "ping", nonce: 3 });
      expect(peer.closedWith?.code).toBe(CloseCode.RateLimited);
    });

    it("never refills past the burst", () => {
      let t = 0;
      const { peer, receive } = openedWith({ ratePerSecond: 10, rateBurst: 3, now: () => t });
      t += 60_000; // a minute idle would be 600 tokens without the cap
      for (let i = 0; i < 3; i++) receive({ type: "ping", nonce: i });
      expect(peer.closedWith).toBeUndefined();
      receive({ type: "ping", nonce: 3 });
      expect(peer.closedWith?.code).toBe(CloseCode.RateLimited);
    });

    it("counts every message, including malformed ones", () => {
      const { peer, connection } = connect(DOC, { ratePerSecond: 1, rateBurst: 1, now: () => 0 });
      connection.receive(new Uint8Array([0xff]), true);
      expect(peer.closedWith?.code).toBe(CloseCode.MalformedMessage);
      const flood = connect(DOC, { ratePerSecond: 1, rateBurst: 1, now: () => 0 });
      flood.receive(auth(tokenFor(keys, DOC)));
      flood.connection.receive(new Uint8Array([0xff]), true);
      expect(flood.peer.closedWith?.code).toBe(CloseCode.RateLimited);
    });

    it("uses the real clock by default", () => {
      const { peer, receive } = openedWith({ ratePerSecond: 1, rateBurst: 2 });
      receive({ type: "ping", nonce: 1 });
      expect(peer.closedWith).toBeUndefined();
    });
  });

  describe("document size", () => {
    // rooms are created with maxDocBytes 1000 in this file.
    it("closes with 4413 and applies nothing when an update would take the document over", () => {
      const { peer, receive } = openedWith({});
      const before = Y.encodeStateVector(rooms.get(DOC).doc);
      receive({ type: "sync-update", update: insertUpdate("x".repeat(1200)) });
      expect(peer.closedWith).toEqual({
        code: CloseCode.TooLarge,
        reason: "document would exceed 1000 bytes; update not applied",
      });
      expect(Y.encodeStateVector(rooms.get(DOC).doc)).toEqual(before);
    });

    it("rejects a step 2 that would take the document over too (a large offline edit)", () => {
      const { peer, receive } = openedWith({});
      receive({ type: "sync-step2", update: insertUpdate("y".repeat(1200)) });
      expect(peer.closedWith?.code).toBe(CloseCode.TooLarge);
    });

    it("accepts edits up to the limit, measured exactly", () => {
      const { peer, receive } = openedWith({});
      const client = new Y.Doc();
      receive({ type: "sync-update", update: insertUpdate("a".repeat(900), client) });
      expect(peer.closedWith).toBeUndefined();
      expect(rooms.get(DOC).docBytes()).toBeLessThanOrEqual(1000);
      receive({ type: "sync-update", update: insertUpdate("b".repeat(200), client) });
      expect(peer.closedWith?.code).toBe(CloseCode.TooLarge);
      expect(rooms.get(DOC).doc.getText("content").toString()).toBe("a".repeat(900));
    });

    it("still accepts a delete near the limit, measured exactly on a copy", () => {
      const { peer, receive } = openedWith({});
      const client = new Y.Doc();
      const text = client.getText("content");
      // Measured sizes (Yjs 13.6.33): 930 characters encode to 951 bytes. 30 more
      // is a 48-byte update, under the 50-byte re-measure step, so the estimate
      // becomes 951 + 48 = 999. The 14-byte delete takes the estimate to 1,013,
      // over the limit, so the server measures a copy exactly: 110 bytes. Accepted.
      receive({ type: "sync-update", update: insertUpdate("a".repeat(930), client) });
      receive({ type: "sync-update", update: insertUpdate("b".repeat(30), client) });
      const before = Y.encodeStateVector(client);
      text.delete(0, 900);
      const deletion = Y.encodeStateAsUpdate(client, before);
      receive({ type: "sync-update", update: deletion });
      expect(peer.closedWith).toBeUndefined();
      expect(rooms.get(DOC).doc.getText("content").toString()).toBe(text.toString());
      expect(rooms.get(DOC).docBytes()).toBeLessThan(200);
    });

    it("rejects scattered deletes that grow the encoded document past the limit", () => {
      // Deleting every other character splits one run of text into hundreds of
      // pieces: 940 characters encode to 961 bytes, and to 6,768 after 300
      // scattered deletes. The limit is on the encoded state, so this is refused.
      const { peer, receive } = openedWith({});
      const client = new Y.Doc();
      const text = client.getText("content");
      receive({ type: "sync-update", update: insertUpdate("a".repeat(940), client) });
      const before = Y.encodeStateVector(client);
      client.transact(() => {
        for (let i = 0; i < 300; i++) text.delete(i, 1);
      });
      receive({ type: "sync-update", update: Y.encodeStateAsUpdate(client, before) });
      expect(peer.closedWith?.code).toBe(CloseCode.TooLarge);
      expect(rooms.get(DOC).doc.getText("content").toString()).toBe("a".repeat(940));
    });

    it("re-announces doc-meta to every member when the size moves by 5% of the limit", () => {
      const a = openedWith({});
      const b = openedWith({});
      const client = new Y.Doc();
      a.receive({ type: "sync-update", update: insertUpdate("a".repeat(10), client) });
      expect(b.peer.types()).toEqual(["sync-update"]);
      a.receive({ type: "sync-update", update: insertUpdate("b".repeat(60), client) });
      const meta = (p: FakePeer) => p.sent.filter((m) => m.type === "doc-meta");
      expect(meta(a.peer)).toEqual([
        { type: "doc-meta", docBytes: rooms.get(DOC).docBytes(), maxDocBytes: 1000 },
      ]);
      expect(meta(b.peer)).toEqual(meta(a.peer));
    });
  });
});

describe("backpressure (#36)", () => {
  it("closes a connection with 1013 once its queued bytes pass the limit, and sends nothing more", () => {
    const closes: [number, string][] = [];
    const slow = connect(DOC, { maxBufferedBytes: 10_000, onClose: (c, r) => closes.push([c, r]) });
    slow.receive(auth(tokenFor(keys, DOC)));
    const fast = opened();
    slow.peer.sent.length = 0;

    slow.peer.buffered = 10_000; // exactly at the limit: still fine
    fast.receive({ type: "sync-update", update: insertUpdate("one") });
    expect(slow.peer.closedWith).toBeUndefined();

    slow.peer.buffered = 10_001;
    fast.receive({ type: "sync-update", update: insertUpdate("two") });
    const reason = "slow consumer: 10001 bytes buffered, limit 10000";
    expect(slow.peer.closedWith).toEqual({ code: CloseCode.TryAgainLater, reason });
    expect(closes).toEqual([[CloseCode.TryAgainLater, reason]]);

    const sentBefore = slow.peer.sent.length;
    fast.receive({ type: "sync-update", update: insertUpdate("three") });
    expect(slow.peer.sent.length).toBe(sentBefore);
    expect(rooms.get(DOC).size).toBe(1);
    expect(fast.peer.closedWith).toBeUndefined();
  });

  it("checks the connection's own replies too, not only broadcasts", () => {
    const c = opened();
    c.peer.buffered = 20_000;
    c.receive({ type: "ping", nonce: 1 });
    expect(c.peer.closedWith?.code).toBe(CloseCode.TryAgainLater);
  });

  it("removes a slow consumer's presence from the room", () => {
    const slow = opened();
    const other = opened();
    slow.receive({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: 5, clock: 1, state: "{}" }]),
    });
    slow.peer.buffered = 20_000;
    other.peer.sent.length = 0;
    other.receive({ type: "sync-update", update: insertUpdate("x") });
    expect(slow.peer.closedWith?.code).toBe(CloseCode.TryAgainLater);
    expect(other.peer.sent).toContainEqual({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: 5, clock: 2, state: "null" }]),
    });
  });

  it("reports server-initiated closes once, and not client-initiated ones", () => {
    const closes: number[] = [];
    const c = connect(DOC, { onClose: (code) => closes.push(code) });
    c.receive({ type: "ping", nonce: 1 });
    c.receive({ type: "ping", nonce: 2 });
    expect(closes).toEqual([CloseCode.InvalidToken]);
    const d = connect(DOC, { onClose: (code) => closes.push(code) });
    d.connection.dispose();
    expect(closes).toEqual([CloseCode.InvalidToken]);
  });
});

describe("with storage (RFC 0002)", () => {
  let store: HeldStore;
  const registry = (log?: Logger) =>
    new RoomRegistry(100_000, {
      store,
      flushIntervalMs: 500,
      flushMaxBytes: 50_000,
      maxUnsavedBytes: 1e6,
      compactRows: 1_000,
      compactBytes: 1_000_000,
      roomIdleMs: 600_000,
      ...(log && { log }),
    });
  beforeEach(async () => {
    vi.useFakeTimers();
    store = new HeldStore();
    rooms = registry();
    // Loaded up front, so `opened` works at once. Loading has its own tests below.
    await rooms.open(DOC);
  });

  const acks = (c: ReturnType<typeof opened>) => c.peer.sent.filter((m) => m.type === "ack");
  const flush = () => vi.advanceTimersByTimeAsync(500);
  /** Text in a document rebuilt from what was stored. */
  const stored = () => {
    const doc = new Y.Doc();
    for (const u of store.committed) Y.applyUpdate(doc, u);
    return doc.getText("content").toString();
  };

  it("relays an update at once, and acknowledges it only when it's stored", async () => {
    const [a, b] = [opened(), opened()];
    a.receive({ type: "sync-update", update: insertUpdate("hi") });
    expect(b.peer.types()).toEqual(["sync-update"]);
    await flush();
    expect(acks(a)).toEqual([]);
    await store.only.commit();
    expect(acks(a)).toEqual([
      { type: "ack", stateVector: Y.encodeStateVector(rooms.get(DOC).doc) },
    ]);
    expect(acks(b)).toEqual([]);
    expect(stored()).toBe("hi");
  });

  it("holds back an older batch's ack once the client has pinged after a delete", async () => {
    const c = opened();
    const doc = new Y.Doc();
    c.receive({ type: "sync-update", update: insertUpdate("hello", doc) });
    await flush();
    const batch1 = store.only;
    const before = Y.encodeStateVector(doc);
    doc.getText("content").delete(0, 2);
    c.receive({ type: "sync-update", update: Y.encodeStateAsUpdate(doc, before) });
    c.receive({ type: "ping", nonce: 1 });
    expect(c.peer.types()).toContain("pong");
    c.receive({ type: "sync-update", update: EMPTY_UPDATE });
    await batch1.commit();
    expect(acks(c)).toEqual([]);
    await flush();
    await store.only.commit();
    expect(acks(c)).toHaveLength(1);
    expect(stored()).toBe("llo");
  });

  it("acknowledges an empty step 2 only when all the room held is stored", async () => {
    const a = opened();
    const update = insertUpdate("mine");
    a.receive({ type: "sync-update", update });
    a.connection.dispose(1006);
    // Back with nothing to send: the server's step 1 already lists the edit.
    const again = opened();
    again.receive({ type: "sync-step2", update: EMPTY_UPDATE });
    expect(acks(again)).toEqual([]);
    await flush();
    expect(acks(again)).toEqual([]);
    await store.only.commit();
    expect(acks(again)).toHaveLength(1);
    // Everything is stored now, so the next newcomer doesn't wait.
    const late = opened();
    late.receive({ type: "sync-step2", update: EMPTY_UPDATE });
    expect(acks(late)).toHaveLength(1);
  });

  it("acknowledges a viewer's empty step 2 at once, with only what's stored", () => {
    opened().receive({ type: "sync-update", update: insertUpdate("unsaved") });
    const viewer = opened("viewer");
    viewer.receive({ type: "sync-step2", update: EMPTY_UPDATE });
    expect(acks(viewer)).toEqual([{ type: "ack", stateVector: Y.encodeStateVector(new Y.Doc()) }]);
  });

  it("makes a repeated update wait for the original to be stored", async () => {
    const [a, b] = [opened(), opened()];
    const update = insertUpdate("once");
    a.receive({ type: "sync-update", update });
    await flush();
    b.receive({ type: "sync-update", update });
    expect(acks(b)).toEqual([]);
    await store.only.commit();
    expect(acks(b)).toHaveLength(1);
    expect(store.committed).toHaveLength(1);
  });

  it("stores an update that Yjs holds back, so the missing part completes it", async () => {
    const c = opened();
    const doc = new Y.Doc();
    const first = insertUpdate("a", doc);
    const vector = Y.encodeStateVector(doc);
    doc.getText("content").insert(1, "b");
    const second = Y.encodeStateAsUpdate(doc, vector);
    store.auto = true;
    c.receive({ type: "sync-update", update: second });
    await flush();
    expect(store.committed).toHaveLength(1);
    expect(stored()).toBe("");
    c.receive({ type: "sync-update", update: first });
    await flush();
    expect(stored()).toBe("ab");
  });

  it.each([
    ["superseded", CloseCode.ServiceRestart],
    ["deleted", CloseCode.RoomNotFound],
  ] as const)(
    "closes everyone when the document is %s, and forgets the room",
    async (kind, code) => {
      const [a, b] = [opened(), opened()];
      const room = rooms.get(DOC);
      a.receive({ type: "sync-update", update: insertUpdate("hi") });
      await flush();
      await store.only.refuse(kind);
      expect([a.peer.closedWith?.code, b.peer.closedWith?.code]).toEqual([code, code]);
      expect(acks(a)).toEqual([]);
      expect(rooms.count).toBe(0);
      expect(await rooms.open(DOC)).not.toBe(room);
    },
  );

  describe("loading the document", () => {
    let release: () => void;
    let logged: { msg: string; fields: unknown }[];
    beforeEach(() => {
      store.loadGate = new Promise((resolve) => {
        release = resolve;
      });
      logged = [];
      rooms.stop();
      const record = (msg: string, fields?: object) => void logged.push({ msg, fields });
      rooms = registry({ ...silentLogger, info: record, warn: record, error: record });
    });
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const joining = (role: TokenRole = "editor") => {
      const c = connect();
      c.receive(auth(tokenFor(keys, DOC, role)));
      return c;
    };

    it("sends nothing until the document is loaded, and everyone waiting shares one load", async () => {
      store.committed.push(insertUpdate("saved"));
      const before = store.epoch;
      const [a, b] = [joining(), joining("viewer")];
      await settle();
      expect([a.peer.sent, b.peer.sent]).toEqual([[], []]);
      release();
      await settle();
      expect(a.peer.types()).toEqual(["auth-ok", "sync-step1"]);
      expect(b.peer.types()).toEqual(["auth-ok", "sync-step1"]);
      expect(store.epoch).toBe(before + 1);
      const room = rooms.get(DOC);
      expect(room.size).toBe(2);
      expect(room.doc.getText("content").toString()).toBe("saved");
      expect(logged).toEqual([
        {
          msg: "room.loaded",
          fields: expect.objectContaining({ docId: DOC, lastSeq: 1, rows: 1 }),
        },
      ]);
      // Loading isn't an edit: nothing is written back, and an ack covers what was loaded.
      a.receive({ type: "sync-step2", update: EMPTY_UPDATE });
      expect(acks(a)).toEqual([{ type: "ack", stateVector: Y.encodeStateVector(room.doc) }]);
      await flush();
      expect(store.held).toHaveLength(0);
    });

    it("closes with 1013 after the timeout, but keeps the load for the next attempt", async () => {
      const slow = joining();
      const before = store.epoch;
      await vi.advanceTimersByTimeAsync(4999);
      expect(slow.peer.closedWith).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(slow.peer.closedWith).toEqual({
        code: CloseCode.TryAgainLater,
        reason: "document load timed out",
      });
      const retry = joining();
      release();
      await settle();
      expect(retry.connection.isOpen).toBe(true);
      expect(slow.connection.isOpen).toBe(false);
      expect(rooms.get(DOC).size).toBe(1);
      expect(store.epoch).toBe(before);
      retry.connection.dispose(1001);
      rooms.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("closes with 1013 when storage fails, and tries again for the next client", async () => {
      release();
      const error = Object.assign(new Error("secret-text"), { code: "ECONNREFUSED" });
      vi.spyOn(store, "load").mockRejectedValueOnce(error);
      const c = joining();
      await settle();
      expect(c.peer.closedWith).toEqual({
        code: CloseCode.TryAgainLater,
        reason: "document unavailable",
      });
      expect(logged).toEqual([
        { msg: "room.load_failed", fields: { docId: DOC, error: "ECONNREFUSED" } },
      ]);
      const again = joining();
      await settle();
      expect(again.connection.isOpen).toBe(true);
      again.connection.dispose(1001);
      rooms.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("closes with 4404 when there's no such document, and keeps nothing", async () => {
      release();
      store.missing = true;
      const c = joining();
      await settle();
      expect(c.peer.closedWith).toEqual({
        code: CloseCode.RoomNotFound,
        reason: "no such document",
      });
      expect(rooms.count).toBe(0);
      expect(logged).toEqual([{ msg: "room.unknown", fields: { docId: DOC } }]);
      // Nothing is remembered: once it exists, it opens.
      store.missing = false;
      const again = joining();
      await settle();
      expect(again.connection.isOpen).toBe(true);
    });

    it("refuses a damaged document and logs an error, without opening an empty one", async () => {
      release();
      store.committed.push(new Uint8Array([9, 9, 9]));
      const c = joining();
      await settle();
      expect(c.peer.closedWith?.code).toBe(CloseCode.TryAgainLater);
      expect(rooms.count).toBe(0);
      expect(logged).toEqual([
        {
          msg: "room.damaged",
          fields: { docId: DOC, seq: 1, problem: "update 1 is unreadable" },
        },
      ]);
    });

    it("rejects frames sent before auth-ok, as while waiting for auth", async () => {
      const [ping, twice] = [joining(), joining()];
      ping.receive({ type: "ping", nonce: 1 });
      expect(ping.peer.closedWith?.code).toBe(CloseCode.InvalidToken);
      twice.receive(auth(tokenFor(keys, DOC)));
      expect(twice.peer.closedWith?.code).toBe(CloseCode.MalformedMessage);
      release();
      await settle();
      expect(rooms.get(DOC).size).toBe(0);
    });

    it("doesn't join a client that left while the document was loading", async () => {
      const c = joining();
      c.connection.dispose(1001);
      release();
      await settle();
      expect(rooms.get(DOC).size).toBe(0);
      expect(c.peer.sent).toEqual([]);
      rooms.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("the hourly check (#75)", () => {
  const TOO_OLD = { code: CloseCode.InvalidToken, reason: "session too old" };
  const settle = () => vi.advanceTimersByTimeAsync(0);
  beforeEach(() => {
    vi.useFakeTimers();
  });

  /** An open connection. `random` decides how much of the hour is taken off. */
  function open(random: number, more: Partial<ConnectionOptions> = {}) {
    const c = connect(DOC, { random: () => random, ...more });
    c.receive(auth(tokenFor(keys, DOC)));
    return c;
  }

  it("closes a socket with 4401 after an hour, less up to 10%", async () => {
    const [longest, shortest] = [open(0), open(0.999_999)];
    await vi.advanceTimersByTimeAsync(0.9 * HOUR - 1);
    expect(shortest.peer.closedWith).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(shortest.peer.closedWith).toEqual(TOO_OLD);
    expect(rooms.get(DOC).size).toBe(1);
    await vi.advanceTimersByTimeAsync(0.1 * HOUR - 2);
    expect(longest.peer.closedWith).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(longest.peer.closedWith).toEqual(TOO_OLD);
  });

  it("counts from joining, not from the last message", async () => {
    const c = open(0);
    for (let i = 0; i < 59; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      c.receive({ type: "ping", nonce: i });
    }
    expect(c.peer.closedWith).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.peer.closedWith).toEqual(TOO_OLD);
  });

  it("isn't logged as a warning or counted as a rejection", async () => {
    const lines: { level: string; msg: string; reason: unknown }[] = [];
    const record =
      (level: string) =>
      (msg: string, fields: Record<string, unknown> = {}) =>
        lines.push({ level, msg, reason: fields.reason });
    const log = { ...silentLogger, info: record("info"), warn: record("warn") } as Logger;
    const rejected = vi.fn();
    const metrics = { ...noopConnectionMetrics, rejected };
    const c = open(0, { log, metrics });
    await vi.advanceTimersByTimeAsync(HOUR);
    c.connection.dispose(CloseCode.InvalidToken);
    expect(rejected).not.toHaveBeenCalled();
    expect(lines.at(-1)).toEqual({
      level: "info",
      msg: "connection.close",
      reason: "session too old",
    });
  });

  it("leaves no timer behind once the client has gone", () => {
    const c = open(0);
    expect(vi.getTimerCount()).toBe(1);
    c.connection.dispose(1001);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("with storage", () => {
    let store: HeldStore;
    beforeEach(() => {
      store = new HeldStore();
      rooms = new RoomRegistry(1000, {
        store,
        flushIntervalMs: 2 * HOUR,
        flushMaxBytes: 10_000,
        maxUnsavedBytes: 10_000,
        compactRows: 1000,
        compactBytes: 1_000_000,
        roomIdleMs: 10 * HOUR,
      });
    });

    it("saves and acknowledges what the room holds, then closes", async () => {
      const c = open(0);
      await settle();
      c.receive({ type: "sync-update", update: insertUpdate("x") });
      c.peer.sent.length = 0;
      await vi.advanceTimersByTimeAsync(HOUR);
      // Being saved: the socket stays, so the client can still hear that it was.
      expect(store.held).toHaveLength(1);
      expect(c.peer.closedWith).toBeUndefined();
      await store.only.commit();
      await settle();
      expect(c.peer.types()).toEqual(["ack"]);
      expect(c.peer.closedWith).toEqual(TOO_OLD);
    });

    it("stays open through an outage, however long, and closes once it's over", async () => {
      const c = open(0);
      await settle();
      store.down = true;
      c.receive({ type: "sync-update", update: insertUpdate("x") });
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(c.connection.isOpen).toBe(true);
      store.down = false;
      store.auto = true;
      // The longest pause between attempts is 10 s.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.peer.closedWith).toEqual(TOO_OLD);
    });

    it("isn't put off by someone who never stops typing", async () => {
      const c = open(0);
      await settle();
      await vi.advanceTimersByTimeAsync(HOUR - 1);
      c.receive({ type: "sync-update", update: insertUpdate("a") });
      await vi.advanceTimersByTimeAsync(1);
      const first = store.only;
      // Typed while that was being saved. It isn't acknowledged, so the client keeps it.
      c.receive({ type: "sync-update", update: insertUpdate("b") });
      await first.commit();
      await settle();
      expect(c.peer.closedWith).toEqual(TOO_OLD);
      expect(rooms.get(DOC).unsaved).toBe(true);
    });
  });
});

describe("while access is checked", () => {
  const MINUTE = 60_000;

  it("stops being watched when it closes, so the database isn't read for nobody", async () => {
    vi.useFakeTimers();
    const store = new HeldStore();
    const checks = new EndedGrants({
      read: () => store.endedGrants(),
      checkMs: MINUTE,
      log: silentLogger,
    });
    await vi.advanceTimersByTimeAsync(0);
    const { connection, receive } = connect(DOC, { ended: checks });
    receive(auth(tokenFor(keys, DOC)));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(store.checks).toHaveLength(3);
    connection.dispose(1000);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(store.checks).toHaveLength(3);
    checks.stop();
  });

  it("doesn't load the document for someone who left before the first check", async () => {
    const store = new HeldStore();
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const checks = new EndedGrants({
      read: () => answered.then(() => store.endedGrants()),
      checkMs: MINUTE,
      log: silentLogger,
    });
    const persistence = {
      store,
      flushIntervalMs: 10,
      flushMaxBytes: 1000,
      maxUnsavedBytes: 1000,
      compactRows: 1000,
      compactBytes: 1000,
      roomIdleMs: MINUTE,
    };
    const saved = new RoomRegistry(1000, persistence);
    const [gone, stays] = [
      connect(DOC, { ended: checks, rooms: saved }),
      connect(OTHER_DOC, { ended: checks, rooms: saved }),
    ];
    gone.receive(auth(tokenFor(keys, DOC)));
    stays.receive(auth(tokenFor(keys, OTHER_DOC)));
    gone.connection.dispose(1000);
    answer();
    await vi.waitFor(() => expect(stays.connection.isOpen).toBe(true));
    // Loading takes the document over from whichever server has it: once, for the one who stayed.
    expect(store.epoch).toBe(1);
    stays.connection.dispose(1000);
    saved.stop();
    checks.stop();
  });
});
