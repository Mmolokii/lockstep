import {
  CloseCode,
  decode,
  encode,
  type Message,
  PROTOCOL_VERSION,
  Role,
} from "@lockstep/protocol";
import * as Y from "yjs";
import { MAX_ARTIFICIAL_LATENCY_MS, withLatency } from "./latency.ts";
import {
  type CloseAction,
  closeAction,
  DEFAULT_RECONNECT,
  type ReconnectOptions,
  retryDelay,
} from "./reconnect.ts";
import {
  browserNetwork,
  type Network,
  type Socket,
  type SocketFactory,
  webSocketFactory,
} from "./socket.ts";
import { uuidV4 } from "./uuid.ts";

/**
 * - `connecting`: opening the socket or authenticating.
 * - `syncing`: authenticated, and either the handshake isn't done or the
 *   server hasn't acknowledged every local update.
 * - `synced`: the server has acknowledged every local update (ADR 0017).
 * - `offline`: no connection. Edits keep applying locally and count as pending.
 *   `retry` says when the next attempt is, if one is scheduled (#43).
 * - `error`: the server closed with a code that says not to reconnect, or
 *   there's no token to be had (#75).
 */
export type Status = "connecting" | "syncing" | "synced" | "offline" | "error";

/** Why the client is in `error`: a close code (docs/protocol.md), or a refused token request. */
export type ErrorKind =
  | "protocol"
  | "access-removed"
  | "signed-out"
  | "room-not-found"
  | "too-large"
  | "unsupported-version";

export interface SyncState {
  readonly status: Status;
  /** Local updates the server hasn't acknowledged yet. */
  readonly pending: number;
  /** From `auth-ok`; undefined until the first one. */
  readonly role: "viewer" | "editor" | undefined;
  /** Set while `status` is `error`. */
  readonly error: ErrorKind | undefined;
  /** The most recent close, from either side. */
  readonly lastClose: { readonly code: number; readonly reason: string } | undefined;
  /** The latest `doc-meta`: document size against its limit. */
  readonly docMeta: { readonly docBytes: number; readonly maxDocBytes: number } | undefined;
  /** The next reconnect: failed attempts so far, and when (`Date.now()` time). */
  readonly retry: { readonly attempt: number; readonly at: number } | undefined;
  /** False while the browser reports no network; the client waits for it to come back. */
  readonly networkOnline: boolean;
  /** True while the demo's "Simulate offline" toggle is on (#45). */
  readonly simulatedOffline: boolean;
  /** Added to each frame in each direction by the demo's latency slider (#45). */
  readonly artificialLatencyMs: number;
}

/**
 * A room token, or why there won't be one: asking again can't help until the
 * person does something. Throw for anything that may pass, such as no network.
 */
export type TokenAnswer = string | { readonly refused: "access-removed" | "signed-out" };

type DeleteSet = ReturnType<typeof Y.createDeleteSet>;

export interface SyncClientOptions {
  /** The sync server's origin, such as `wss://sync.example.com`. The room path is added. */
  url: string;
  docId: string;
  doc: Y.Doc;
  /** Called once per connection attempt. The token goes in the first message, never the URL. */
  token: () => TokenAnswer | Promise<TokenAnswer>;
  socket?: SocketFactory;
  /** Correlates this connection's server logs. Defaults to a random UUID per connection. */
  traceId?: () => string;
  /** Minimum gap between delete fences (ADR 0017). Default 200 ms. */
  fenceIntervalMs?: number;
  /** How often to ping once authenticated (#44). Default 20 s. */
  heartbeatIntervalMs?: number;
  /** How long to wait for the matching pong before calling the connection dead. Default 10 s. */
  heartbeatTimeoutMs?: number;
  /** Backoff tuning (#43). */
  reconnect?: Partial<ReconnectOptions>;
  /** Jitter source, in [0, 1). Default `Math.random`. */
  random?: () => number;
  /** Default: the browser's `navigator.onLine` and `online`/`offline` events. */
  network?: Network;
}

