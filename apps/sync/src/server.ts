import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CloseCode } from "@lockstep/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { Connection } from "./connection.ts";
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
  /** How long a slow consumer gets to take its close frame before the socket is destroyed. */
  slowConsumerGraceMs?: number;
  /**
   * Interval between WebSocket protocol pings (#37). A socket that hasn't
   * answered the previous ping by the next one is destroyed, so a dead
   * connection is reaped within two intervals.
   */
  heartbeatMs?: number;
  /** Called when the server closes a connection, with the code and reason (no contents). */
  onConnectionClosed?: (info: { docId: string; code: number; reason: string }) => void;
}

export interface SyncServer {
  readonly port: number;
  readonly rooms: RoomRegistry;
  /** Open WebSockets, including ones closing but not yet destroyed. */
  socketCount(): number;
  close(): Promise<void>;
}

/** RFC 0001 defaults. */
export const DEFAULTS = {
  authTimeoutMs: 5_000,
  maxMessageBytes: 4 * 1024 * 1024,
  maxDocBytes: 4 * 1024 * 1024,
  ratePerSecond: 60,
  rateBurst: 300,
  maxBufferedBytes: 8 * 1024 * 1024,
  slowConsumerGraceMs: 1_000,
  heartbeatMs: 30_000,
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
  /** Sockets that answered the last ping, and each room socket's document. */
  const alive = new WeakSet<WebSocket>();
  const docOf = new WeakMap<WebSocket, string>();
  const rooms = new RoomRegistry(maxDocBytes);

  // Health and metrics endpoints arrive with #39 and #41.
  const http = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  // Twice the message limit, so frames up to that size reach the server's own
  // 4413 check (#35) instead of the library's 1009 (RFC 0001, Limits).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * maxMessageBytes });

  http.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, roomIdFromPath(req.url)));
  });

  function attach(ws: WebSocket, docId: string | undefined): void {
    // Errors (such as a frame over maxPayload) also close the socket; the
    // close handler below does the cleanup. Logging arrives with #40.
    ws.on("error", () => undefined);
    if (docId === undefined) {
      // Accepted then closed, so the client sees a reason instead of a bare 1006.
      ws.close(CloseCode.RoomNotFound, "not a room path");
      return;
    }
    alive.add(ws);
    docOf.set(ws, docId);
    ws.on("pong", () => alive.add(ws));
    const connection = new Connection({
      docId,
      rooms,
      verifier: options.verifier,
      authTimeoutMs,
      maxMessageBytes,
      ratePerSecond,
      rateBurst,
      maxBufferedBytes,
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
    ws.on("close", () => connection.dispose());
  }

  // RFC 0001, Heartbeats. Browsers answer protocol pings without any app code.
  // A half-open TCP connection can't complete a close handshake, so a socket
  // that missed a ping is destroyed, not closed.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        ws.terminate();
        const docId = docOf.get(ws);
        if (docId !== undefined) {
          options.onConnectionClosed?.({ docId, code: 1006, reason: "no pong within heartbeat" });
        }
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
      throw error;
    },
  );

  return {
    port,
    rooms,
    socketCount: () => wss.clients.size,
    close: () =>
      new Promise<void>((resolve) => {
        // Graceful drain with 1012 is #38; this is an immediate stop.
        clearInterval(heartbeat);
        for (const client of wss.clients) client.terminate();
        wss.close();
        http.close(() => resolve());
      }),
  };
}
