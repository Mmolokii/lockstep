import type { SocketFactory } from "./socket.ts";

/** The demo slider's range (#45). */
export const MAX_ARTIFICIAL_LATENCY_MS = 2_000;

/**
 * Runs callbacks after a delay, in the order they were pushed, even if the
 * delay shrinks in between or a timer fires late: one queue, served by one
 * timer, so order never depends on how timers are scheduled. A real network
 * doesn't reorder a WebSocket's frames, so neither does this.
 */
export class DelayLine {
  private readonly queue: { due: number; run: () => void }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  push(delayMs: number, run: () => void): void {
    const due = Date.now() + delayMs;
    if (this.queue.length === 0 && delayMs <= 0) {
      run();
      return;
    }
    this.queue.push({ due, run });
    this.arm();
  }

  /** Drops everything still waiting. */
  clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.queue.length = 0;
  }

  private arm(): void {
    const head = this.queue[0];
    if (head === undefined || this.timer !== undefined) return;
    this.timer = setTimeout(() => this.drain(), Math.max(0, head.due - Date.now()));
  }

  /** Runs, in order, everything up to and including the first item not yet due. */
  private drain(): void {
    this.timer = undefined;
    const now = Date.now();
    // The head is due (its timer fired). Items behind it run with it once
    // they're due too; an item behind a later one waits for it.
    let item = this.queue.shift();
    while (item !== undefined) {
      item.run();
      const next = this.queue[0];
      if (next === undefined || next.due > now) break;
      item = this.queue.shift();
    }
    this.arm();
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
