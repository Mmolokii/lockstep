import fc from "fast-check";
import { Limits, type Message, PROTOCOL_VERSION } from "../messages.ts";

/** Test-only generators shared by the property and fuzz suites. */

const blob = fc.uint8Array({ maxLength: 64 }).map((a) => new Uint8Array(a));
const uint = fc.maxSafeNat();
const nonce = fc.integer({ min: 0, max: Limits.nonceMax });
const traceId = fc.stringMatching(/^[A-Za-z0-9-]{0,64}$/);
const token = fc.string({ minLength: 1, maxLength: 1000, unit: "binary" });

/** Any valid v1 message, every type and subtype. */
export const messageArbitrary: fc.Arbitrary<Message> = fc.oneof(
  blob.map((stateVector) => ({ type: "sync-step1" as const, stateVector })),
  blob.map((u) => ({ type: "sync-step2" as const, update: u })),
  blob.map((u) => ({ type: "sync-update" as const, update: u })),
  blob.map((u) => ({ type: "awareness" as const, update: u })),
  fc.record({
    type: fc.constant("auth" as const),
    protocolVersion: fc.constant(PROTOCOL_VERSION),
    token,
    traceId,
  }),
  fc.record({
    type: fc.constant("auth-ok" as const),
    protocolVersion: uint,
    role: fc.constantFrom(0 as const, 1 as const),
  }),
  blob.map((stateVector) => ({ type: "ack" as const, stateVector })),
  fc.record({
    type: fc.constant("error" as const),
    code: uint,
    detail: fc.string({ maxLength: 64, unit: "binary" }),
  }),
  nonce.map((n) => ({ type: "ping" as const, nonce: n })),
  nonce.map((n) => ({ type: "pong" as const, nonce: n })),
  fc.record({ type: fc.constant("doc-meta" as const), docBytes: uint, maxDocBytes: uint }),
);
