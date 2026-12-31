import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DocumentStore } from "@lockstep/db/store";
import { CloseCode } from "@lockstep/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { Connection } from "./connection.ts";
import { EndedGrants } from "./ended-grants.ts";
import { type Logger, silentLogger } from "./log.ts";
import { SyncMetrics } from "./metrics.ts";
import { CONTENT_TYPE } from "./metrics-registry.ts";
import { NOTICE_PATH, receiveNotice } from "./notices.ts";
import { RoomRegistry } from "./room.ts";
import type { TokenVerifier } from "./tokens.ts";

export interface SyncServerOptions {
  verifier: TokenVerifier;
  /** 0 picks a free port (tests and verify scenarios always use 0). */
  port: number;
  host?: string;
  authTimeoutMs?: number;
  maxMessageBytes?: number;
  maxDocBytes?: number;
  ratePerSecond?: number;
  rateBurst?: number;
  maxBufferedBytes?: number;
  /** The commit this was built from. The deploy checks that /healthz says so (ADR 0021). */
  release?: string | undefined;
  /** Where documents are saved. Omit it to keep them only in memory. */
  store?: DocumentStore | undefined;
  /** The longest an edit waits before it is written (RFC 0002). */
  flushIntervalMs?: number;
  /** A room writes at once when this many bytes are waiting. */
  flushMaxBytes?: number;
  /** Past this many unsaved bytes, a room keeps its edits only in the document. */
  maxUnsavedBytes?: number;
  /** Replace updates with a snapshot after this many, or this many bytes of them. */
  compactRows?: number;
  compactBytes?: number;
  /** How long a room stays in memory after the last client leaves. */
  roomIdleMs?: number;
  /** How long a client waits for its document to load. */
  loadTimeoutMs?: number;
  /** How long a socket may stay open before its client needs a new token (#75). */
  maxSessionMs?: number;
  /** How often to read what access has ended, in case a notice was lost (#77). Needs `store`. */
  grantCheckMs?: number;
  /** How long a slow consumer gets to take its close frame before the socket is destroyed. */
  slowConsumerGraceMs?: number;
  /**
   * Interval between WebSocket protocol pings (#37). A socket that hasn't
   * answered the previous ping by the next one is destroyed, so a dead
   * connection is reaped within two intervals.
   */
  heartbeatMs?: number;
  /** How long a drain may take before remaining sockets are destroyed (#38). */
  drainBudgetMs?: number;
  /** Called when the server closes a connection, with the code and reason (no contents). */
  onConnectionClosed?: (info: { docId: string; code: number; reason: string }) => void;
  /** Structured logs (#40). Defaults to silent, so tests and embedders stay quiet. */
  logger?: Logger;
  /**
   * Serves Prometheus `/metrics` on its own listener (#41), apart from the
   * public sync port. 0 picks a free port; omit for no listener.
   */
  metricsPort?: number;
  /** Defaults to 127.0.0.1: metrics are for the scraper, not the internet. */
  metricsHost?: string;
}

export interface DrainResult {
  /** Sockets that were open when the drain began. */
  clients: number;
  /** Of those, how many hadn't closed by the budget and were destroyed. */
  terminated: number;
  /** Rooms with edits that couldn't be saved in time. Those were never acknowledged. */
  unsavedRooms: number;
  durationMs: number;
}

export interface SyncServer {
  readonly port: number;
  /** The metrics listener's port, if `metricsPort` was given. */
  readonly metricsPort: number | undefined;
  readonly rooms: RoomRegistry;
  readonly metrics: SyncMetrics;
  /** True once a drain has begun: readiness reports false (#39). */
  isDraining(): boolean;
  /**
   * Graceful shutdown (#38, #64): stop accepting connections, save every room,
   * close each client with 1012 once its room is saved so it reconnects
   * elsewhere, and destroy whatever hasn't closed by the budget. Calling it
   * again returns the same drain.
   */
  drain(budgetMs?: number): Promise<DrainResult>;
  /** Open WebSockets, including ones closing but not yet destroyed. */
  socketCount(): number;
  close(): Promise<void>;
}

