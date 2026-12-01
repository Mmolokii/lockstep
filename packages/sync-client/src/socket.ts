/**
 * The client's view of a WebSocket: three callbacks in, two methods out.
 * Narrow on purpose, so tests can pass a fake (#42) and the client never
 * depends on DOM event types.
 */
export interface SocketHandlers {
  open(): void;
  /** A binary frame arrives as bytes; a text frame as a string (a protocol error). */
  message(data: Uint8Array | string): void;
  close(code: number, reason: string): void;
}

export interface Socket {
  send(frame: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, handlers: SocketHandlers) => Socket;

/** The real thing: the WebSocket global, in browsers and in Node 24. */
export const webSocketFactory: SocketFactory = (url, handlers) => {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => handlers.open();
  ws.onmessage = (event) =>
    handlers.message(
      typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer),
    );
  ws.onclose = (event) => handlers.close(event.code, event.reason);
  return {
    send: (frame) => ws.send(frame),
    close: (code, reason) => ws.close(code, reason),
  };
};
