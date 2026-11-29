import fc from "fast-check";
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vitest";
import { encodeAwarenessUpdate, parseAwarenessUpdate } from "./awareness.ts";
import { type DecodeError, type DecodeResult, decode } from "./decode.ts";
import { encode } from "./encode.ts";
import { MessageType } from "./messages.ts";
import { messageArbitrary } from "./testing/arbitraries.ts";

/**
 * Protocol fuzz suite (#32). Every input below is hostile; the decoder must
 * answer each one with a message or a typed error, and never throw.
 *
 * FUZZ_RUNS sets the runs per property: 2,000 by default, 20,000 in CI's deep
 * run. A failure prints fast-check's seed and the shrunk input; replay it with
 * `fc.assert(..., { seed, path })`.
 */
const NUM_RUNS = Number(process.env.FUZZ_RUNS ?? 2000);

const KINDS: ReadonlySet<DecodeError["kind"]> = new Set([
  "truncated",
  "unknown-type",
  "unknown-subtype",
  "out-of-range",
  "too-long",
  "invalid-utf8",
  "trailing-bytes",
  "unsupported-version",
]);

/**
 * The contract for any input:
 * - decode returns instead of throwing;
 * - an error has a known kind and an offset inside the frame;
 * - an accepted frame is exactly the encoding of the decoded message, so the
 *   decoder accepts one byte form per message and nothing else.
 */
function checkContract(frame: Uint8Array): DecodeResult {
  let result: DecodeResult | undefined;
  expect(() => {
    result = decode(frame);
  }).not.toThrow();
  if (result === undefined) throw new Error("unreachable");
  if (result.ok) {
    expect(encode(result.message)).toEqual(new Uint8Array(frame));
  } else {
    expect(KINDS.has(result.error.kind), result.error.kind).toBe(true);
    expect(result.error.offset).toBeGreaterThanOrEqual(0);
    expect(result.error.offset).toBeLessThanOrEqual(frame.length);
  }
  return result;
}

const typeNumbers = Object.values(MessageType);

/** Random bytes, but usually starting with a real type number so decoding gets past byte 0. */
const hostileFrame = fc.oneof(
  fc.uint8Array({ maxLength: 256 }),
  fc
    .tuple(fc.constantFrom(...typeNumbers), fc.uint8Array({ maxLength: 64 }))
    .map(([type, rest]) => new Uint8Array([type, ...rest])),
  fc
    .tuple(fc.constantFrom(...typeNumbers), fc.integer({ min: 0, max: 4 }), fc.uint8Array())
    .map(([type, sub, rest]) => new Uint8Array([type, sub, ...rest])),
);

/** The shortest LEB128 encoding of `n`. */
function varUintBytes(n: number): number[] {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, n);
  return [...encoding.toUint8Array(e)];
}

/**
 * Frames assembled from varUint-shaped pieces: shortest-form integers, padded
 * integers (`80 00` style, which must be rejected) and raw bytes. Random bytes
 * alone almost never put a padded integer exactly where a field starts.
 */
const varUintPiece = fc.oneof(
  fc.integer({ min: 0, max: 255 }).map((b) => [b]),
  fc.maxSafeNat().map(varUintBytes),
  fc.tuple(fc.integer({ min: 0, max: 0x3fff }), fc.integer({ min: 1, max: 3 })).map(([n, pad]) => {
    const bytes = varUintBytes(n);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) | 0x80;
    for (let i = 1; i < pad; i++) bytes.push(0x80);
    bytes.push(0x00);
    return bytes;
  }),
);
const structuredFrame = fc
  .tuple(
    fc.oneof(
      fc.constantFrom(...typeNumbers).map((t) => [t]),
      varUintPiece,
    ),
    fc.array(varUintPiece, { maxLength: 6 }),
  )
  .map(([head, rest]) => new Uint8Array([...head, ...rest.flat()]));

const validFrame = messageArbitrary.map((m) => encode(m));

type Mutation =
  | { op: "flip"; at: number; bit: number }
  | { op: "set"; at: number; value: number }
  | { op: "insert"; at: number; value: number }
  | { op: "delete"; at: number };

const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({
    op: fc.constant("flip" as const),
    at: fc.nat(),
    bit: fc.integer({ min: 0, max: 7 }),
  }),
  fc.record({
    op: fc.constant("set" as const),
    at: fc.nat(),
    value: fc.integer({ min: 0, max: 255 }),
  }),
  fc.record({
    op: fc.constant("insert" as const),
    at: fc.nat(),
    value: fc.integer({ min: 0, max: 255 }),
  }),
  fc.record({ op: fc.constant("delete" as const), at: fc.nat() }),
);

