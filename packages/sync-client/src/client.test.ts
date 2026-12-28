import {
  CloseCode,
  decode,
  encode,
  type Message,
  Role,
  TRACE_ID_PATTERN,
} from "@lockstep/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  DEFAULT_FENCE_INTERVAL_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  errorForClose,
  SyncClient,
  type SyncClientOptions,
  type SyncState,
  type TokenAnswer,
} from "./client.ts";
import { browserNetwork, type Network, type SocketHandlers } from "./socket.ts";

/** A network the test switches on and off. */
class FakeNetwork implements Network {
  isOnline = true;
  readonly listeners = new Set<(online: boolean) => void>();
  online(): boolean {
    return this.isOnline;
  }
  subscribe(onChange: (online: boolean) => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }
  set(online: boolean): void {
    this.isOnline = online;
    for (const l of [...this.listeners]) l(online);
  }
}

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const TOKEN = "header.payload.signature";

/** Plays the server: records what the client sends, delivers what the test says. */
class FakeSocket {
  readonly sent: Message[] = [];
  closed: { code: number | undefined; reason: string | undefined } | undefined;
  readonly url: string;
  private readonly handlers: SocketHandlers;
  constructor(url: string, handlers: SocketHandlers) {
    this.url = url;
    this.handlers = handlers;
  }
  send(frame: Uint8Array): void {
    const result = decode(frame);
    if (!result.ok) throw new Error(`client sent a malformed frame: ${result.error.kind}`);
    this.sent.push(result.message);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  open(): void {
    this.handlers.open();
  }
  deliver(message: Message): void {
    this.handlers.message(encode(message));
  }
  deliverRaw(data: Uint8Array | string): void {
    this.handlers.message(data);
  }
  serverClose(code: number, reason = ""): void {
    this.handlers.close(code, reason);
  }
  /** Messages of one type the client sent, in order. */
  of<T extends Message["type"]>(type: T): Extract<Message, { type: T }>[] {
    return this.sent.filter((m): m is Extract<Message, { type: T }> => m.type === type);
  }
}

interface Harness {
  client: SyncClient;
  doc: Y.Doc;
  /** The server's copy of the document. */
  server: Y.Doc;
  sockets: FakeSocket[];
  states: SyncState[];
  socket(): FakeSocket;
  /** Applies every update the client has sent that the server hasn't applied yet. */
  serverApply(): void;
  ack(): void;
  network: FakeNetwork;
}

function withoutTraceId<T extends { traceId?: unknown }>(options: T): Omit<T, "traceId"> {
  const { traceId: _, ...rest } = options;
  return rest;
}

const flush = () => vi.advanceTimersByTimeAsync(0);

/** `traceId: null` leaves the client's default in place. */
function setup(
  options: Partial<Omit<SyncClientOptions, "traceId">> & { traceId?: (() => string) | null } = {},
): Harness {
  const doc = options.doc ?? new Y.Doc();
  const server = new Y.Doc();
  const sockets: FakeSocket[] = [];
  const applied = new WeakMap<FakeSocket, number>();
  const network = new FakeNetwork();
  const client = new SyncClient({
    network,
    // The top of each backoff window, so delays are exact.
    random: () => 0.999_999,
    url: "ws://sync.test/",
    docId: DOC,
    doc,
    token: () => TOKEN,
    ...(options.traceId === null ? {} : { traceId: options.traceId ?? (() => "trace-1") }),
    socket: (url, handlers) => {
      const socket = new FakeSocket(url, handlers);
      sockets.push(socket);
      return socket;
    },
    ...withoutTraceId(options),
  });
  const states: SyncState[] = [];
  client.subscribe((s) => states.push(s));
  const socket = () => {
    const s = sockets.at(-1);
    if (s === undefined) throw new Error("no socket yet");
    return s;
  };
  const serverApply = () => {
    const s = socket();
    const updates = s.sent.filter((m) => m.type === "sync-step2" || m.type === "sync-update");
    for (const m of updates.slice(applied.get(s) ?? 0)) Y.applyUpdate(server, m.update);
    applied.set(s, updates.length);
  };
  return {
    network,
    client,
    doc,
    server,
    sockets,
    states,
    socket,
    serverApply,
    ack: () => {
      serverApply();
      socket().deliver({ type: "ack", stateVector: Y.encodeStateVector(server) });
    },
  };
}

/** Runs RFC 0001's handshake against the fake server, up to and including the first ack. */
async function handshake(h: Harness, role: Role = Role.Editor): Promise<FakeSocket> {
  h.client.connect();
  await flush();
  const s = h.socket();
  s.open();
  s.deliver({ type: "auth-ok", protocolVersion: 1, role });
  s.deliver({ type: "sync-step1", stateVector: Y.encodeStateVector(h.server) });
  const step1 = s.of("sync-step1").at(-1);
  if (step1 === undefined) throw new Error("client sent no step 1");
  s.deliver({ type: "sync-step2", update: Y.encodeStateAsUpdate(h.server, step1.stateVector) });
  h.ack();
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("handshake", () => {
  it("connects, authenticates in the first message and reaches synced on the first ack", async () => {
    const h = setup();
    expect(h.client.state.status).toBe("offline");
    h.client.connect();
    expect(h.client.state.status).toBe("connecting");
    await flush();

    const s = h.socket();
    expect(s.url).toBe(`ws://sync.test/rooms/${DOC}`);
    expect(s.url).not.toContain(TOKEN);
    expect(s.sent).toEqual([]);

    s.open();
    expect(s.sent).toEqual([
      { type: "auth", protocolVersion: 1, token: TOKEN, traceId: "trace-1" },
    ]);
    expect(h.client.state.status).toBe("connecting");

    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    expect(h.client.state).toMatchObject({ status: "syncing", role: "editor" });
    expect(s.of("sync-step1")).toHaveLength(1);

    h.server.getText("t").insert(0, "from server");
    s.deliver({ type: "sync-step1", stateVector: Y.encodeStateVector(h.server) });
    expect(s.of("sync-step2")).toHaveLength(1);
    s.deliver({ type: "sync-step2", update: Y.encodeStateAsUpdate(h.server) });
    expect(h.doc.getText("t").toString()).toBe("from server");
    expect(h.client.state.status).toBe("syncing");

    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
    expect(h.states.map((x) => x.status)).toEqual(["connecting", "syncing", "synced"]);
  });

  it("encodes the doc ID in the path and defaults the trace ID to a UUID", async () => {
    const h = setup({ docId: "a b/c", traceId: null, url: "wss://sync.test" });
    h.client.connect();
    await flush();
    expect(h.socket().url).toBe("wss://sync.test/rooms/a%20b%2Fc");
    h.socket().open();
    const auth = h.socket().of("auth")[0];
    expect(auth?.traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(auth?.traceId).toMatch(TRACE_ID_PATTERN);
  });

  it("waits for an async token, and stays offline if fetching it fails", async () => {
    let resolve: (t: string) => void = () => undefined;
    const h = setup({ token: () => new Promise<string>((r) => (resolve = r)) });
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(0);
    resolve("late-token");
    await flush();
    h.socket().open();
    expect(h.socket().of("auth")[0]?.token).toBe("late-token");

    const failing = setup({ token: () => Promise.reject(new Error("no session")) });
    failing.client.connect();
    await flush();
    expect(failing.sockets).toHaveLength(0);
    expect(failing.client.state.status).toBe("offline");
  });

  it("opens no socket if disconnected while the token is being fetched", async () => {
    let resolve: (t: string) => void = () => undefined;
    const h = setup({ token: () => new Promise<string>((r) => (resolve = r)) });
    h.client.connect();
    h.client.disconnect();
    resolve("t");
    await flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.client.state.status).toBe("offline");
  });

  it("ignores a second connect while one is open", async () => {
    const h = setup();
    await handshake(h);
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("ignores messages that arrive out of order", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    const s = h.socket();
    s.open();
    // Before auth-ok: no step 1 answer, no ack.
    s.deliver({ type: "sync-step1", stateVector: Y.encodeStateVector(h.server) });
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(s.of("sync-step2")).toHaveLength(0);
    expect(h.client.state.status).toBe("connecting");
    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Viewer });
    expect(s.of("sync-step1")).toHaveLength(1);
    expect(h.client.state.role).toBe("editor");
    // Ignored without effect: an error, awareness, a stray pong.
    s.deliver({ type: "error", code: 1, detail: "awareness-rejected" });
    s.deliver({ type: "awareness", update: new Uint8Array([0]) });
    s.deliver({ type: "pong", nonce: 99 });
    expect(h.client.state.status).toBe("syncing");
  });

  it("reports doc-meta", async () => {
    const h = setup();
    await handshake(h);
    h.socket().deliver({ type: "doc-meta", docBytes: 10, maxDocBytes: 100 });
    expect(h.client.state.docMeta).toEqual({ docBytes: 10, maxDocBytes: 100 });
  });
});

describe("synced only after an ack covers local updates", () => {
  it("counts a local insert as pending until an ack covers it", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "a");
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
    expect(s.of("sync-update")).toHaveLength(1);

    // An ack that doesn't cover the update yet (sent before it arrived).
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });

    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("lets one ack cover several updates, and counts each until then", async () => {
    const h = setup();
    await handshake(h);
    const text = h.doc.getText("t");
    text.insert(0, "a");
    text.insert(1, "b");
    text.insert(2, "c");
    expect(h.client.state.pending).toBe(3);
    h.serverApply();
    // Only the first two have arrived when the server acks.
    const partial = new Y.Doc();
    const updates = h.socket().of("sync-update");
    for (const m of updates.slice(0, 2)) Y.applyUpdate(partial, m.update);
    h.socket().deliver({ type: "ack", stateVector: Y.encodeStateVector(partial) });
    expect(h.client.state.pending).toBe(1);
    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("stays synced when a peer's update arrives after the last ack", async () => {
    const h = setup();
    const s = await handshake(h);
    const peer = new Y.Doc();
    peer.getText("t").insert(0, "peer");
    Y.applyUpdate(h.server, Y.encodeStateAsUpdate(peer));
    s.deliver({ type: "sync-update", update: Y.encodeStateAsUpdate(peer) });
    expect(h.doc.getText("t").toString()).toBe("peer");
    // The local state vector is now ahead of the last ack, but none of it is ours.
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
    expect(s.of("sync-update")).toHaveLength(0);
  });

  it("counts content already in the doc as pending until the first handshake", async () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "from IndexedDB");
    const h = setup({ doc });
    expect(h.client.state).toMatchObject({ status: "offline", pending: 1 });
    await handshake(h);
    expect(h.server.getText("t").toString()).toBe("from IndexedDB");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("queues offline edits, sends them in step 2 and clears them on the first ack", async () => {
    const h = setup();
    const text = h.doc.getText("t");
    text.insert(0, "offline");
    text.delete(0, 3);
    expect(h.client.state).toMatchObject({ status: "offline", pending: 2 });
    const s = await handshake(h);
    expect(s.of("sync-update")).toHaveLength(0);
    expect(h.server.getText("t").toString()).toBe("line");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("sends edits made during the handshake after the first ack, and waits for their ack", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    const s = h.socket();
    s.open();
    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    s.deliver({ type: "sync-step1", stateVector: Y.encodeStateVector(h.server) });
    // Typed after the step 2 left, before the ack.
    h.doc.getText("t").insert(0, "mid");
    expect(s.of("sync-update")).toHaveLength(0);
    // The server acks the step 2 only.
    const step2 = s.of("sync-step2")[0];
    if (step2 === undefined) throw new Error("no step 2");
    Y.applyUpdate(h.server, step2.update);
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(s.of("sync-update")).toHaveLength(1);
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
    const flushed = s.of("sync-update")[0];
    if (flushed === undefined) throw new Error("no update");
    Y.applyUpdate(h.server, flushed.update);
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(h.server.getText("t").toString()).toBe("mid");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("never sends a remote update back to the server", async () => {
    const h = setup();
    const s = await handshake(h);
    const peer = new Y.Doc();
    peer.getText("t").insert(0, "x");
    s.deliver({ type: "sync-update", update: Y.encodeStateAsUpdate(peer) });
    expect(s.of("sync-update")).toHaveLength(0);
  });
});

describe("delete fences (ADR 0017)", () => {
  async function withText(): Promise<{ h: Harness; s: FakeSocket }> {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "hello");
    h.ack();
    expect(h.client.state.status).toBe("synced");
    return { h, s };
  }

  it("keeps a delete pending through acks that can't prove they cover it", async () => {
    const { h, s } = await withText();
    h.doc.getText("t").delete(0, 2);
    expect(Y.encodeStateVector(h.doc)).toEqual(Y.encodeStateVector(h.server));
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });

    // An ack whose state vector matches ours: under RFC 0001's rule alone
    // this would read as synced, with the delete still unacknowledged.
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(h.client.state.pending).toBe(1);

    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS);
    const ping = s.of("ping")[0];
    if (ping === undefined) throw new Error("no fence ping");

    // An ack between the ping and its pong still proves nothing.
    s.deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(h.client.state.pending).toBe(1);

    // A pong with another nonce is not the fence's.
    s.deliver({ type: "pong", nonce: ping.nonce + 1 });
    expect(s.of("sync-update")).toHaveLength(2);

    s.deliver({ type: "pong", nonce: ping.nonce });
    const updates = s.of("sync-update");
    expect(updates).toHaveLength(3);
    expect(updates.at(-1)?.update).toEqual(new Uint8Array([0, 0]));
    expect(h.client.state.pending).toBe(1);

    h.ack();
    expect(h.server.getText("t").toString()).toBe("llo");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("needs a fence for an update that inserts and deletes, even once its inserts are covered", async () => {
    const { h, s } = await withText();
    h.doc.transact(() => {
      const t = h.doc.getText("t");
      t.delete(0, 1);
      t.insert(0, "J");
    });
    h.ack();
    expect(h.client.state.pending).toBe(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS);
    const ping = s.of("ping")[0];
    s.deliver({ type: "pong", nonce: ping?.nonce ?? -1 });
    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
    expect(h.server.getText("t").toString()).toBe("Jello");
  });

  it("covers only the deletes sent before the fence's ping", async () => {
    const { h, s } = await withText();
    const text = h.doc.getText("t");
    text.delete(0, 1);
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS);
    const first = s.of("ping")[0];
    text.delete(0, 1); // sent after the ping
    s.deliver({ type: "pong", nonce: first?.nonce ?? -1 });
    h.ack();
    expect(h.client.state.pending).toBe(1);

    // The next fence covers the second delete.
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS);
    const second = s.of("ping")[1];
    expect(second?.nonce).not.toBe(first?.nonce);
    s.deliver({ type: "pong", nonce: second?.nonce ?? -1 });
    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("starts at most one fence per interval, however many deletes", async () => {
    const { h, s } = await withText();
    const text = h.doc.getText("t");
    // The first fence starts at once and covers the first delete.
    for (let i = 0; i < 4; i++) {
      text.delete(0, 1);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(s.of("ping")).toHaveLength(1);
    s.deliver({ type: "pong", nonce: s.of("ping")[0]?.nonce ?? -1 });
    h.ack();
    expect(h.client.state.pending).toBe(3);

    // The next waits out the interval from the first, then covers the other three.
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS - 50);
    expect(s.of("ping")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(s.of("ping")).toHaveLength(2);
    s.deliver({ type: "pong", nonce: s.of("ping")[1]?.nonce ?? -1 });
    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("sends no fence for inserts", async () => {
    const { h, s } = await withText();
    h.doc.getText("t").insert(0, "more");
    h.ack();
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS * 5);
    expect(s.of("ping")).toHaveLength(0);
    expect(h.client.state.status).toBe("synced");
  });

  it("drops an unfinished fence when the connection closes, and step 2 covers the delete on reconnect", async () => {
    const { h, s } = await withText();
    h.doc.getText("t").delete(0, 1);
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS);
    expect(s.of("ping")).toHaveLength(1);
    s.serverClose(CloseCode.ServiceRestart, "draining");
    expect(h.client.state).toMatchObject({ status: "offline", pending: 1 });

    const s2 = await handshake(h);
    expect(s2).not.toBe(s);
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
    expect(h.server.getText("t").toString()).toBe("ello");
  });

  it("clears a pending fence timer on disconnect", async () => {
    const { h, s } = await withText();
    h.doc.getText("t").delete(0, 1);
    h.client.disconnect();
    await vi.advanceTimersByTimeAsync(DEFAULT_FENCE_INTERVAL_MS * 2);
    expect(s.of("ping")).toHaveLength(0);
  });

  it("honours a custom fence interval", async () => {
    const h = setup({ fenceIntervalMs: 1000 });
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "ab");
    h.doc.getText("t").delete(0, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.of("ping")).toHaveLength(1);
    s.deliver({ type: "pong", nonce: s.of("ping")[0]?.nonce ?? -1 });
    h.ack();
    h.doc.getText("t").delete(0, 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(s.of("ping")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.of("ping")).toHaveLength(2);
  });
});

describe("viewers", () => {
  it("sends an empty step 2, reaches synced with nothing pending, and never sends edits", async () => {
    const h = setup();
    const s = await handshake(h, Role.Viewer);
    expect(s.of("sync-step2")[0]?.update).toEqual(new Uint8Array([0, 0]));
    expect(h.client.state).toMatchObject({ status: "synced", role: "viewer", pending: 0 });

    h.doc.getText("t").insert(0, "can't sync this");
    expect(s.of("sync-update")).toHaveLength(0);
    h.ack();
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
  });

  /** The server holds "abc" with "b" deleted. Returns that, and a copy as IndexedDB would have it. */
  function stored() {
    const theirs = new Y.Doc();
    theirs.getText("t").insert(0, "abc");
    theirs.getText("t").delete(1, 1);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(theirs));
    return { theirs, doc };
  }

  it("is synced after reopening a document it has a copy of", async () => {
    const { theirs, doc } = stored();
    const h = setup({ doc });
    Y.applyUpdate(h.server, Y.encodeStateAsUpdate(theirs));
    await handshake(h, Role.Viewer);
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it.each([
    ["an insert", (t: Y.Text) => t.insert(0, "x")],
    ["a delete", (t: Y.Text) => t.delete(0, 1)],
  ])("still counts %s the server never got, from before it became a viewer", async (_, edit) => {
    const { theirs, doc } = stored();
    edit(doc.getText("t"));
    const h = setup({ doc });
    Y.applyUpdate(h.server, Y.encodeStateAsUpdate(theirs));
    await handshake(h, Role.Viewer);
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
  });

  it("doesn't count edits that reach it through another tab first, once the server sends them", async () => {
    const { theirs, doc } = stored();
    const h = setup({ doc });
    Y.applyUpdate(h.server, Y.encodeStateAsUpdate(theirs));
    const s = await handshake(h, Role.Viewer);
    const updates: Uint8Array[] = [];
    theirs.on("update", (u: Uint8Array) => updates.push(u));
    theirs.getText("t").insert(0, "new");
    theirs.getText("t").delete(3, 2);
    theirs.getText("t").delete(0, 1);
    // The other tab merged them; the server sends them one by one.
    Y.applyUpdate(doc, Y.mergeUpdates(updates), "another tab");
    for (const update of updates) {
      expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
      s.deliver({ type: "sync-update", update });
    }
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("keeps stale offline edits out of a viewer's step 2", async () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "stale");
    const h = setup({ doc });
    await handshake(h, Role.Viewer);
    expect(h.server.getText("t").toString()).toBe("");
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
  });
});

describe("closes", () => {
  const terminal: [number, string][] = [
    [CloseCode.MalformedMessage, "protocol"],
    [CloseCode.Forbidden, "access-removed"],
    [CloseCode.RoomNotFound, "room-not-found"],
    [CloseCode.TooLarge, "too-large"],
    [CloseCode.MessageTooBig, "too-large"],
    [CloseCode.UnsupportedVersion, "unsupported-version"],
  ];
  const retryable = [
    CloseCode.Normal,
    1001,
    1006,
    CloseCode.ServiceRestart,
    CloseCode.TryAgainLater,
    CloseCode.InvalidToken,
    CloseCode.RateLimited,
  ];

  it("maps every close code in the table", () => {
    for (const [code, kind] of terminal) expect(errorForClose(code)).toBe(kind);
    for (const code of retryable) expect(errorForClose(code)).toBeUndefined();
  });

  it.each(terminal)("goes to error on %i (%s)", async (code, kind) => {
    const h = setup();
    const s = await handshake(h);
    s.serverClose(code, "server reason");
    expect(h.client.state).toMatchObject({
      status: "error",
      error: kind,
      lastClose: { code, reason: "server reason" },
    });
  });

  it.each(retryable)("goes offline on %i", async (code) => {
    const h = setup();
    const s = await handshake(h);
    s.serverClose(code);
    expect(h.client.state).toMatchObject({ status: "offline", error: undefined });
    expect(h.client.state.lastClose?.code).toBe(code);
  });

  it("returns sent but unacknowledged updates to pending, and resends them in the next step 2", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "lost in flight");
    expect(s.of("sync-update")).toHaveLength(1);
    // The server never applied it.
    s.serverClose(1006);
    expect(h.client.state).toMatchObject({ status: "offline", pending: 1 });
    h.doc.getText("t").insert(0, "more ");
    expect(h.client.state.pending).toBe(2);

    await handshake(h);
    expect(h.server.getText("t").toString()).toBe("more lost in flight");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("keeps a delete lost in flight pending when the next connection is as a viewer", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "abc");
    h.ack();
    h.doc.getText("t").delete(0, 1);
    expect(s.of("sync-update")).toHaveLength(2);
    // Dropped before the server saw the delete; access is now view-only.
    s.serverClose(1006);
    await handshake(h, Role.Viewer);
    expect(h.server.getText("t").toString()).toBe("abc");
    expect(h.client.state).toMatchObject({ status: "syncing", pending: 1 });
  });

  it("clears the error when connect is called again", async () => {
    const h = setup();
    const s = await handshake(h);
    s.serverClose(CloseCode.Forbidden);
    expect(h.client.state.status).toBe("error");
    h.client.connect();
    expect(h.client.state).toMatchObject({ status: "connecting", error: undefined });
  });

  it("closes with 4400 on a frame it can't decode, a text frame, or a bad update", async () => {
    const cases: ((s: FakeSocket) => void)[] = [
      (s) => s.deliverRaw(new Uint8Array([200, 1])),
      (s) => s.deliverRaw("text"),
      (s) => s.deliver({ type: "sync-update", update: new Uint8Array([1, 2, 3]) }),
      (s) => s.deliver({ type: "ack", stateVector: new Uint8Array([5]) }),
    ];
    for (const breakIt of cases) {
      const h = setup();
      const s = await handshake(h);
      breakIt(s);
      expect(s.closed?.code).toBe(CloseCode.MalformedMessage);
      expect(h.client.state).toMatchObject({ status: "error", error: "protocol" });
    }
  });

  it("closes with 4400 on a server step 1 it can't read", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    const s = h.socket();
    s.open();
    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    s.deliver({ type: "sync-step1", stateVector: new Uint8Array([3, 1]) });
    expect(s.closed?.code).toBe(CloseCode.MalformedMessage);
    expect(h.client.state.status).toBe("error");
  });
});

describe("lifecycle", () => {
  it("disconnect closes with 1000 and ignores the old socket afterwards", async () => {
    const h = setup();
    const s = await handshake(h);
    h.client.disconnect();
    expect(s.closed).toEqual({ code: 1000, reason: "client disconnect" });
    expect(h.client.state.status).toBe("offline");
    s.deliver({ type: "sync-update", update: Y.encodeStateAsUpdate(h.server) });
    s.serverClose(CloseCode.Forbidden);
    expect(h.client.state.status).toBe("offline");
    s.open();
    expect(s.of("auth")).toHaveLength(1);
    h.client.disconnect(); // a no-op now
  });

  it("destroy stops watching the doc and refuses to connect again", async () => {
    const h = setup();
    await handshake(h);
    h.client.destroy();
    h.doc.getText("t").insert(0, "after");
    expect(h.client.state.pending).toBe(0);
    expect(() => h.client.connect()).toThrow(/destroyed/);
  });

  it("notifies only on change, and stops after unsubscribe", async () => {
    const h = setup();
    const seen: SyncState[] = [];
    const off = h.client.subscribe((s) => seen.push(s));
    await handshake(h);
    const count = seen.length;
    h.socket().deliver({ type: "ack", stateVector: Y.encodeStateVector(h.server) });
    expect(seen).toHaveLength(count);
    off();
    h.doc.getText("t").insert(0, "x");
    expect(seen).toHaveLength(count);
  });

  it("ignores a transaction that changes nothing", async () => {
    const h = setup();
    await handshake(h);
    h.doc.transact(() => undefined);
    h.doc.getText("t").insert(0, "");
    expect(h.client.state.pending).toBe(0);
  });
});

describe("reconnection (#43)", () => {
  /** Advances to just before `ms`, checks no new socket, then to `ms` and checks one. */
  async function expectRetryAt(h: Harness, ms: number): Promise<FakeSocket> {
    const before = h.sockets.length;
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(h.sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(before + 1);
    return h.socket();
  }

  it("backs off with doubling windows up to the cap while connections keep dropping", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    const delays = [499, 999, 1999, 3999, 7999, 15999, 29999, 29999];
    for (const [i, delay] of delays.entries()) {
      h.socket().serverClose(1006);
      expect(h.client.state).toMatchObject({
        status: "offline",
        retry: { attempt: i + 1, at: Date.now() + delay },
      });
      await expectRetryAt(h, delay);
      expect(h.client.state).toMatchObject({ status: "connecting", retry: undefined });
    }
  });

  it("resets the backoff only once a handshake completes, not when the socket opens", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    h.socket().serverClose(1006);
    await expectRetryAt(h, 499);
    // Opened and authenticated, but dropped before the first ack: still failing.
    h.socket().open();
    h.socket().deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    h.socket().serverClose(1006);
    await expectRetryAt(h, 999);

    // A full handshake resets it.
    const s = h.socket();
    s.open();
    s.deliver({ type: "auth-ok", protocolVersion: 1, role: Role.Editor });
    s.deliver({ type: "sync-step1", stateVector: Y.encodeStateVector(h.server) });
    h.ack();
    expect(h.client.state.status).toBe("synced");
    s.serverClose(1006);
    await expectRetryAt(h, 499);
  });

  it("reconnects within the jitter window on 1012 without growing the backoff", async () => {
    const h = setup();
    await handshake(h);
    for (let i = 0; i < 3; i++) {
      h.socket().serverClose(CloseCode.ServiceRestart, "draining");
      expect(h.client.state.retry?.attempt).toBe(0);
      await expectRetryAt(h, 999);
    }
    h.socket().serverClose(1006);
    await expectRetryAt(h, 499);
  });

  it("waits out the floor on 4429", async () => {
    const h = setup();
    await handshake(h);
    h.socket().serverClose(CloseCode.RateLimited);
    await expectRetryAt(h, 5499);
  });

  it("fetches a fresh token after 4401", async () => {
    let n = 0;
    const h = setup({ token: () => `token-${++n}` });
    h.client.connect();
    await flush();
    h.socket().open();
    h.socket().serverClose(CloseCode.InvalidToken, "expired");
    const s = await expectRetryAt(h, 499);
    s.open();
    expect(s.of("auth")[0]?.token).toBe("token-2");
  });

  it.each(["access-removed", "signed-out"] as const)(
    "stops when the token is refused (%s), keeping unsent edits, until connect()",
    async (refused) => {
      let answer: TokenAnswer = "ok";
      const token = vi.fn(() => answer);
      const h = setup({ token });
      await handshake(h);
      answer = { refused };
      h.socket().serverClose(CloseCode.InvalidToken, "session too old");
      h.doc.getText("content").insert(0, "typed meanwhile");
      await vi.advanceTimersByTimeAsync(500);
      expect(h.client.state).toMatchObject({
        status: "error",
        error: refused,
        pending: 1,
        retry: undefined,
      });
      // Neither time nor the network coming back starts it again.
      await vi.advanceTimersByTimeAsync(3_600_000);
      h.network.set(false);
      h.network.set(true);
      await flush();
      expect(token).toHaveBeenCalledTimes(2);

      answer = "ok";
      const s = await handshake(h);
      expect(h.sockets).toHaveLength(2);
      expect(s.of("sync-step2")).toHaveLength(1);
      expect(h.client.state).toMatchObject({ status: "synced", error: undefined, pending: 0 });
    },
  );

  it("ignores a refusal that arrives after disconnect()", async () => {
    let resolve: (t: TokenAnswer) => void = () => {};
    const h = setup({ token: () => new Promise<TokenAnswer>((r) => (resolve = r)) });
    h.client.connect();
    h.client.disconnect();
    resolve({ refused: "access-removed" });
    await flush();
    expect(h.client.state).toMatchObject({ status: "offline", error: undefined });
  });

  it("retries a failed token fetch with backoff", async () => {
    let fail = true;
    const h = setup({ token: () => (fail ? Promise.reject(new Error("down")) : "ok") });
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.client.state.retry?.attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(h.client.state.retry?.attempt).toBe(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(999);
    expect(h.sockets).toHaveLength(1);
  });

  it.each([
    CloseCode.Normal,
    CloseCode.MalformedMessage,
    CloseCode.Forbidden,
    CloseCode.RoomNotFound,
    CloseCode.TooLarge,
    CloseCode.MessageTooBig,
    CloseCode.UnsupportedVersion,
  ])("never reconnects after %i", async (code) => {
    const h = setup();
    await handshake(h);
    h.socket().serverClose(code);
    expect(h.client.state.retry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Not even when the network comes back.
    h.network.set(false);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("never reconnects after the client finds a protocol error", async () => {
    const h = setup();
    await handshake(h);
    h.socket().deliverRaw("text");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    h.network.set(false);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("stops retrying on disconnect", async () => {
    const h = setup();
    await handshake(h);
    h.socket().serverClose(1006);
    h.client.disconnect();
    expect(h.client.state).toMatchObject({ status: "offline", retry: undefined });
    await vi.advanceTimersByTimeAsync(60_000);
    h.network.set(false);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("connects at once when connect is called during a backoff wait, and resets it", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    for (let i = 0; i < 4; i++) {
      h.socket().serverClose(1006);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    h.socket().serverClose(1006);
    expect(h.client.state.retry?.attempt).toBe(5);
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(6);
    expect(h.client.state.retry).toBeUndefined();
    h.socket().serverClose(1006);
    await expectRetryAt(h, 499);
  });

  it("closes the socket when the browser goes offline, waits, and reconnects at once when it's back", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "x");
    h.network.set(false);
    expect(s.closed).toEqual({ code: 1000, reason: "network offline" });
    expect(h.client.state).toMatchObject({
      status: "offline",
      networkOnline: false,
      pending: 1,
      retry: undefined,
      lastClose: { code: 1000, reason: "network offline" },
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(1);

    h.network.set(true);
    expect(h.client.state).toMatchObject({ status: "connecting", networkOnline: true });
    await handshake(h);
    expect(h.server.getText("t").toString()).toBe("x");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("cancels a backoff wait when the browser goes offline, and resets it when it's back", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    for (let i = 0; i < 3; i++) {
      h.socket().serverClose(1006);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    h.socket().serverClose(1006);
    h.network.set(false);
    expect(h.client.state.retry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(4);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(5);
    h.socket().serverClose(1006);
    await expectRetryAt(h, 499);
  });

  it("schedules nothing when a drop arrives while there's no network", async () => {
    const h = setup();
    await handshake(h);
    h.network.isOnline = false; // no event yet
    h.socket().serverClose(1006);
    expect(h.client.state.retry).toBeUndefined();
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(2);
  });

  it("waits for the network before the first connection", async () => {
    const h = setup();
    h.network.isOnline = false;
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.client.state).toMatchObject({ status: "offline", networkOnline: false });
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("ignores network events when not connecting, and after destroy", async () => {
    const h = setup();
    h.network.set(false);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.client.state.networkOnline).toBe(true);
    h.client.destroy();
    expect(h.network.listeners.size).toBe(0);
  });

  it("does nothing on an online event while connected", async () => {
    const h = setup();
    await handshake(h);
    h.network.set(true);
    expect(h.sockets).toHaveLength(1);
    expect(h.client.state.status).toBe("synced");
  });
});

describe("browserNetwork", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads as online, with no events, where there's no window (Node)", () => {
    expect(browserNetwork.online()).toBe(true);
    const off = browserNetwork.subscribe(() => undefined);
    off();
  });

  it("follows navigator.onLine and the online/offline events", () => {
    const target = new EventTarget();
    vi.stubGlobal("navigator", { onLine: false });
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    vi.stubGlobal("removeEventListener", target.removeEventListener.bind(target));
    expect(browserNetwork.online()).toBe(false);
    const seen: boolean[] = [];
    const off = browserNetwork.subscribe((online) => seen.push(online));
    target.dispatchEvent(new Event("online"));
    target.dispatchEvent(new Event("offline"));
    off();
    target.dispatchEvent(new Event("online"));
    expect(seen).toEqual([true, false]);
  });
});

describe("heartbeat (#44)", () => {
  const INTERVAL = DEFAULT_HEARTBEAT_INTERVAL_MS;
  const TIMEOUT = DEFAULT_HEARTBEAT_TIMEOUT_MS;

  it("sends no ping before auth-ok, which the server would close with 4401", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    h.socket().open();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(h.socket().of("ping")).toHaveLength(0);
  });

  it("pings every 20 s once authenticated, and stays connected while pongs come back", async () => {
    const h = setup();
    const s = await handshake(h);
    for (let i = 1; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(INTERVAL - 1);
      expect(s.of("ping")).toHaveLength(i - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.of("ping")).toHaveLength(i);
      s.deliver({ type: "pong", nonce: s.of("ping")[i - 1]?.nonce ?? -1 });
    }
    const nonces = s.of("ping").map((p) => p.nonce);
    expect(new Set(nonces).size).toBe(4);
    expect(s.closed).toBeUndefined();
    expect(h.client.state.status).toBe("synced");
  });

  it("calls the connection dead 10 s after an unanswered ping, and reconnects without waiting for a close", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "x");
    await vi.advanceTimersByTimeAsync(INTERVAL);
    const ping = s.of("ping")[0];
    // A pong for something else doesn't count.
    s.deliver({ type: "pong", nonce: (ping?.nonce ?? 0) + 1000 });
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
    expect(s.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.closed).toEqual({ code: 1000, reason: "heartbeat timeout" });
    expect(h.client.state).toMatchObject({
      status: "offline",
      pending: 1,
      lastClose: { code: 1006, reason: "heartbeat timeout" },
      retry: { attempt: 1 },
    });
    // The half-open socket's close event may never come; the client doesn't wait for it.
    await vi.advanceTimersByTimeAsync(499);
    expect(h.sockets).toHaveLength(2);
    // A late close or pong from the dead socket changes nothing.
    s.deliver({ type: "pong", nonce: ping?.nonce ?? -1 });
    s.serverClose(CloseCode.Forbidden);
    expect(h.client.state.status).toBe("connecting");

    await handshake(h);
    expect(h.server.getText("t").toString()).toBe("x");
    expect(h.client.state.status).toBe("synced");
  });

  it("keeps heartbeat and fence pongs apart", async () => {
    const h = setup();
    const s = await handshake(h);
    h.doc.getText("t").insert(0, "abc");
    h.ack();
    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    h.doc.getText("t").delete(0, 1);
    await vi.advanceTimersByTimeAsync(1);
    const [fence, beat] = s.of("ping");
    expect(fence?.nonce).not.toBe(beat?.nonce);

    // The heartbeat's pong doesn't complete the fence...
    s.deliver({ type: "pong", nonce: beat?.nonce ?? -1 });
    h.ack();
    expect(h.client.state.pending).toBe(1);
    // ...and the fence's pong doesn't answer the next heartbeat.
    await vi.advanceTimersByTimeAsync(INTERVAL);
    s.deliver({ type: "pong", nonce: fence?.nonce ?? -1 });
    h.ack();
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(s.closed?.reason).toBe("heartbeat timeout");
  });

  it("stops on disconnect and when the network goes offline", async () => {
    const h = setup();
    const s = await handshake(h);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    s.deliver({ type: "pong", nonce: s.of("ping")[0]?.nonce ?? -1 });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    // A ping in flight when the client disconnects: its deadline must go too.
    expect(s.of("ping")).toHaveLength(2);
    h.client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(s.of("ping")).toHaveLength(2);
    expect(h.client.state.lastClose).toBeUndefined();

    h.client.connect();
    const s2 = await handshake(h);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    h.network.set(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(s2.of("ping")).toHaveLength(1);
    expect(h.client.state).toMatchObject({
      lastClose: { reason: "network offline" },
      retry: undefined,
    });
  });

  it("takes custom timings, and never has two heartbeats in flight", async () => {
    const h = setup({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 250 });
    const s = await handshake(h);
    await vi.advanceTimersByTimeAsync(100);
    expect(s.of("ping")).toHaveLength(1);
    // The beats at 200 and 300 ms are skipped: the first ping's deadline is 350 ms.
    await vi.advanceTimersByTimeAsync(249);
    expect(s.of("ping")).toHaveLength(1);
    expect(s.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.closed?.reason).toBe("heartbeat timeout");
  });
});

describe("demo hooks (#45)", () => {
  it("simulateOffline closes the socket, blocks every reconnect, and reconnects when turned off", async () => {
    const h = setup();
    const s = await handshake(h);
    h.client.simulateOffline(true);
    expect(s.closed).toEqual({ code: 1000, reason: "simulated offline" });
    expect(h.client.state).toMatchObject({
      status: "offline",
      simulatedOffline: true,
      retry: undefined,
      lastClose: { code: 1000, reason: "simulated offline" },
    });

    // Local edits keep applying and count as pending.
    h.doc.getText("t").insert(0, "while offline");
    expect(h.client.state.pending).toBe(1);
    // No retry, online event or connect() gets through.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    h.network.set(false);
    h.network.set(true);
    h.client.connect();
    await flush();
    expect(h.sockets).toHaveLength(1);

    h.client.simulateOffline(false);
    expect(h.client.state).toMatchObject({ status: "connecting", simulatedOffline: false });
    await handshake(h);
    expect(h.server.getText("t").toString()).toBe("while offline");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("cancels a backoff wait, and turning it off resets the backoff", async () => {
    const h = setup();
    h.client.connect();
    await flush();
    for (let i = 0; i < 3; i++) {
      h.socket().serverClose(1006);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    h.socket().serverClose(1006);
    h.client.simulateOffline(true);
    expect(h.client.state.retry).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    h.client.simulateOffline(false);
    await flush();
    expect(h.sockets).toHaveLength(5);
    h.socket().serverClose(1006);
    expect(h.client.state.retry?.attempt).toBe(1);
  });

  it("turning it off connects only if the app wants a connection and the browser has a network", async () => {
    const h = setup();
    h.client.simulateOffline(true);
    h.client.simulateOffline(false);
    await flush();
    expect(h.sockets).toHaveLength(0);

    h.client.simulateOffline(true);
    h.client.connect();
    h.network.isOnline = false;
    h.client.simulateOffline(false);
    await flush();
    expect(h.sockets).toHaveLength(0);
    h.network.set(true);
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("ignores a repeated toggle", async () => {
    const h = setup();
    // Already off: turning it off again mustn't cut a backoff wait short.
    h.client.connect();
    await flush();
    h.socket().serverClose(1006);
    h.client.simulateOffline(false);
    await flush();
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(h.sockets).toHaveLength(2);
    h.client.disconnect();
    await handshake(h);
    h.client.simulateOffline(false);
    expect(h.sockets).toHaveLength(3);
    h.client.simulateOffline(true);
    const count = h.states.length;
    h.client.simulateOffline(true);
    expect(h.states).toHaveLength(count);
  });

  it("accepts latency from 0 to 2,000 ms and refuses anything else", () => {
    const h = setup();
    for (const bad of [-1, 2001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => h.client.setArtificialLatency(bad)).toThrow(RangeError);
    }
    h.client.setArtificialLatency(2000);
    expect(h.client.state.artificialLatencyMs).toBe(2000);
    h.client.setArtificialLatency(0);
    expect(h.client.state.artificialLatencyMs).toBe(0);
  });

  it("delays frames both ways, so synced arrives a round trip later, and keeps them in order", async () => {
    const h = setup();
    const s = await handshake(h);
    h.client.setArtificialLatency(300);
    h.doc.getText("t").insert(0, "a");
    expect(s.of("sync-update")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(s.of("sync-update")).toHaveLength(1);

    h.ack();
    expect(h.client.state.status).toBe("syncing");
    await vi.advanceTimersByTimeAsync(299);
    expect(h.client.state.status).toBe("syncing");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.client.state.status).toBe("synced");

    // Turning latency down doesn't let a later edit overtake an earlier one.
    h.client.setArtificialLatency(2000);
    h.doc.getText("t").insert(1, "b");
    h.client.setArtificialLatency(0);
    h.doc.getText("t").insert(2, "c");
    expect(s.of("sync-update")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    h.ack();
    expect(h.server.getText("t").toString()).toBe("abc");
    expect(h.client.state).toMatchObject({ status: "synced", pending: 0 });
  });

  it("keeps the heartbeat alive at the slider's maximum", async () => {
    const h = setup();
    const s = await handshake(h);
    h.client.setArtificialLatency(2000);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS + 2000);
      const ping = s.of("ping").at(-1);
      s.deliver({ type: "pong", nonce: ping?.nonce ?? -1 });
    }
    await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_TIMEOUT_MS);
    expect(s.closed).toBeUndefined();
    expect(h.client.state.status).toBe("synced");
  });
});
