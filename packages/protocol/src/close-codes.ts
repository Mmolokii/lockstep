/**
 * WebSocket close codes used by Lockstep. These values are part of the public
 * wire contract (RFC 0001, docs/protocol.md) and must never be renumbered.
 */
export const CloseCode = {
  Normal: 1000,
  /** Sent by the `ws` library for a frame above its `maxPayload`; clients treat it as TooLarge. */
  MessageTooBig: 1009,
  ServiceRestart: 1012,
  /** Slow consumer (the server's send buffer passed its limit), or the document couldn't be loaded. */
  TryAgainLater: 1013,
  MalformedMessage: 4400,
  InvalidToken: 4401,
  Forbidden: 4403,
  RoomNotFound: 4404,
  TooLarge: 4413,
  UnsupportedVersion: 4426,
  RateLimited: 4429,
} as const;

export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

const known = new Set<number>(Object.values(CloseCode));

export function isCloseCode(code: number): code is CloseCode {
  return known.has(code);
}