export const DEFAULT_FENCE_INTERVAL_MS = 200;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

/** Zero structs and an empty delete set: what a viewer sends as its step 2, and the fence's ack trigger. */
const EMPTY_UPDATE = new Uint8Array([0, 0]);

/** Close codes that mean "don't reconnect" (docs/protocol.md), and what to tell the user. */
export function errorForClose(code: number): ErrorKind | undefined {
  switch (code) {
    case CloseCode.MalformedMessage:
      return "protocol";
    case CloseCode.Forbidden:
      return "access-removed";
    case CloseCode.RoomNotFound:
      return "room-not-found";
    case CloseCode.TooLarge:
    case CloseCode.MessageTooBig:
      return "too-large";
    case CloseCode.UnsupportedVersion:
      return "unsupported-version";
    default:
      return undefined;
  }
}

/**
 * One local update (a Y.Doc transaction that didn't come from the server)
 * that the server hasn't acknowledged.
 *
 * - `unsent`: not on the wire yet (offline, handshaking, or a viewer's).
 * - `step2`: inside the step 2 this connection sent. The first `ack` covers it.
 * - `live`: sent as a `sync-update` frame, number `seq` on this connection.
 */
interface Pending {
  /** The state vector the update reaches: client ID → clock after it. */
  readonly to: Map<number, number>;
  /** Whether it deletes anything. Deletes don't move the state vector, so they need a fence. */
  readonly deletes: boolean;
  /** Everything it deletes, for checking against what the server sends a viewer. */
  readonly ds: DeleteSet;
  phase: "unsent" | "step2" | "live";
  seq: number;
}

/**
 * A delete fence (ADR 0017). The server handles a socket's frames in order,
 * and an `ack` covers everything the socket sent before the server sent it.
 * So once the `pong` for a ping sent after frame N has arrived, any `ack`
 * that arrives after it covers frame N, deletes included. The empty update
 * sent on the `pong` makes sure such an `ack` comes.
 */
interface Fence {
  readonly nonce: number;
  /** Frames up to this sequence number are covered once the fence completes. */
  readonly coversSeq: number;
  stage: "ping" | "pong";
}

interface Connection {
  socket: Socket | undefined;
  stage: "token" | "opening" | "authenticating" | "handshaking" | "open";
  role: "viewer" | "editor" | undefined;
  /** Frames sent that the server acknowledges: step 2 and updates. */
  sent: number;
  /** What the server has shown it holds. Kept only for a viewer with something pending. */
  readonly known: { readonly to: Map<number, number>; ds: DeleteSet };
  /** The latest ack's state vector, as sent. */
  ackBytes: Uint8Array;
  fence: Fence | undefined;
  /** Live frames up to here are fenced: their deletes are covered by an `ack`. */
  fencedSeq: number;
  fenceTimer: ReturnType<typeof setTimeout> | undefined;
  lastFenceAt: number;
  heartbeat: ReturnType<typeof setInterval> | undefined;
  /** The heartbeat ping waiting for its pong, and the deadline for it. */
  awaiting: { nonce: number; deadline: ReturnType<typeof setTimeout> } | undefined;
}

function covers(ack: Map<number, number>, to: Map<number, number>): boolean {
  for (const [client, clock] of to) {
    if ((ack.get(client) ?? 0) < clock) return false;
  }
  return true;
}

const includes = (all: DeleteSet, some: DeleteSet) =>
  Y.equalDeleteSets(Y.mergeDeleteSets([all, some]), all);

/**
 * Keeps one Y.Doc in sync with one room on the sync server, and reports a
 * status that's never more optimistic than the server's acknowledgements.
 *
 * After `connect()` it stays connected until `disconnect()`: it reconnects by
 * the close-code table with capped full-jitter backoff, and follows the
 * browser's online/offline events (#43). Once authenticated it pings every
 * 20 s, and a pong missing for 10 s counts as a dead connection (#44).
 * `simulateOffline` and `setArtificialLatency` are the demo controls (#45).
 */
