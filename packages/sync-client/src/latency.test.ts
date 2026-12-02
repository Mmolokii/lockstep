import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelayLine, withLatency } from "./latency.ts";
import type { SocketHandlers } from "./socket.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("DelayLine", () => {
  it("runs at once with no delay and nothing waiting", () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(0, () => ran.push(1));
    expect(ran).toEqual([1]);
  });

  it("runs each callback after its delay", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(300, () => ran.push(1));
    await vi.advanceTimersByTimeAsync(299);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ran).toEqual([1]);
  });

  it("keeps order when the delay shrinks, even to 0", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(500, () => ran.push(1));
    line.push(100, () => ran.push(2));
    line.push(0, () => ran.push(3));
    await vi.advanceTimersByTimeAsync(499);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ran).toEqual([1, 2, 3]);
    // Drained: no delay runs at once again.
    line.push(0, () => ran.push(4));
    expect(ran).toEqual([1, 2, 3, 4]);
  });

  it("keeps order when a timer fires late, as on a busy event loop", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(100, () => ran.push(1));
    // The clock passes the first one's due time before its timer has run.
    vi.setSystemTime(Date.now() + 150);
    line.push(0, () => ran.push(2));
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(ran).toEqual([1, 2]);
  });

  it("runs a callback pushed while draining after the ones before it, with one timer", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(100, () => {
      ran.push(1);
      line.push(50, () => ran.push(3));
    });
    line.push(100, () => ran.push(2));
    await vi.advanceTimersByTimeAsync(100);
    expect(ran).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(ran).toEqual([1, 2, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops draining if a callback clears the line", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(100, () => {
      ran.push(1);
      line.clear();
    });
    line.push(100, () => ran.push(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ran).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops everything on clear", async () => {
    const line = new DelayLine();
    const ran: number[] = [];
    line.push(100, () => ran.push(1));
    line.clear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ran).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    line.push(0, () => ran.push(2));
    expect(ran).toEqual([2]);
  });
});

describe("withLatency", () => {
  function fake() {
    let handlers: SocketHandlers | undefined;
    const sent: Uint8Array[] = [];
    const closes: (number | undefined)[] = [];
    const factory = (_url: string, h: SocketHandlers) => {
      handlers = h;
      return { send: (f: Uint8Array) => sent.push(f), close: (code?: number) => closes.push(code) };
    };
    const server = () => {
      if (handlers === undefined) throw new Error("not opened");
      return handlers;
    };
    return { factory, sent, closes, server };
  }

  function client() {
    const events: string[] = [];
    const handlers: SocketHandlers = {
      open: () => events.push("open"),
      message: (d) => events.push(`message ${typeof d === "string" ? d : d[0]}`),
      close: (code) => events.push(`close ${code}`),
    };
    return { events, handlers };
  }

  it("delays both directions by the current latency", async () => {
    let ms = 200;
    const f = fake();
    const c = client();
    const socket = withLatency(f.factory, () => ms)("ws://x", c.handlers);
    f.server().open();
    socket.send(new Uint8Array([1]));
    f.server().message(new Uint8Array([7]));
    await vi.advanceTimersByTimeAsync(199);
    expect(f.sent).toHaveLength(0);
    expect(c.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent).toEqual([new Uint8Array([1])]);
    expect(c.events).toEqual(["open", "message 7"]);

    ms = 0;
    socket.send(new Uint8Array([2]));
    expect(f.sent).toHaveLength(2);
  });

  it("delivers frames the server sent before closing, then the close", async () => {
    const f = fake();
    const c = client();
    withLatency(f.factory, () => 100)("ws://x", c.handlers);
    f.server().message(new Uint8Array([1]));
    f.server().message("text");
    f.server().close(1012, "");
    await vi.advanceTimersByTimeAsync(100);
    expect(c.events).toEqual(["message 1", "message text", "close 1012"]);
  });

  it("drops what's waiting when the client closes, or when the server's close arrives", async () => {
    const f = fake();
    const c = client();
    const socket = withLatency(f.factory, () => 100)("ws://x", c.handlers);
    socket.send(new Uint8Array([1]));
    f.server().message(new Uint8Array([2]));
    socket.close(1000, "bye");
    expect(f.closes).toEqual([1000]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.sent).toHaveLength(0);
    expect(c.events).toEqual([]);

    const g = fake();
    const socket2 = withLatency(g.factory, () => 100)("ws://x", client().handlers);
    socket2.send(new Uint8Array([1]));
    g.server().close(1006, "");
    await vi.advanceTimersByTimeAsync(1000);
    expect(g.sent).toHaveLength(0);
  });
});
