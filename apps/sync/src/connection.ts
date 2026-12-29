import {
  CloseCode,
  type DecodeError,
  decode,
  ErrorCode,
  encode,
  type Message,
  PROTOCOL_VERSION,
  parseAwarenessUpdate,
  Role,
  sender,
} from "@lockstep/protocol";
import * as Y from "yjs";
import { CLOSE_FOR, type EndedGrants } from "./ended-grants.ts";
import { type Logger, silentLogger } from "./log.ts";
import {
  type ConnectionMetrics,
  noopConnectionMetrics,
  type ReceivedType,
  type RejectReason,
  rejectReason,
} from "./metrics.ts";
import { TokenBucket } from "./rate-limit.ts";
import { UnknownDocumentError } from "./restore.ts";
import type { Room, RoomRegistry } from "./room.ts";
import type { TokenRole, TokenVerifier } from "./tokens.ts";

/** What a connection needs from its socket. */
export interface Peer {
  send(frame: Uint8Array): void;
  close(code: number, reason: string): void;
  /** Bytes queued for this client and not yet handed to the network. */
  bufferedAmount(): number;
}

export interface ConnectionOptions {
  docId: string;
  peer: Peer;
  rooms: RoomRegistry;
  verifier: TokenVerifier;
  /** Access that has ended, which closes this socket if it's ours (#77). */
  ended: EndedGrants;
  authTimeoutMs: number;
  maxMessageBytes: number;
  /** Slow-consumer threshold: past this many queued bytes, close with 1013 (#36). */
  maxBufferedBytes: number;
  /** How long to wait for the document to load before closing with 1013. */
  loadTimeoutMs: number;
  /** After this long, less up to 10%, the client has to come back with a new token (#75). */
  maxSessionMs: number;
  ratePerSecond: number;
  rateBurst: number;
  /** Milliseconds, for the rate limiter; injectable for tests. */
  now?: () => number;
  /** Jitter for the session length, in [0, 1). */
  random?: () => number;
  /** Called once when the server closes this connection (tests). */
  onClose?: (code: number, reason: string) => void;
  /** Already carries this connection's `connId` and `docId` (#40). */
  log?: Logger;
  /** Counters for /metrics (#41). */
  metrics?: ConnectionMetrics;
}

/** Closes that are routine: a deploy, or a clean goodbye. Anything else the server closes is a warning. */
const ROUTINE_CLOSES: ReadonlySet<number> = new Set([CloseCode.Normal, CloseCode.ServiceRestart]);
const SESSION_TOO_OLD = "session too old";
/** Routine too, although their codes otherwise mean that a client did something wrong. */
const ROUTINE_REASONS: ReadonlySet<string> = new Set([
  SESSION_TOO_OLD,
  ...Object.values(CLOSE_FOR).map(([, reason]) => reason),
]);
/** Sockets opened together, after a deploy say, don't all come back together an hour later. */
const SESSION_JITTER = 0.1;

type State =
  | { kind: "awaiting-auth"; timer: ReturnType<typeof setTimeout> }
  /** Authenticated, and waiting for the document to load. */
  | { kind: "loading"; timer: ReturnType<typeof setTimeout> }
  | {
      kind: "open";
      timer: ReturnType<typeof setTimeout>;
      room: Room;
      role: TokenRole;
      sentDocMeta: boolean;
      /** The awareness client ID bound by this connection's first valid awareness update. */
      awarenessClient?: number;
    }
  | { kind: "closed" };

function decodeFailure(error: DecodeError): [number, string] {
  if (error.kind === "unsupported-version") {
    return [CloseCode.UnsupportedVersion, `unsupported protocol version ${error.version}`];
  }
  return [CloseCode.MalformedMessage, `malformed: ${error.kind} at ${error.offset}`];
}

/** An update is empty when it carries no structs and no deletions. */
function isEmptyUpdate(update: Uint8Array): boolean | "invalid" {
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    return structs.length === 0 && ds.clients.size === 0;
  } catch {
    return "invalid";
  }
}

/**
 * One client socket in one room, following RFC 0001: authenticate first,
 * then the two-step sync, then steady-state updates. Every message is
 * authorised against the role from the verified token, never the client's
 * own claim. Close reasons carry kinds and offsets, never contents.
 */
