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
import { Connection, type Peer } from "./connection.ts";
import { RoomRegistry } from "./room.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier, type TokenRole } from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const OTHER_DOC = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));

class FakePeer implements Peer {
  readonly sent: Message[] = [];
  closedWith: { code: number; reason: string } | undefined;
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
beforeEach(() => {
  rooms = new RoomRegistry();
});
afterEach(() => {
  vi.useRealTimers();
});

function connect(docId = DOC) {
  const peer = new FakePeer();
  const connection = new Connection({
    docId,
    peer,
    rooms,
    verifier,
    maxDocBytes: 1000,
    authTimeoutMs: 5000,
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
    pending.connection.deliver(encode({ type: "sync-update", update: EMPTY_UPDATE }));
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
