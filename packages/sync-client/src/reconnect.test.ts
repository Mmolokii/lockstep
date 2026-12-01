import { CloseCode } from "@lockstep/protocol";
import { describe, expect, it } from "vitest";
import { closeAction, DEFAULT_RECONNECT, retryDelay } from "./reconnect.ts";

describe("closeAction: the close-code table in docs/protocol.md", () => {
  it.each([
    [CloseCode.Normal, "stop"],
    [CloseCode.MessageTooBig, "stop"],
    [CloseCode.ServiceRestart, "restart"],
    [CloseCode.TryAgainLater, "backoff"],
    [CloseCode.MalformedMessage, "stop"],
    [CloseCode.InvalidToken, "backoff"],
    [CloseCode.Forbidden, "stop"],
    [CloseCode.RoomNotFound, "stop"],
    [CloseCode.TooLarge, "stop"],
    [CloseCode.UnsupportedVersion, "stop"],
    [CloseCode.RateLimited, "rate-limited"],
    [1001, "backoff"],
    [1005, "backoff"],
    [1006, "backoff"],
    [1011, "backoff"],
    [4999, "backoff"],
  ] as const)("%i → %s", (code, action) => {
    expect(closeAction(code)).toBe(action);
  });
});

describe("retryDelay", () => {
  const max = () => 0.999_999;
  const min = () => 0;

  it("doubles the window from 500 ms and caps it at 30 s", () => {
    const top = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((a) => retryDelay("backoff", a, max));
    expect(top).toEqual([499, 999, 1999, 3999, 7999, 15999, 29999, 29999, 29999]);
  });

  it("is full jitter: anywhere from 0 to the top of the window", () => {
    expect(retryDelay("backoff", 5, min)).toBe(0);
    expect(retryDelay("backoff", 5, () => 0.5)).toBe(8000);
  });

  it("survives a huge attempt count", () => {
    expect(retryDelay("backoff", 10_000, max)).toBe(29999);
  });

  it("reconnects within a second on 1012, whatever the attempt", () => {
    expect(retryDelay("restart", 20, max)).toBe(999);
    expect(retryDelay("restart", 20, min)).toBe(0);
  });

  it("waits at least the floor on 4429, plus jittered backoff", () => {
    expect(retryDelay("rate-limited", 0, min)).toBe(5000);
    expect(retryDelay("rate-limited", 0, max)).toBe(5499);
    expect(retryDelay("rate-limited", 9, max)).toBe(5000 + 29999);
  });

  it("takes tuning", () => {
    const options = { ...DEFAULT_RECONNECT, baseMs: 100, capMs: 400 };
    expect([0, 1, 2, 3].map((a) => retryDelay("backoff", a, max, options))).toEqual([
      99, 199, 399, 399,
    ]);
  });
});