export class SyncClient {
  private readonly options: SyncClientOptions;
  private readonly socketFactory: SocketFactory;
  private readonly fenceIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly pendingUpdates: Pending[] = [];
  private readonly listeners = new Set<(state: SyncState) => void>();
  private conn: Connection | undefined;
  private nonce = 0;
  private errorKind: ErrorKind | undefined;
  private role: "viewer" | "editor" | undefined;
  private lastClose: SyncState["lastClose"];
  private docMeta: SyncState["docMeta"];
  private snapshot: SyncState;
  private destroyed = false;
  private readonly reconnectOptions: ReconnectOptions;
  private readonly random: () => number;
  private readonly network: Network;
  private readonly unsubscribeNetwork: () => void;
  /** True from `connect()` until `disconnect()` or a close that says stop. */
  private wanted = false;
  /** Failed attempts since the last completed handshake. */
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retry: SyncState["retry"];
  private simulatedOffline = false;
  private latencyMs = 0;

  constructor(options: SyncClientOptions) {
    this.options = options;
    this.socketFactory = withLatency(options.socket ?? webSocketFactory, () => this.latencyMs);
    this.fenceIntervalMs = options.fenceIntervalMs ?? DEFAULT_FENCE_INTERVAL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    // Content already in the doc (from IndexedDB, say) is pending until the
    // first handshake's ack: the server may never have seen it.
    const initial = Y.decodeStateVector(Y.encodeStateVector(options.doc));
    if (initial.size > 0) {
      const ds = Y.createDeleteSetFromStructStore(options.doc.store);
      this.pendingUpdates.push({ to: initial, deletes: false, ds, phase: "unsent", seq: 0 });
    }
    options.doc.on("update", this.onLocalUpdate);
    this.reconnectOptions = { ...DEFAULT_RECONNECT, ...options.reconnect };
    this.random = options.random ?? Math.random;
    this.network = options.network ?? browserNetwork;
    this.unsubscribeNetwork = this.network.subscribe(this.onNetwork);
    this.snapshot = this.compute();
  }

  get state(): SyncState {
    return this.snapshot;
  }

  /** Calls `listener` on every change of state. Returns the unsubscribe function. */
  subscribe(listener: (state: SyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Connects, and keeps reconnecting until `disconnect()` or a close that
   * says stop. Clears an earlier error. A scheduled retry happens now; with
   * no network, the client waits for the `online` event.
   */
  connect(): void {
    if (this.destroyed) throw new Error("SyncClient is destroyed");
    this.wanted = true;
    this.errorKind = undefined;
    if (this.conn !== undefined) return;
    this.attempt = 0;
    this.cancelRetry();
    if (!this.canConnect()) {
      this.emit();
      return;
    }
    this.start();
  }

  /**
   * The demo's "Simulate offline" toggle (#45). On: closes the socket and
   * blocks every reconnect (retries, the online event, `connect()`), while
   * local edits keep applying and counting as pending. Off: reconnects at
   * once if the app wants a connection.
   */
  simulateOffline(on: boolean): void {
    if (on === this.simulatedOffline) return;
    this.simulatedOffline = on;
    if (on) {
      this.cancelRetry();
      const conn = this.conn;
      if (conn !== undefined) {
        conn.socket?.close(CloseCode.Normal, "simulated offline");
        this.lastClose = { code: CloseCode.Normal, reason: "simulated offline" };
        this.detach(conn);
      }
    } else if (this.wanted && this.conn === undefined && this.canConnect()) {
      this.attempt = 0;
      this.start();
      return;
    }
    this.emit();
  }

  /**
   * The demo's latency slider (#45): delays every frame by `ms` in each
   * direction, 0 to 2,000. Frames stay in order when it changes. It's
   * client-side, so it never shows in server metrics: don't benchmark with it.
   */
  setArtificialLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_ARTIFICIAL_LATENCY_MS) {
      throw new RangeError(`artificial latency must be 0 to ${MAX_ARTIFICIAL_LATENCY_MS} ms`);
    }
    this.latencyMs = ms;
    this.emit();
  }

