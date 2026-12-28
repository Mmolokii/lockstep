import { decode, encode, type Message, PROTOCOL_VERSION } from "@lockstep/protocol";
import * as Y from "yjs";

/**
 * A minimal protocol client for tests and verify scenarios: Node's built-in
 * WebSocket, the real encoders, a real Y.Doc. It follows the client side of
 * RFC 0001's handshake. It is not the production sync-client (#42).
 */
export interface TestClient {
  readonly doc: Y.Doc;
  /** Every decoded message from the server, in order. */
  readonly received: Message[];
  /** Resolves with the close code and reason, whichever side closed. */
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Resolves when the socket opens. */
  readonly opened: Promise<void>;
  /** Resolves when the first ack arrives: the handshake is complete. */
  readonly handshake: Promise<void>;
  /** The state vector from the most recent ack. */
  lastAck(): Map<number, number> | undefined;
  /** RFC 0001's client rule: the last ack covers every entry of the local state vector. */
  isSynced(): boolean;
  /** Resolves once the next message matching `test` arrives (or one already has). */
  waitFor(test: (m: Message) => boolean, timeoutMs?: number): Promise<Message>;
  /** Resolves once `isSynced()` holds. */
  waitUntilSynced(timeoutMs?: number): Promise<void>;
  /** Sends a frame as-is: for malformed-input tests. */
  sendRaw(frame: Uint8Array | string): void;
  send(message: Message): void;
  close(): void;
}

export interface ConnectOptions {
  port: number;
  docId: string;
  token: string;
  doc?: Y.Doc;
  /** Skip the automatic auth and handshake, to test what the server does without them. */
  manual?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5_000;

export function connectClient(options: ConnectOptions): TestClient {
  const doc = options.doc ?? new Y.Doc();
  const ws = new WebSocket(`ws://127.0.0.1:${options.port}/rooms/${options.docId}`);
  ws.binaryType = "arraybuffer";
  const received: Message[] = [];
  const listeners = new Set<() => void>();
  let ack: Map<number, number> | undefined;
  const origin = Symbol("server");

  // The browser's types refuse shared memory, which these frames never use.
  const sendFrame = (frame: Uint8Array | string) =>
    ws.send(frame as Uint8Array<ArrayBuffer> | string);
  const send = (message: Message) => sendFrame(encode(message));
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  let resolveHandshake: () => void = () => undefined;
  const handshake = new Promise<void>((resolve) => {
    resolveHandshake = resolve;
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => {
      resolve({ code: event.code, reason: event.reason });
      notify();
    });
  });

  doc.on("update", (update: Uint8Array, from: unknown) => {
    if (from !== origin && ws.readyState === WebSocket.OPEN && ack !== undefined) {
      send({ type: "sync-update", update });
    }
  });

  const opened = new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));
  ws.addEventListener("open", () => {
    if (options.manual) return;
    send({ type: "auth", protocolVersion: PROTOCOL_VERSION, token: options.token, traceId: "" });
  });

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") throw new Error("server sent a text frame");
    const result = decode(new Uint8Array(event.data as ArrayBuffer));
    if (!result.ok) throw new Error(`server sent a malformed frame: ${result.error.kind}`);
    const message = result.message;
    received.push(message);
    if (!options.manual) {
      switch (message.type) {
        case "auth-ok":
          send({ type: "sync-step1", stateVector: Y.encodeStateVector(doc) });
          break;
        case "sync-step1":
          send({ type: "sync-step2", update: Y.encodeStateAsUpdate(doc, message.stateVector) });
          break;
        case "sync-step2":
        case "sync-update":
          Y.applyUpdate(doc, message.update, origin);
          break;
        case "ack": {
          const first = ack === undefined;
          ack = Y.decodeStateVector(message.stateVector);
          if (first) {
            // Edits made during the handshake went out in step 2 only if they
            // predate the server's step 1; send anything the ack doesn't cover.
            const missing = Y.encodeStateAsUpdate(doc, message.stateVector);
            if (Y.decodeUpdate(missing).structs.length > 0)
              send({ type: "sync-update", update: missing });
            resolveHandshake();
          }
          break;
        }
        default:
          break;
      }
    }
    notify();
  });

  const isSynced = () => {
    if (ack === undefined) return false;
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) {
      if ((ack.get(client) ?? 0) < clock) return false;
    }
    return true;
  };

  const waitUntil = <T>(check: () => T | undefined, what: string, timeoutMs: number) =>
    new Promise<T>((resolve, reject) => {
      const attempt = () => {
        const value = check();
        if (value === undefined) return false;
        cleanup();
        resolve(value);
        return true;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      const listener = () => void attempt();
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(listener);
      };
      listeners.add(listener);
      attempt();
    });

  return {
    doc,
    received,
    closed,
    opened,
    handshake,
    lastAck: () => ack,
    isSynced,
    waitFor: (test, timeoutMs = DEFAULT_TIMEOUT_MS) =>
      waitUntil(() => received.find(test), "a matching message", timeoutMs),
    waitUntilSynced: (timeoutMs = DEFAULT_TIMEOUT_MS) =>
      waitUntil(
        () => (isSynced() ? true : undefined),
        "an ack covering local state",
        timeoutMs,
      ).then(() => undefined),
    sendRaw: sendFrame,
    send,
    close: () => ws.close(),
  };
}
