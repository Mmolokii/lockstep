import { CloseCode } from "@lockstep/protocol";

/**
 * What the client does after a close, from the close-code table in
 * docs/protocol.md (#43):
 *
 * - `stop`: don't reconnect. 1000, and the terminal codes (4400, 4403, 4404,
 *   4413, 1009, 4426).
 * - `restart`: the server is draining (1012). Reconnect at once, with a little
 *   jitter so a whole room doesn't arrive on the next instance together.
 * - `rate-limited`: 4429. Back off, and never by less than a floor.
 * - `backoff`: everything else, including 1006 (dropped), 1013 (slow consumer)
 *   and 4401 (token, or the hourly check). A token is fetched afresh on every attempt, so 4401's
 *   "refresh, then reconnect" is a plain retry; backing off keeps a token
 *   endpoint that keeps returning bad tokens from being hammered.
 */
export type CloseAction = "stop" | "restart" | "rate-limited" | "backoff";

export function closeAction(code: number): CloseAction {
  switch (code) {
    case CloseCode.Normal:
    case CloseCode.MalformedMessage:
    case CloseCode.Forbidden:
    case CloseCode.RoomNotFound:
    case CloseCode.TooLarge:
    case CloseCode.MessageTooBig:
    case CloseCode.UnsupportedVersion:
      return "stop";
    case CloseCode.ServiceRestart:
      return "restart";
    case CloseCode.RateLimited:
      return "rate-limited";
    default:
      return "backoff";
  }
}

export interface ReconnectOptions {
  /** The first backoff window. Default 500 ms. */
  baseMs: number;
  /** The largest backoff window. Default 30 s. */
  capMs: number;
  /** The window for a 1012 reconnect. Default 1 s. */
  restartJitterMs: number;
  /** The least a 4429 waits before its jittered backoff. Default 5 s. */
  rateLimitFloorMs: number;
}

export const DEFAULT_RECONNECT: ReconnectOptions = {
  baseMs: 500,
  capMs: 30_000,
  restartJitterMs: 1_000,
  rateLimitFloorMs: 5_000,
};

/**
 * Full jitter, capped: a uniform delay in [0, min(cap, base · 2^attempt)).
 * Spreading retries over the whole window is what stops every client of a
 * crashed server from reconnecting in lockstep.
 *
 * `attempt` counts failed attempts since the last successful handshake,
 * from 0. `random` returns a number in [0, 1).
 */
export function retryDelay(
  action: Exclude<CloseAction, "stop">,
  attempt: number,
  random: () => number,
  options: ReconnectOptions = DEFAULT_RECONNECT,
): number {
  if (action === "restart") return Math.floor(random() * options.restartJitterMs);
  const window = Math.min(options.capMs, options.baseMs * 2 ** Math.min(attempt, 30));
  const jittered = Math.floor(random() * window);
  return action === "rate-limited" ? options.rateLimitFloorMs + jittered : jittered;
}