  /** Neither the browser nor the demo toggle says we're offline. */
  private canConnect(): boolean {
    return this.network.online() && !this.simulatedOffline;
  }

  private start(): void {
    const conn: Connection = {
      socket: undefined,
      stage: "token",
      role: undefined,
      sent: 0,
      known: { to: new Map(), ds: Y.createDeleteSet() },
      ackBytes: new Uint8Array([0]),
      fence: undefined,
      fencedSeq: 0,
      fenceTimer: undefined,
      lastFenceAt: Number.NEGATIVE_INFINITY,
      heartbeat: undefined,
      awaiting: undefined,
    };
    this.conn = conn;
    this.errorKind = undefined;
    this.emit();
    void this.open(conn);
  }

  /** Closes the connection with 1000 and stops reconnecting. Local edits keep counting as pending. */
  disconnect(): void {
    this.wanted = false;
    this.cancelRetry();
    const conn = this.conn;
    if (conn !== undefined) {
      conn.socket?.close(CloseCode.Normal, "client disconnect");
      this.detach(conn);
    }
    this.emit();
  }

  /** Disconnects, stops watching the doc and drops every listener. */
  destroy(): void {
    this.disconnect();
    this.options.doc.off("update", this.onLocalUpdate);
    this.unsubscribeNetwork();
    this.listeners.clear();
    this.destroyed = true;
  }

  private async open(conn: Connection): Promise<void> {
    let token: TokenAnswer;
    try {
      token = await this.options.token();
    } catch {
      if (this.conn !== conn) return;
      this.detach(conn);
      this.scheduleRetry("backoff");
      this.emit();
      return;
    }
    if (this.conn !== conn) return;
    if (typeof token !== "string") {
      this.errorKind = token.refused;
      this.wanted = false;
      this.detach(conn);
      this.emit();
      return;
    }
    const auth = token;
    conn.stage = "opening";
    const url = `${this.options.url.replace(/\/+$/, "")}/rooms/${encodeURIComponent(this.options.docId)}`;
    conn.socket = this.socketFactory(url, {
      open: () => {
        if (this.conn !== conn) return;
        conn.stage = "authenticating";
        const traceId = this.options.traceId?.() ?? uuidV4();
        this.send(conn, { type: "auth", protocolVersion: PROTOCOL_VERSION, token: auth, traceId });
        this.emit();
      },
      message: (data) => {
        if (this.conn === conn) this.receive(conn, data);
      },
      close: (code, reason) => {
        if (this.conn !== conn) return;
        this.lastClose = { code, reason };
        this.errorKind = errorForClose(code);
        this.detach(conn);
        const action = closeAction(code);
        if (action === "stop") this.wanted = false;
        else this.scheduleRetry(action);
        this.emit();
      },
    });
  }