function mutate(frame: Uint8Array, mutations: Mutation[]): Uint8Array {
  const out = [...frame];
  for (const m of mutations) {
    if (out.length === 0 && m.op !== "insert") continue;
    const at = m.at % (m.op === "insert" ? out.length + 1 : out.length);
    switch (m.op) {
      case "flip":
        out[at] = (out[at] as number) ^ (1 << m.bit);
        break;
      case "set":
        out[at] = m.value;
        break;
      case "insert":
        out.splice(at, 0, m.value);
        break;
      case "delete":
        out.splice(at, 1);
        break;
    }
  }
  return new Uint8Array(out);
}

describe(`protocol fuzz (${NUM_RUNS} runs per property)`, () => {
  it("random bytes keep the decoder contract", () => {
    fc.assert(
      fc.property(hostileFrame, (frame) => void checkContract(frame)),
      {
        numRuns: NUM_RUNS,
      },
    );
  });

  it("frames built from varUint-shaped pieces keep the contract; padding is never accepted", () => {
    fc.assert(
      fc.property(structuredFrame, (frame) => void checkContract(frame)),
      {
        numRuns: NUM_RUNS,
      },
    );
  });

  it("every truncation of a valid frame is `truncated`", () => {
    fc.assert(
      fc.property(validFrame, fc.nat(), (frame, n) => {
        const cut = n % frame.length; // 0 … length − 1: always a proper prefix
        const result = checkContract(frame.subarray(0, cut));
        expect(result.ok ? "ok" : result.error.kind).toBe("truncated");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("mutated valid frames keep the decoder contract", () => {
    fc.assert(
      fc.property(validFrame, fc.array(mutation, { minLength: 1, maxLength: 4 }), (frame, ms) => {
        checkContract(mutate(frame, ms));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("valid frames with extra bytes appended are `trailing-bytes`", () => {
    fc.assert(
      fc.property(validFrame, fc.uint8Array({ minLength: 1, maxLength: 16 }), (frame, extra) => {
        const result = checkContract(new Uint8Array([...frame, ...extra]));
        expect(result.ok ? "ok" : result.error.kind).toBe("trailing-bytes");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("hostile length prefixes are rejected without reading past the frame", () => {
    // Every byte-field position in v1, followed by a declared length up to 2^53 − 1.
    const header = fc.constantFrom(
      [MessageType.Sync, 0],
      [MessageType.Sync, 1],
      [MessageType.Sync, 2],
      [MessageType.Awareness],
      [MessageType.Auth, 1],
      [MessageType.Ack],
      [MessageType.Error, 1],
    );
    fc.assert(
      fc.property(
        header,
        fc.maxSafeNat(),
        fc.uint8Array({ maxLength: 32 }),
        (prefix, declared, body) => {
          const e = encoding.createEncoder();
          for (const b of prefix) encoding.writeVarUint(e, b);
          encoding.writeVarUint(e, declared);
          encoding.writeUint8Array(e, body);
          const result = checkContract(encoding.toUint8Array(e));
          if (declared > body.length) {
            expect(result.ok ? "ok" : result.error.kind).toMatch(/^(truncated|too-long)$/);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("awareness payloads: random and varUint-shaped bytes never throw; accepted means canonical", () => {
    const payload = fc.oneof(
      fc.uint8Array({ maxLength: 128 }),
      fc.array(varUintPiece, { maxLength: 10 }).map((ps) => new Uint8Array(ps.flat())),
    );
    fc.assert(
      fc.property(payload, (bytes) => {
        let result: ReturnType<typeof parseAwarenessUpdate> | undefined;
        expect(() => {
          result = parseAwarenessUpdate(bytes);
        }).not.toThrow();
        if (result?.ok)
          expect(encodeAwarenessUpdate(result.entries)).toEqual(new Uint8Array(bytes));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("a 4 MiB frame of random bytes is decoded in one pass without throwing", () => {
    // The default maximum message size. Seeded so the frame is the same every run.
    const frame = new Uint8Array(4 * 1024 * 1024);
    let x = 0x9e3779b9;
    for (let i = 0; i < frame.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      frame[i] = x & 0xff;
    }
    for (const type of typeNumbers) {
      frame[0] = type;
      checkContract(frame);
    }
  });
});