export class Connection {
  private state: State;
  private readonly options: ConnectionOptions;
  private readonly bucket: TokenBucket;
  private readonly log: Logger;
  private readonly metrics: ConnectionMetrics;
  private readonly now: () => number;
  private readonly openedAt: number;
  /** Set when the server decided to close, so the close line says why. */
  private serverClose: { code: number; reason: string } | undefined;
  private logged = false;
  /** Stops watching for this connection's access to end. */
  private unwatch: (() => void) | undefined;
  /** Traffic counters for the close line: sizes, never contents. */
  private framesIn = 0;
  private bytesIn = 0;
  private framesOut = 0;
  private bytesOut = 0;

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.log = options.log ?? silentLogger;
    this.metrics = options.metrics ?? noopConnectionMetrics;
    this.now = options.now ?? (() => performance.now());
    this.openedAt = this.now();
    this.bucket = new TokenBucket(options.ratePerSecond, options.rateBurst, options.now);
    const timer = setTimeout(() => {
      this.metrics.authFailed("timeout");
      this.close(CloseCode.InvalidToken, "auth timeout");
    }, options.authTimeoutMs);
    this.state = { kind: "awaiting-auth", timer };
  }

  get isOpen(): boolean {
    return this.state.kind === "open";
  }

  /** The room this connection is in, once it has joined. */
  get room(): Room | undefined {
    return this.state.kind === "open" ? this.state.room : undefined;
  }

  /** Called for every frame. `binary` is false for a text frame. */
  receive(data: Uint8Array, binary: boolean): void {
    if (this.state.kind === "closed") return;
    this.framesIn += 1;
    this.bytesIn += data.length;
    this.metrics.received(this.process(data, binary, this.state), data.length);
  }

  /** Handles one frame and returns its type for the metrics. */
  private process(
    data: Uint8Array,
    binary: boolean,
    state: Exclude<State, { kind: "closed" }>,
  ): ReceivedType {
    // Limits come before decoding, so an oversized frame or a flood costs no parsing.
    if (data.length > this.options.maxMessageBytes) {
      this.close(
        CloseCode.TooLarge,
        `message of ${data.length} bytes exceeds ${this.options.maxMessageBytes}`,
      );
      return "unparsed";
    }
    if (!this.bucket.take()) {
      this.close(CloseCode.RateLimited, "rate limit exceeded");
      return "unparsed";
    }
    if (!binary) {
      this.close(CloseCode.MalformedMessage, "text frame");
      return "unparsed";
    }
    const result = decode(data);
    if (!result.ok) {
      this.close(...decodeFailure(result.error));
      return "unparsed";
    }
    const message = result.message;
    if (sender(message.type) === "server") {
      this.close(CloseCode.MalformedMessage, `server-only message: ${message.type}`);
      return message.type;
    }
    if (state.kind === "awaiting-auth") {
      if (message.type !== "auth") {
        this.close(CloseCode.InvalidToken, "message before auth");
        return message.type;
      }
      this.authenticate(message.token, message.traceId);
      return message.type;
    }
    if (state.kind === "loading") {
      const again = message.type === "auth";
      this.close(
        again ? CloseCode.MalformedMessage : CloseCode.InvalidToken,
        again ? "second auth" : "message before auth-ok",
      );
      return message.type;
    }
    this.handle(message, state);
    return message.type;
  }

  /**
   * The server is closing this socket itself, outside the protocol (a drain,
   * a missed heartbeat): record why, so the close line says so.
   */
  closedByServer(code: number, reason: string): void {
    if (this.state.kind === "closed") return;
    this.leave();
    this.state = { kind: "closed" };
    this.serverClose = { code, reason };
    this.options.onClose?.(code, reason);
  }

  /**
   * The socket closed, from either side. `code` is the one the socket
   * reported. A client's own close reason is never logged: it's text the
   * client chose, so it could hold anything.
   */
  dispose(code?: number): void {
    this.leave();
    this.state = { kind: "closed" };
    if (this.logged) return;
    this.logged = true;
    const fields = {
      durationMs: Math.round(this.now() - this.openedAt),
      framesIn: this.framesIn,
      bytesIn: this.bytesIn,
      framesOut: this.framesOut,
      bytesOut: this.bytesOut,
    };
    const server = this.serverClose;
    this.metrics.closed(server === undefined ? "client" : "server", server?.code ?? code);
    if (server === undefined) {
      this.log.info("connection.close", { initiator: "client", code, ...fields });
      return;
    }
    const routine = ROUTINE_CLOSES.has(server.code) || ROUTINE_REASONS.has(server.reason);
    const level = routine ? "info" : "warn";
    this.log[level]("connection.close", {
      initiator: "server",
      code: server.code,
      reason: server.reason,
      ...fields,
    });
  }

  private authenticate(token: string, traceId: string): void {
    const verified = this.options.verifier.verify(token);
    if (!verified.ok) {
      this.log.warn("connection.auth_failed", { reason: verified.reason });
      this.metrics.authFailed(verified.reason);
      this.close(CloseCode.InvalidToken, `token ${verified.reason}`);
      return;
    }
    if (verified.claims.doc !== this.options.docId) {
      this.log.warn("connection.auth_failed", { reason: "wrong-room" });
      this.metrics.authFailed("wrong-room");
      this.close(CloseCode.Forbidden, "token is for another room");
      return;
    }
    const { ended } = this.options;
    const reason = ended.reasonFor(verified.claims.grant);
    if (reason !== undefined) {
      this.log.warn("connection.auth_failed", { reason: "access-ended" });
      this.metrics.authFailed("access-ended");
      this.close(...CLOSE_FOR[reason]);
      return;
    }
    this.metrics.authenticated();
    // IDs only: the user, the token's own ID and the client's trace ID, never the token.
    this.log.info("connection.authenticated", {
      userId: verified.claims.sub,
      tokenId: verified.claims.jti,
      role: verified.claims.role,
      grantId: verified.claims.grant,
      traceId: traceId === "" ? undefined : traceId,
    });
    this.leave();
    // From now on, so access that ends while the document loads counts too.
    this.unwatch = ended.watch(verified.claims.grant, (why) => {
      const [code, text] = CLOSE_FOR[why];
      // At once, without saving first: edits are only applied while there's access.
      // What was applied is saved with the room as usual.
      this.close(code, text, "none");
    });
    const room =
      ended.ready === undefined
        ? this.options.rooms.open(this.options.docId)
        : ended.ready.then(() => this.openIfWanted());
    if (room instanceof Promise) this.waitFor(room, verified.claims.role);
    else this.enter(room, verified.claims.role);
  }

  /** Loading makes this server the document's writer, so not for someone who's gone. */
  private openIfWanted(): Room | Promise<Room> {
    if (this.state.kind === "closed") throw new Error("closed while waiting");
    return this.options.rooms.open(this.options.docId);
  }

  /**
   * Enters the room once it's loaded. If that fails or takes too long, the
   * client retries later, unless there's no such document.
   */
  private waitFor(room: Promise<Room>, role: TokenRole): void {
    const timer = setTimeout(
      () => this.close(CloseCode.TryAgainLater, "document load timed out", "room-unavailable"),
      this.options.loadTimeoutMs,
    );
    this.state = { kind: "loading", timer };
    room.then(
      (loaded) => {
        if (this.state.kind !== "loading") return;
        clearTimeout(timer);
        this.enter(loaded, role);
      },
      (error) => {
        // The registry has logged why.
        if (this.state.kind !== "loading") return;
        if (error instanceof UnknownDocumentError) {
          this.close(CloseCode.RoomNotFound, "no such document");
        } else {
          this.close(CloseCode.TryAgainLater, "document unavailable", "room-unavailable");
        }
      },
    );
  }

  private enter(room: Room, tokenRole: TokenRole): void {
    const { maxSessionMs, random = Math.random } = this.options;
    const timer = setTimeout(
      () => this.endSession(room),
      maxSessionMs * (1 - SESSION_JITTER * random()),
    );
    this.state = { kind: "open", timer, room, role: tokenRole, sentDocMeta: false };
    room.join(this);
    const role = tokenRole === "editor" ? Role.Editor : Role.Viewer;
    this.send({ type: "auth-ok", protocolVersion: PROTOCOL_VERSION, role });
    this.send({ type: "sync-step1", stateVector: room.stateVector() });
    const presence = room.presenceSnapshot();
    if (presence !== undefined) this.send({ type: "awareness", update: presence });
  }

  /**
   * Makes the client reconnect with a new token, so `web` checks again who this
   * is and what they may do (RFC 0003). What the room holds is saved first: in
   * an outage that waits, because nobody could get back in. Someone typing
   * can't put it off, because later edits aren't waited for.
   */
  private endSession(room: Room): void {
    void room.save().then(() => this.close(CloseCode.InvalidToken, SESSION_TOO_OLD, "none"));
  }

  private handle(message: Message, open: Extract<State, { kind: "open" }>): void {
    switch (message.type) {
      case "auth":
        this.close(CloseCode.MalformedMessage, "second auth");
        return;
      case "ping":
        // The pong never waits: the client takes a late one for a dead connection.
        open.room.pinged(this);
        this.send({ type: "pong", nonce: message.nonce });
        return;
      case "sync-step1":
        this.answerStep1(message.stateVector, open);
        return;
      case "sync-step2":
        this.applyFromClient(message.update, open, "step2");
        return;
      case "sync-update":
        this.applyFromClient(message.update, open, "update");
        return;
      case "awareness":
        this.relayAwareness(message.update, open);
        return;
    }
  }

  /**
   * RFC 0001, Awareness: exactly one entry, for the client ID this connection
   * bound first. Anything else is dropped with a non-fatal error; presence is
   * cosmetic, so it never costs the socket.
   */
  private relayAwareness(update: Uint8Array, open: Extract<State, { kind: "open" }>): void {
    const parsed = parseAwarenessUpdate(update);
    if (!parsed.ok) {
      this.rejectAwareness(`malformed: ${parsed.reason}`);
      return;
    }
    const [entry, ...rest] = parsed.entries;
    if (entry === undefined || rest.length > 0) {
      this.rejectAwareness(`expected 1 entry, got ${parsed.entries.length}`);
      return;
    }
    try {
      JSON.parse(entry.state);
    } catch {
      // Peers JSON.parse every state they receive; one bad state would break their presence.
      this.rejectAwareness("state is not JSON");
      return;
    }
    if (open.awarenessClient === undefined) {
      const owner = open.room.awarenessOwner(entry.clientID);
      if (owner !== undefined && owner !== this) {
        this.rejectAwareness("client ID belongs to another connection");
        return;
      }
      open.awarenessClient = entry.clientID;
    } else if (entry.clientID !== open.awarenessClient) {
      this.rejectAwareness("client ID differs from the one this connection bound");
      return;
    }
    open.room.updatePresence(this, entry);
  }

  private rejectAwareness(detail: string): void {
    this.metrics.rejected("awareness-rejected");
    this.send({ type: "error", code: ErrorCode.AwarenessRejected, detail });
  }

  private answerStep1(stateVector: Uint8Array, open: Extract<State, { kind: "open" }>): void {
    let missing: Uint8Array;
    try {
      missing = Y.encodeStateAsUpdate(open.room.doc, stateVector);
    } catch {
      this.close(CloseCode.MalformedMessage, "malformed: state vector");
      return;
    }
    this.send({ type: "sync-step2", update: missing });
    if (!open.sentDocMeta) {
      open.sentDocMeta = true;
      const docBytes = open.room.docBytes();
      this.send({ type: "doc-meta", docBytes, maxDocBytes: open.room.maxDocBytes });
    }
  }

  private applyFromClient(
    update: Uint8Array,
    open: Extract<State, { kind: "open" }>,
    kind: "step2" | "update",
  ): void {
    const empty = isEmptyUpdate(update);
    if (empty === "invalid") {
      this.close(CloseCode.MalformedMessage, "malformed: update");
      return;
    }
    // Viewers may send only an empty step 2: the reply to the server's step 1.
    if (open.role === "viewer" && (kind === "update" || !empty)) {
      this.close(
        CloseCode.Forbidden,
        `viewer sent ${kind === "update" ? "an update" : "a non-empty step 2"}`,
      );
      return;
    }
    if (!empty) {
      let outcome: "applied" | "too-large";
      try {
        outcome = open.room.apply(update, this);
      } catch {
        this.close(CloseCode.MalformedMessage, "malformed: update");
        return;
      }
      if (outcome === "too-large") {
        this.close(
          CloseCode.TooLarge,
          `document would exceed ${open.room.maxDocBytes} bytes; update not applied`,
        );
        return;
      }
    }
    // Sent now, or once it's stored (ADR 0014). An editor's empty step 2 waits too:
    // edits from its last connection may be why it has nothing left to send.
    const repeats = !empty || (kind === "step2" && open.role === "editor");
    open.room.acknowledge(this, repeats ? "everything" : "own");
  }

  private send(message: Message): void {
    if (this.state.kind !== "closed") this.transmit(encode(message), message.type);
  }

  /** Called by the room with another member's update, already encoded. */
  deliver(frame: Uint8Array, type: Message["type"]): void {
    if (this.state.kind === "open") this.transmit(frame, type);
  }

  evict(code: number, reason: string): void {
    this.close(code, reason);
  }

  /**
   * Sends a frame, then checks the client is keeping up. A client that stops
   * reading would otherwise make the server queue every update for it forever;
   * past the threshold it's closed with 1013 and resyncs when it reconnects.
   */
  private transmit(frame: Uint8Array, type: Message["type"]): void {
    this.framesOut += 1;
    this.bytesOut += frame.length;
    this.metrics.sent(type, frame.length);
    this.options.peer.send(frame);
    const buffered = this.options.peer.bufferedAmount();
    if (buffered > this.options.maxBufferedBytes) {
      this.close(
        CloseCode.TryAgainLater,
        `slow consumer: ${buffered} bytes buffered, limit ${this.options.maxBufferedBytes}`,
      );
    }
  }

  private leave(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    if (this.state.kind !== "closed") clearTimeout(this.state.timer);
    if (this.state.kind === "open") this.state.room.leave(this);
  }

  /** `rejected` is what to count it as, or "none" if the client did nothing wrong. */
  private close(
    code: number,
    reason: string,
    rejected: RejectReason | "none" = rejectReason(code) ?? "none",
  ): void {
    if (this.state.kind === "closed") return;
    this.leave();
    this.state = { kind: "closed" };
    this.serverClose = { code, reason };
    if (rejected !== "none") this.metrics.rejected(rejected);
    this.options.peer.close(code, reason);
    this.options.onClose?.(code, reason);
  }
}