  private receive(conn: Connection, data: Uint8Array | string): void {
    const result = typeof data === "string" ? undefined : decode(data);
    if (result === undefined || !result.ok) {
      this.fail(conn, "malformed server frame");
      return;
    }
    const message = result.message;
    switch (message.type) {
      case "auth-ok":
        if (conn.stage !== "authenticating") break;
        conn.stage = "handshaking";
        conn.role = message.role === Role.Editor ? "editor" : "viewer";
        this.role = conn.role;
        // Pings are allowed only after auth-ok: before it, the server closes 4401.
        conn.heartbeat = setInterval(() => this.beat(conn), this.heartbeatIntervalMs);
        this.send(conn, {
          type: "sync-step1",
          stateVector: Y.encodeStateVector(this.options.doc),
        });
        break;
      case "sync-step1":
        this.answerStep1(conn, message.stateVector);
        break;
      case "sync-step2":
      case "sync-update":
        try {
          Y.applyUpdate(this.options.doc, message.update, this);
        } catch {
          this.fail(conn, "malformed server update");
          return;
        }
        this.settleViewer(conn, () => ({
          to: Y.parseUpdateMeta(message.update).to,
          ds: Y.decodeUpdate(message.update).ds,
        }));
        break;
      case "ack":
        this.onAck(conn, message.stateVector);
        break;
      case "pong":
        this.onPong(conn, message.nonce);
        break;
      case "doc-meta":
        this.docMeta = { docBytes: message.docBytes, maxDocBytes: message.maxDocBytes };
        break;
      default:
        // `error` (awareness-rejected) and awareness are for later milestones.
        break;
    }
    this.emit();
  }

  private answerStep1(conn: Connection, serverVector: Uint8Array): void {
    if (conn.stage !== "handshaking") return;
    if (conn.role === "viewer") {
      // A viewer's non-empty step 2 is closed with 4403 (RFC 0001), so local
      // edits stay pending: they can't be synced, and the status says so.
      this.send(conn, { type: "sync-step2", update: EMPTY_UPDATE });
      conn.sent++;
      return;
    }
    let update: Uint8Array;
    try {
      update = Y.encodeStateAsUpdate(this.options.doc, serverVector);
    } catch {
      this.fail(conn, "malformed server state vector");
      return;
    }
    // A diff against the server's vector, plus the whole delete set: it carries
    // every unsent update, deletes included.
    for (const p of this.pendingUpdates) if (p.phase === "unsent") p.phase = "step2";
    this.send(conn, { type: "sync-step2", update });
    conn.sent++;
  }

  private onAck(conn: Connection, encoded: Uint8Array): void {
    let ack: Map<number, number>;
    try {
      ack = Y.decodeStateVector(encoded);
    } catch {
      this.fail(conn, "malformed ack");
      return;
    }
    if (conn.stage !== "handshaking" && conn.stage !== "open") return;
    conn.ackBytes = encoded;
    this.settleViewer(conn, () => ({ to: ack, ds: Y.createDeleteSet() }));
    if (conn.stage === "handshaking") {
      // The first ack follows the step 2 (the server sends none before it), so
      // it covers everything the step 2 carried.
      conn.stage = "open";
      this.attempt = 0;
      this.settle((p) => p.phase === "step2" && covers(ack, p.to));
      this.flushUnsent(conn);
    } else if (conn.fence?.stage === "pong") {
      conn.fencedSeq = conn.fence.coversSeq;
      conn.fence = undefined;
    }
    this.settle(
      (p) => p.phase === "live" && covers(ack, p.to) && (!p.deletes || p.seq <= conn.fencedSeq),
    );
    this.scheduleFence(conn);
  }

  private onPong(conn: Connection, nonce: number): void {
    if (conn.awaiting?.nonce === nonce) {
      clearTimeout(conn.awaiting.deadline);
      conn.awaiting = undefined;
    }
    const fence = conn.fence;
    if (fence === undefined || fence.stage !== "ping" || fence.nonce !== nonce) return;
    fence.stage = "pong";
    // The server owes an ack for this, and it will arrive after the pong.
    this.send(conn, { type: "sync-update", update: EMPTY_UPDATE });
    conn.sent++;
  }