/** The part of a drain's budget that saving may use before clients are closed regardless. */
const DRAIN_SAVE_SHARE = 0.75;

/** Defaults from RFC 0001, and RFC 0002 for the storage settings. */
export const DEFAULTS = {
  authTimeoutMs: 5_000,
  maxMessageBytes: 4 * 1024 * 1024,
  maxDocBytes: 4 * 1024 * 1024,
  ratePerSecond: 60,
  rateBurst: 300,
  maxBufferedBytes: 8 * 1024 * 1024,
  slowConsumerGraceMs: 1_000,
  flushIntervalMs: 500,
  flushMaxBytes: 64 * 1024,
  maxUnsavedBytes: 1024 * 1024,
  compactRows: 1_000,
  compactBytes: 1024 * 1024,
  roomIdleMs: 10 * 60_000,
  loadTimeoutMs: 5_000,
  maxSessionMs: 60 * 60_000,
  grantCheckMs: 60_000,
  heartbeatMs: 30_000,
  drainBudgetMs: 4_000,
} as const;

const ROOM_PATH = /^\/rooms\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The room ID from a request path, or undefined if the path isn't a room. */
export function roomIdFromPath(url: string | undefined): string | undefined {
  const path = (url ?? "").split("?", 1)[0] ?? "";
  return ROOM_PATH.exec(path)?.[1];
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export async function startSyncServer(options: SyncServerOptions): Promise<SyncServer> {
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULTS.authTimeoutMs;
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULTS.maxMessageBytes;
  const maxDocBytes = options.maxDocBytes ?? DEFAULTS.maxDocBytes;
  const ratePerSecond = options.ratePerSecond ?? DEFAULTS.ratePerSecond;
  const rateBurst = options.rateBurst ?? DEFAULTS.rateBurst;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULTS.maxBufferedBytes;
  const slowConsumerGraceMs = options.slowConsumerGraceMs ?? DEFAULTS.slowConsumerGraceMs;
  const heartbeatMs = options.heartbeatMs ?? DEFAULTS.heartbeatMs;
  const drainBudgetMs = options.drainBudgetMs ?? DEFAULTS.drainBudgetMs;
  const log = options.logger ?? silentLogger;
  let drainPromise: Promise<DrainResult> | undefined;
  /** Sockets that answered the last ping, and each room socket's connection. */
  const alive = new WeakSet<WebSocket>();
  const connectionOf = new WeakMap<WebSocket, Connection>();
  const metrics = new SyncMetrics({
    connections: () => wss.clients.size,
    rooms: () => rooms.count,
    unsavedRooms: () => rooms.unsavedCount,
    oldestUnsavedMs: () => rooms.oldestUnsavedMs(),
    unsavedBytes: () => rooms.unsavedBytes(),
    draining: () => drainPromise !== undefined,
    grantCheckAgeMs: () => ended.checkAgeMs(),
  });
  const { store } = options;
  const ended = new EndedGrants({
    read: store && ((since) => store.endedGrants(since)),
    checkMs: options.grantCheckMs ?? DEFAULTS.grantCheckMs,
    log,
    onEnded: (source, count) => metrics.ended(source, count),
  });
  const rooms = new RoomRegistry(
    maxDocBytes,
    options.store && {
      store: options.store,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULTS.flushIntervalMs,
      flushMaxBytes: options.flushMaxBytes ?? DEFAULTS.flushMaxBytes,
      maxUnsavedBytes: options.maxUnsavedBytes ?? DEFAULTS.maxUnsavedBytes,
      compactRows: options.compactRows ?? DEFAULTS.compactRows,
      compactBytes: options.compactBytes ?? DEFAULTS.compactBytes,
      roomIdleMs: options.roomIdleMs ?? DEFAULTS.roomIdleMs,
      log,
      metrics,
    },
  );

  // ADR 0012: liveness says the process answers; readiness says it should get
  // new connections, which is false only while draining. Neither checks
  // Postgres or Redis: they're shared, so failing on them would pull every
  // instance out at once. /metrics has its own listener (#41).
  const http = createServer((req, res) => {
    const path = (req.url ?? "").split("?", 1)[0];
    if (path === NOTICE_PATH) {
      void receiveNotice(req, res, { verifier: options.verifier, ended, log });
      return;
    }
    if (path !== "/healthz" && path !== "/readyz") {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    const draining = drainPromise !== undefined;
    const [status, body] =
      path === "/healthz"
        ? [200, { status: "ok", release: options.release }]
        : draining
          ? [503, { ready: false, reason: "draining" }]
          : [200, { ready: true }];
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(body));
  });
  // Twice the message limit, so frames up to that size reach the server's own
  // 4413 check (#35) instead of the library's 1009 (RFC 0001, Limits).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * maxMessageBytes });

  http.on("upgrade", (req, socket, head) => {
    if (drainPromise !== undefined) {
      // Draining: no new WebSockets. HTTP stays up so /readyz can say so (ADR 0012).
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      log.debug("upgrade.refused", { reason: "draining" });
      metrics.rejected("draining");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, roomIdFromPath(req.url)));
  });

  function attach(ws: WebSocket, docId: string | undefined): void {
    // Every line about this socket carries its connection ID (#40).
    const connLog = log.child({ connId: randomUUID(), docId });
    // Errors (such as a frame over maxPayload) also close the socket; the
    // close handler below does the cleanup. ws error codes name the problem,
    // never the frame's bytes.
    ws.on("error", (error: Error & { code?: string }) => {
      connLog.warn("connection.error", { error: error.code ?? error.name });
      if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
        // ws closes with 1009 itself; record it as the server's close.
        metrics.rejected("too-large");
        connectionOf.get(ws)?.closedByServer(CloseCode.MessageTooBig, "message too big");
      }
    });
    if (docId === undefined) {
      // Accepted then closed, so the client sees a reason instead of a bare 1006.
      // The path itself isn't logged: it's whatever the client sent.
      connLog.info("connection.rejected", { code: CloseCode.RoomNotFound });
      metrics.rejected("room-not-found");
      metrics.closed("server", CloseCode.RoomNotFound);
      ws.close(CloseCode.RoomNotFound, "not a room path");
      return;
    }
    alive.add(ws);
    ws.on("pong", () => alive.add(ws));
    connLog.info("connection.open");
    metrics.opened();
    const connection = new Connection({
      docId,
      log: connLog,
      metrics,
      rooms,
      verifier: options.verifier,
      ended,
      authTimeoutMs,
      maxMessageBytes,
      ratePerSecond,
      rateBurst,
      maxBufferedBytes,
      loadTimeoutMs: options.loadTimeoutMs ?? DEFAULTS.loadTimeoutMs,
      maxSessionMs: options.maxSessionMs ?? DEFAULTS.maxSessionMs,
      onClose: (code, reason) => options.onConnectionClosed?.({ docId, code, reason }),
      peer: {
        send: (frame) => ws.send(frame),
        bufferedAmount: () => ws.bufferedAmount,
        close: (code, reason) => {
          ws.close(code, reason);
          if (code === CloseCode.TryAgainLater) {
            // A client that isn't reading won't read the close frame either. Destroying
            // the socket is what frees its queued bytes; ws would otherwise wait 30 s.
            setTimeout(() => ws.terminate(), slowConsumerGraceMs).unref();
          }
        },
      },
    });
    ws.on("message", (data, isBinary) => {
      connection.receive(data as Buffer, isBinary);
    });
    connectionOf.set(ws, connection);
    ws.on("close", (code) => connection.dispose(code));
  }

  // RFC 0001, Heartbeats. Browsers answer protocol pings without any app code.
  // A half-open TCP connection can't complete a close handshake, so a socket
  // that missed a ping is destroyed, not closed.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        connectionOf.get(ws)?.closedByServer(1006, "no pong within heartbeat");
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  const port = await listen(http, options.port, options.host ?? "127.0.0.1").catch(
    (error: unknown) => {
      clearInterval(heartbeat);
      ended.stop();
      metrics.stop();
      throw error;
    },
  );

  // Its own listener, so the public port never serves /metrics.
  const metricsHttp =
    options.metricsPort === undefined
      ? undefined
      : createServer((req, res) => {
          const path = (req.url ?? "").split("?", 1)[0];
          if (path !== "/metrics") {
            res.writeHead(404).end();
            return;
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { allow: "GET, HEAD" }).end();
            return;
          }
          const body = metrics.render();
          res.writeHead(200, { "content-type": CONTENT_TYPE, "cache-control": "no-store" });
          res.end(req.method === "HEAD" ? undefined : body);
        });
  const metricsPort =
    metricsHttp === undefined
      ? undefined
      : await listen(
          metricsHttp,
          options.metricsPort ?? 0,
          options.metricsHost ?? "127.0.0.1",
        ).catch((error: unknown) => {
          clearInterval(heartbeat);
          ended.stop();
          metrics.stop();
          http.close();
          throw error;
        });
  const stopMetrics = () => {
    metrics.stop();
    metricsHttp?.close();
    metricsHttp?.closeAllConnections();
  };

  const runDrain = async (budgetMs: number): Promise<DrainResult> => {
    const started = performance.now();
    clearInterval(heartbeat);
    rooms.stopCompacting();
    const open = new Set(wss.clients);
    const clients = open.size;
    let terminated = 0;

    let budgetSpent: () => void = () => undefined;
    const deadline = new Promise<void>((resolve) => {
      budgetSpent = resolve;
    });
    const budgetTimer = setTimeout(() => {
      terminated = open.size;
      for (const ws of open) ws.terminate();
      budgetSpent();
    }, budgetMs);

    const unclosed = new Set(open);
    const closeClient = (ws: WebSocket) => {
      if (!unclosed.delete(ws)) return;
      connectionOf.get(ws)?.closedByServer(CloseCode.ServiceRestart, "server restarting");
      ws.close(CloseCode.ServiceRestart, "server restarting");
    };
    // If Postgres isn't answering, clients still need time for a clean close.
    const closeBy = setTimeout(() => {
      for (const ws of unclosed) closeClient(ws);
    }, budgetMs * DRAIN_SAVE_SHARE);

    // Resolves only once every socket has really closed, including destroyed ones.
    const allClosed = Promise.all(
      [...open].map(
        (ws) =>
          new Promise<void>((resolve) => {
            ws.once("close", () => {
              open.delete(ws);
              resolve();
            });
          }),
      ),
    );
    // Each room is saved before its clients leave. Closed first, they could reconnect
    // elsewhere, and that server would take the document over before it was saved.
    for (const ws of open) {
      const room = connectionOf.get(ws)?.room;
      if (room === undefined) closeClient(ws);
      else void room.save().then(() => closeClient(ws));
    }
    await allClosed;
    clearTimeout(closeBy);
    // Edits that arrived during the save were never acknowledged, so clients keep
    // them. Saving them too covers someone who doesn't come back.
    await Promise.race([rooms.save(), deadline]);
    clearTimeout(budgetTimer);

    const unsavedRooms = rooms.unsavedCount;
    rooms.stop();
    ended.stop();
    wss.close();
    // The listener stayed open so health checks could see "draining"; close it now.
    http.close();
    http.closeAllConnections();
    stopMetrics();
    const durationMs = Math.round(performance.now() - started);
    return { clients, terminated, unsavedRooms, durationMs };
  };
  const drain = (budgetMs = drainBudgetMs): Promise<DrainResult> => {
    drainPromise ??= runDrain(budgetMs);
    return drainPromise;
  };

  return {
    port,
    metricsPort,
    rooms,
    metrics,
    isDraining: () => drainPromise !== undefined,
    drain,
    socketCount: () => wss.clients.size,
    close: () =>
      new Promise<void>((resolve) => {
        // An immediate stop, for tests. Production shuts down with drain().
        clearInterval(heartbeat);
        for (const client of wss.clients) client.terminate();
        rooms.stop();
        ended.stop();
        wss.close();
        stopMetrics();
        http.close(() => resolve());
      }),
  };
}
