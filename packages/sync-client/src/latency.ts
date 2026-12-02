import type { SocketFactory } from "./socket.ts";

/** The demo slider's range (#45). */
export const MAX_ARTIFICIAL_LATENCY_MS = 2_000;

/**
 * Runs callbacks after a delay, in the order they were pushed, even if the
 * delay shrinks in between: each one is due no earlier than the one before.
 * A real network doesn't reorder a WebSocket's frames, so neither does this.
 */
export class DelayLine {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private lastDue = Number.NEGATIVE_INFINITY;

  push(delayMs: number, run: () => void): void {
    const now = Date.now();
    const due = Math.max(now + delayMs, this.lastDue);
    if (due <= now && this.timers.size === 0) {
      run();
      return;
    }
    this.lastDue = due;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, due - now);
    this.timers.add(timer);
  }

  /** Drops everything still waiting. */
  clear(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.lastDue = Number.NEGATIVE_INFINITY;
  }
}

/**
 * Wraps a socket factory so every frame waits `latencyMs()` in each
 * direction: outbound before it's sent, inbound before the client sees it.
 * The close event queues behind inbound frames, so a frame the server sent
 * before closing is never lost. When the client closes, frames still
 * waiting are dropped, as they'd be on a connection that's gone.
 *
 * It's client-side only, so server metrics don't see it (docs/feature-map.md).
 */
export function withLatency(factory: SocketFactory, latencyMs: () => number): SocketFactory {
  return (url, handlers) => {
    const outbound = new DelayLine();
    const inbound = new DelayLine();
    const socket = factory(url, {
      open: () => inbound.push(latencyMs(), handlers.open),
      message: (data) => inbound.push(latencyMs(), () => handlers.message(data)),
      close: (code, reason) => {
        outbound.clear();
        inbound.push(latencyMs(), () => handlers.close(code, reason));
      },
    });
    return {
      send: (frame) => outbound.push(latencyMs(), () => socket.send(frame)),
      close: (code, reason) => {
        outbound.clear();
        inbound.clear();
        socket.close(code, reason);
      },
    };
  };
}