  private onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    const to = Y.parseUpdateMeta(update).to;
    const { ds } = Y.decodeUpdate(update);
    const deletes = ds.clients.size > 0;
    if (to.size === 0 && !deletes) return;
    const pending: Pending = { to, deletes, ds, phase: "unsent", seq: 0 };
    this.pendingUpdates.push(pending);
    const conn = this.conn;
    if (conn?.stage === "open" && conn.role === "editor") {
      this.send(conn, { type: "sync-update", update });
      pending.phase = "live";
      pending.seq = ++conn.sent;
      this.scheduleFence(conn);
    }
    this.emit();
  };

  /** After the handshake: sends what was edited while it ran, as one update. */
  private flushUnsent(conn: Connection): void {
    if (conn.role !== "editor") return;
    const unsent = this.pendingUpdates.filter((p) => p.phase === "unsent");
    if (unsent.length === 0) return;
    // Everything the ack doesn't cover, plus the whole delete set.
    const missing = Y.encodeStateAsUpdate(this.options.doc, conn.ackBytes);
    this.send(conn, { type: "sync-update", update: missing });
    const seq = ++conn.sent;
    for (const p of unsent) {
      p.phase = "live";
      p.seq = seq;
    }
  }

  /** Starts a fence if a sent delete is waiting for one, at most once per interval. */
  private scheduleFence(conn: Connection): void {
    if (conn.fence !== undefined || conn.fenceTimer !== undefined) return;
    const waiting = this.pendingUpdates.some(
      (p) => p.phase === "live" && p.deletes && p.seq > conn.fencedSeq,
    );
    if (!waiting) return;
    const delay = Math.max(0, conn.lastFenceAt + this.fenceIntervalMs - Date.now());
    conn.fenceTimer = setTimeout(() => {
      conn.fenceTimer = undefined;
      if (this.conn !== conn) return;
      conn.lastFenceAt = Date.now();
      const nonce = this.nextNonce();
      conn.fence = { nonce, coversSeq: conn.sent, stage: "ping" };
      this.send(conn, { type: "ping", nonce });
    }, delay);
  }

  /**
   * A viewer sends nothing, so an `ack` can't cover its local content. But that
   * is normally the server's own: a stored copy, or an update that reached this
   * browser's other tab first. It's pending only until the server shows it has
   * it too. Edits from before someone became a viewer never settle.
   */
  private settleViewer(
    conn: Connection,
    read: () => { to: Map<number, number>; ds: DeleteSet },
  ): void {
    if (conn.role !== "viewer" || this.pendingUpdates.length === 0) return;
    const { to, ds } = read();
    const { known } = conn;
    for (const [client, clock] of to) {
      known.to.set(client, Math.max(known.to.get(client) ?? 0, clock));
    }
    known.ds = Y.mergeDeleteSets([known.ds, ds]);
    this.settle((p) => covers(known.to, p.to) && includes(known.ds, p.ds));
  }

  private settle(done: (p: Pending) => boolean): void {
    for (let i = this.pendingUpdates.length - 1; i >= 0; i--) {
      if (done(this.pendingUpdates[i] as Pending)) this.pendingUpdates.splice(i, 1);
    }
  }

  private send(conn: Connection, message: Message): void {
    conn.socket?.send(encode(message));
  }

  /** The server broke the protocol: close with 4400 and stop. */
  private fail(conn: Connection, reason: string): void {
    conn.socket?.close(CloseCode.MalformedMessage, reason);
    this.lastClose = { code: CloseCode.MalformedMessage, reason };
    this.errorKind = "protocol";
    this.wanted = false;
    this.detach(conn);
    this.emit();
  }

  /** One heartbeat: a ping, and a deadline for its pong. */
  private beat(conn: Connection): void {
    if (conn.awaiting !== undefined) return; // a timeout longer than the interval
    const nonce = this.nextNonce();
    conn.awaiting = {
      nonce,
      deadline: setTimeout(() => this.dead(conn), this.heartbeatTimeoutMs),
    };
    this.send(conn, { type: "ping", nonce });
  }

  /**
   * No pong in time: the connection is dead, most likely half-open (the
   * network went away without either side seeing a close). A close
   * handshake can't complete on a half-open connection, so the client
   * doesn't wait for one: it forgets the socket and reconnects now.
   */
  private dead(conn: Connection): void {
    if (this.conn !== conn) return;
    conn.socket?.close(CloseCode.Normal, "heartbeat timeout");
    this.lastClose = { code: 1006, reason: "heartbeat timeout" };
    this.detach(conn);
    this.scheduleRetry("backoff");
    this.emit();
  }

  /** Ping nonces for heartbeats and fences come from one counter, so a pong is never mistaken for the other's. */
  private nextNonce(): number {
    this.nonce = (this.nonce + 1) % 0x1_0000_0000;
    return this.nonce;
  }

  /** Forgets the connection. Whatever it had sent but not had acknowledged goes back to unsent. */
  private detach(conn: Connection): void {
    if (conn.fenceTimer !== undefined) clearTimeout(conn.fenceTimer);
    if (conn.heartbeat !== undefined) clearInterval(conn.heartbeat);
    if (conn.awaiting !== undefined) clearTimeout(conn.awaiting.deadline);
    for (const p of this.pendingUpdates) {
      p.phase = "unsent";
      p.seq = 0;
    }
    if (this.conn === conn) this.conn = undefined;
  }

  /** Schedules the next attempt by the close-code table's action, unless there's no network. */
  private scheduleRetry(action: Exclude<CloseAction, "stop">): void {
    if (!this.wanted || this.destroyed || this.retryTimer !== undefined) return;
    if (!this.canConnect()) return; // the online event or the toggle reconnects
    const delay = retryDelay(action, this.attempt, this.random, this.reconnectOptions);
    // A drain isn't a failure: the next instance is expected to take us.
    if (action !== "restart") this.attempt++;
    this.retry = { attempt: this.attempt, at: Date.now() + delay };
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retry = undefined;
      if (this.wanted && this.conn === undefined) this.start();
      else this.emit();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retry = undefined;
  }

  /**
   * `offline`: drop the connection (it may be half-open) and wait.
   * `online`: reconnect at once, with the backoff reset.
   */
  private onNetwork = (online: boolean): void => {
    if (this.destroyed) return;
    if (!online) {
      this.cancelRetry();
      const conn = this.conn;
      if (conn !== undefined) {
        conn.socket?.close(CloseCode.Normal, "network offline");
        this.lastClose = { code: CloseCode.Normal, reason: "network offline" };
        this.detach(conn);
      }
    } else if (this.wanted && this.conn === undefined && !this.simulatedOffline) {
      this.cancelRetry();
      this.attempt = 0;
      this.start();
      return;
    }
    this.emit();
  };

  private compute(): SyncState {
    const conn = this.conn;
    let status: Status;
    if (conn === undefined) status = this.errorKind === undefined ? "offline" : "error";
    else if (conn.stage === "token" || conn.stage === "opening" || conn.stage === "authenticating")
      status = "connecting";
    else if (conn.stage === "open" && this.pendingUpdates.length === 0) status = "synced";
    else status = "syncing";
    return {
      status,
      pending: this.pendingUpdates.length,
      role: this.role,
      error: conn === undefined ? this.errorKind : undefined,
      lastClose: this.lastClose,
      docMeta: this.docMeta,
      retry: this.retry,
      networkOnline: this.network.online(),
      simulatedOffline: this.simulatedOffline,
      artificialLatencyMs: this.latencyMs,
    };
  }

  private emit(): void {
    const next = this.compute();
    const prev = this.snapshot;
    if (
      next.status === prev.status &&
      next.pending === prev.pending &&
      next.role === prev.role &&
      next.error === prev.error &&
      next.lastClose === prev.lastClose &&
      next.docMeta === prev.docMeta &&
      next.retry === prev.retry &&
      next.networkOnline === prev.networkOnline &&
      next.simulatedOffline === prev.simulatedOffline &&
      next.artificialLatencyMs === prev.artificialLatencyMs
    )
      return;
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener(next);
  }
}
