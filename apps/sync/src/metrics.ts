import { monitorEventLoopDelay } from "node:perf_hooks";
import { CloseCode, isCloseCode, type Message } from "@lockstep/protocol";
import { Counter, Gauge, Registry } from "./metrics-registry.ts";
import type { VerifyFailure } from "./tokens.ts";

/** Frames rejected before they were decoded (too large, rate-limited, text, malformed) count as this. */
export type ReceivedType = Message["type"] | "unparsed";

export const MESSAGE_TYPES: readonly Message["type"][] = [
  "sync-step1",
  "sync-step2",
  "sync-update",
  "awareness",
  "auth",
  "auth-ok",
  "ack",
  "error",
  "ping",
  "pong",
  "doc-meta",
];

export const REJECT_REASONS = [
  "malformed",
  "unauthenticated",
  "forbidden",
  "room-not-found",
  "too-large",
  "unsupported-version",
  "rate-limited",
  "slow-consumer",
  "room-unavailable",
  "awareness-rejected",
  "draining",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export type AuthFailure = VerifyFailure | "wrong-room" | "timeout";
const AUTH_FAILURES: readonly AuthFailure[] = [
  "malformed",
  "unsupported-algorithm",
  "unknown-key",
  "bad-signature",
  "invalid-claims",
  "expired",
  "wrong-room",
  "timeout",
];

/** The reject reason for a close the server sends under the protocol, if it is a reject. */
export function rejectReason(code: number): RejectReason | undefined {
  switch (code) {
    case CloseCode.MalformedMessage:
      return "malformed";
    case CloseCode.InvalidToken:
      return "unauthenticated";
    case CloseCode.Forbidden:
      return "forbidden";
    case CloseCode.RoomNotFound:
      return "room-not-found";
    case CloseCode.TooLarge:
    case CloseCode.MessageTooBig:
      return "too-large";
    case CloseCode.UnsupportedVersion:
      return "unsupported-version";
    case CloseCode.RateLimited:
      return "rate-limited";
    case CloseCode.TryAgainLater:
      return "slow-consumer";
    default:
      return undefined;
  }
}

/** Codes a socket can report without either side choosing them (RFC 6455 §7.4.1). */
const STANDARD_CODES = new Set([1000, 1001, 1005, 1006]);

/**
 * The `code` label for a close. A client may close with any code from 1000
 * to 4999, so codes outside Lockstep's own and the standard ones are "other":
 * clients can't create series.
 */
export function closeCodeLabel(code: number | undefined): string {
  if (code === undefined) return "none";
  return isCloseCode(code) || STANDARD_CODES.has(code) ? String(code) : "other";
}

/** What a connection reports. A narrow interface so connection tests can pass a fake. */
export interface ConnectionMetrics {
  received(type: ReceivedType, bytes: number): void;
  sent(type: Message["type"], bytes: number): void;
  authenticated(): void;
  authFailed(reason: AuthFailure): void;
  rejected(reason: RejectReason): void;
  closed(initiator: "server" | "client", code: number | undefined): void;
}

export const noopConnectionMetrics: ConnectionMetrics = {
  received: () => undefined,
  sent: () => undefined,
  authenticated: () => undefined,
  authFailed: () => undefined,
  rejected: () => undefined,
  closed: () => undefined,
};

export interface SyncMetricsSources {
  connections: () => number;
  rooms: () => number;
  unsavedRooms: () => number;
  oldestUnsavedMs: () => number;
  draining: () => boolean;
}

const PREFIX = "lockstep_sync_";

/**
 * The sync server's metrics. Counts and sizes only: no label ever holds a
 * document ID, user ID or anything a client wrote.
 */
export class SyncMetrics implements ConnectionMetrics {
  readonly registry = new Registry();
  private readonly connectionsOpened: Counter;
  private readonly connectionsAuthenticated: Counter;
  private readonly messagesReceived: Counter;
  private readonly bytesReceived: Counter;
  private readonly messagesSent: Counter;
  private readonly bytesSent: Counter;
  private readonly rejects: Counter;
  private readonly authFailures: Counter;
  private readonly closes: Counter;

  constructor(sources: SyncMetricsSources) {
    const r = this.registry;
    r.register(new Gauge(`${PREFIX}connections`, "Open WebSockets.", sources.connections));
    this.connectionsOpened = r.register(
      new Counter(`${PREFIX}connections_opened_total`, "WebSockets accepted on a room path."),
    );
    this.connectionsAuthenticated = r.register(
      new Counter(
        `${PREFIX}connections_authenticated_total`,
        "Connections that authenticated. Divided by connections opened, it's the connection success rate.",
      ),
    );
    r.register(new Gauge(`${PREFIX}rooms`, "Rooms held in memory.", sources.rooms));
    r.register(
      new Gauge(
        `${PREFIX}unsaved_rooms`,
        "Rooms with edits that aren't in Postgres yet.",
        sources.unsavedRooms,
      ),
    );
    r.register(
      new Gauge(
        `${PREFIX}oldest_unsaved_edit_seconds`,
        "How long the oldest unsaved edit has waited. Under a second when Postgres is healthy.",
        () => sources.oldestUnsavedMs() / 1000,
      ),
    );
    r.register(
      new Gauge(`${PREFIX}draining`, "1 while the server is draining (#38).", () =>
        sources.draining() ? 1 : 0,
      ),
    );

    this.messagesReceived = r.register(
      new Counter(`${PREFIX}messages_received_total`, "Frames received, by message type.", [
        "type",
      ]),
    );
    this.bytesReceived = r.register(
      new Counter(`${PREFIX}received_bytes_total`, "Frame bytes received, by message type.", [
        "type",
      ]),
    );
    this.messagesSent = r.register(
      new Counter(`${PREFIX}messages_sent_total`, "Frames sent, by message type.", ["type"]),
    );
    this.bytesSent = r.register(
      new Counter(`${PREFIX}sent_bytes_total`, "Frame bytes sent, by message type.", ["type"]),
    );
    for (const type of [...MESSAGE_TYPES, "unparsed"]) {
      this.messagesReceived.init({ type });
      this.bytesReceived.init({ type });
    }
    for (const type of MESSAGE_TYPES) {
      this.messagesSent.init({ type });
      this.bytesSent.init({ type });
    }

    this.rejects = r.register(
      new Counter(
        `${PREFIX}rejects_total`,
        "Messages or connections the server refused, by reason.",
        ["reason"],
      ),
    );
    for (const reason of REJECT_REASONS) this.rejects.init({ reason });
    this.authFailures = r.register(
      new Counter(`${PREFIX}auth_failures_total`, "Failed authentications, by reason.", ["reason"]),
    );
    for (const reason of AUTH_FAILURES) this.authFailures.init({ reason });
    this.closes = r.register(
      new Counter(`${PREFIX}closes_total`, "Closed connections, by who closed them and code.", [
        "initiator",
        "code",
      ]),
    );

    // Event-loop lag over the last scrape interval: the saturation signal.
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const seconds = (ns: number) => (Number.isFinite(ns) ? ns / 1e9 : 0);
    r.register(
      new Gauge(
        `${PREFIX}event_loop_lag_p50_seconds`,
        "Event-loop delay, median since the last scrape.",
        () => seconds(lag.percentile(50)),
      ),
    );
    r.register(
      new Gauge(
        `${PREFIX}event_loop_lag_p99_seconds`,
        "Event-loop delay, p99 since the last scrape.",
        () => seconds(lag.percentile(99)),
      ),
    );
    r.register(
      new Gauge(
        `${PREFIX}event_loop_lag_max_seconds`,
        "Event-loop delay, maximum since the last scrape.",
        () => seconds(lag.max),
      ),
    );
    r.afterRender(() => lag.reset());
    this.stop = () => lag.disable();

    const started = Date.now() / 1000;
    r.register(
      new Gauge(
        "process_start_time_seconds",
        "Start time of the process, Unix seconds.",
        () => started,
      ),
    );
    r.register(
      new Gauge(
        "process_resident_memory_bytes",
        "Resident memory size.",
        () => process.memoryUsage().rss,
      ),
    );
    r.register(
      new Gauge("nodejs_heap_used_bytes", "V8 heap in use.", () => process.memoryUsage().heapUsed),
    );
  }

  /** Stops the event-loop monitor; call it when the server closes. */
  readonly stop: () => void;

  render(): string {
    return this.registry.render();
  }

  opened(): void {
    this.connectionsOpened.inc();
  }

  received(type: ReceivedType, bytes: number): void {
    this.messagesReceived.inc({ type });
    this.bytesReceived.inc({ type }, bytes);
  }

  sent(type: Message["type"], bytes: number): void {
    this.messagesSent.inc({ type });
    this.bytesSent.inc({ type }, bytes);
  }

  authenticated(): void {
    this.connectionsAuthenticated.inc();
  }

  authFailed(reason: AuthFailure): void {
    this.authFailures.inc({ reason });
  }

  rejected(reason: RejectReason): void {
    this.rejects.inc({ reason });
  }

  closed(initiator: "server" | "client", code: number | undefined): void {
    this.closes.inc({ initiator, code: closeCodeLabel(code) });
  }
}
