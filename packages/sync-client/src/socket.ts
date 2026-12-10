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
    // The DOM's send takes ArrayBuffer-backed views only. Every frame comes
    // from the protocol encoder, which never allocates a SharedArrayBuffer.
    send: (frame) => ws.send(frame as Uint8Array<ArrayBuffer>),
    close: (code, reason) => ws.close(code, reason),
  };
};

/** Whether the device has a network, and changes to it: the browser's `online`/`offline` events. */
export interface Network {
  online(): boolean;
  /** Calls `onChange` on every change. Returns the unsubscribe function. */
  subscribe(onChange: (online: boolean) => void): () => void;
}

interface BrowserGlobals {
  navigator?: { onLine?: boolean };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

/**
 * `navigator.onLine` and the window's `online`/`offline` events. Where there
 * are none (Node), the network always reads as online. `false` is reliable
 * (no network at all); `true` only means a network exists, which is why a
 * dead connection is still found by close codes and heartbeats (#44).
 */
export const browserNetwork: Network = {
  online: () => (globalThis as BrowserGlobals).navigator?.onLine ?? true,
  subscribe(onChange) {
    const g = globalThis as BrowserGlobals;
    const add = g.addEventListener;
    const remove = g.removeEventListener;
    if (add === undefined || remove === undefined) return () => undefined;
    const online = () => onChange(true);
    const offline = () => onChange(false);
    add.call(g, "online", online);
    add.call(g, "offline", offline);
    return () => {
      remove.call(g, "online", online);
      remove.call(g, "offline", offline);
    };
  },
};
