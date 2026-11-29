import fc from "fast-check";
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vitest";
import { type DecodeError, decode } from "./decode.ts";
import { encode } from "./encode.ts";
import { Limits, type Message, PROTOCOL_VERSION, sender } from "./messages.ts";

const bytes = (...values: number[]) => new Uint8Array(values);

/** Builds a frame by hand with lib0, independently of `encode`. */
function frame(build: (e: encoding.Encoder) => void): Uint8Array {
  const e = encoding.createEncoder();
  build(e);
  return encoding.toUint8Array(e);
}

function decodeError(input: Uint8Array): DecodeError {
  const result = decode(input);
  if (result.ok) throw new Error(`expected a decode error, got ${result.message.type}`);
  return result.error;
}

const sv = bytes(1, 200, 1, 5);
const update = bytes(0, 0);

/** One example of every message, covering every type and subtype. */
const examples: Message[] = [
  { type: "sync-step1", stateVector: sv },
  { type: "sync-step2", update },
  { type: "sync-update", update: bytes(1, 2, 3) },
  { type: "awareness", update: bytes(1, 7, 1, 2, 123, 125) },
  { type: "auth", protocolVersion: PROTOCOL_VERSION, token: "tok.en", traceId: "a1-B2" },
  { type: "auth-ok", protocolVersion: PROTOCOL_VERSION, role: 1 },
  { type: "ack", stateVector: sv },
  { type: "error", code: 1, detail: "awareness entry for another client" },
  { type: "ping", nonce: 42 },
  { type: "pong", nonce: Limits.nonceMax },
  { type: "doc-meta", docBytes: 1024, maxDocBytes: 4 * 1024 * 1024 },
];

describe("round trip", () => {
  it.each(examples.map((m) => [m.type, m] as const))("%s decodes to what was encoded", (_, m) => {
    expect(decode(encode(m))).toEqual({ ok: true, message: m });
  });

  it("covers every message name", () => {
    expect(new Set(examples.map((m) => m.type)).size).toBe(11);
  });

  const blob = fc.uint8Array({ maxLength: 64 }).map((a) => new Uint8Array(a));
  const uint = fc.maxSafeNat();
  const nonce = fc.integer({ min: 0, max: Limits.nonceMax });
  const traceId = fc.stringMatching(/^[A-Za-z0-9-]{0,64}$/);
  const token = fc.string({ minLength: 1, maxLength: 1000, unit: "binary" });
  const message: fc.Arbitrary<Message> = fc.oneof(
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

  it("holds for generated messages, and re-encoding gives the same bytes", () => {
    fc.assert(
      fc.property(message, (m) => {
        const encoded = encode(m);
        const decoded = decode(encoded);
        expect(decoded).toEqual({ ok: true, message: m });
        if (decoded.ok) expect(encode(decoded.message)).toEqual(encoded);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("wire layout", () => {
  it("sync and awareness match the y-protocols layout", () => {
    expect(encode({ type: "sync-step1", stateVector: sv })).toEqual(bytes(0, 0, 4, 1, 200, 1, 5));
    expect(encode({ type: "sync-step2", update })).toEqual(bytes(0, 1, 2, 0, 0));
    expect(encode({ type: "sync-update", update })).toEqual(bytes(0, 2, 2, 0, 0));
    expect(encode({ type: "awareness", update: bytes(9) })).toEqual(bytes(1, 1, 9));
  });

  it("puts the protocol version first in auth", () => {
    const m: Message = { type: "auth", protocolVersion: 1, token: "t", traceId: "" };
    expect(encode(m)).toEqual(bytes(2, 1, 1, 0x74, 0));
  });

  it("matches the documented control layouts", () => {
    expect(encode({ type: "auth-ok", protocolVersion: 1, role: 0 })).toEqual(bytes(3, 1, 0));
    expect(encode({ type: "ack", stateVector: bytes() })).toEqual(bytes(4, 0));
    expect(encode({ type: "error", code: 1, detail: "x" })).toEqual(bytes(5, 1, 1, 0x78));
    expect(encode({ type: "ping", nonce: 300 })).toEqual(bytes(6, 0xac, 0x02));
    expect(encode({ type: "pong", nonce: 0 })).toEqual(bytes(7, 0));
    expect(encode({ type: "doc-meta", docBytes: 1, maxDocBytes: 2 })).toEqual(bytes(8, 1, 2));
  });
});

describe("decode errors", () => {
  it("an empty frame is truncated", () => {
    expect(decodeError(bytes())).toEqual({ kind: "truncated", offset: 0 });
  });

  it("every proper prefix of a valid frame is truncated", () => {
    for (const m of examples) {
      const full = encode(m);
      for (let cut = 0; cut < full.length; cut++) {
        expect(decodeError(full.subarray(0, cut)).kind, `${m.type} cut at ${cut}`).toBe(
          "truncated",
        );
      }
    }
  });

  it("a length prefix longer than the frame is truncated", () => {
    expect(decodeError(bytes(0, 2, 5, 1, 2))).toEqual({ kind: "truncated", offset: 3 });
  });

  it("an unknown message type", () => {
    expect(decodeError(bytes(9))).toEqual({ kind: "unknown-type", offset: 0 });
    expect(decodeError(bytes(0x80, 0x01))).toEqual({ kind: "unknown-type", offset: 0 });
  });

  it("an unknown sync subtype", () => {
    expect(decodeError(bytes(0, 3, 0))).toEqual({ kind: "unknown-subtype", offset: 1 });
  });

  it("trailing bytes after a complete message", () => {
    for (const m of examples) {
      const extended = new Uint8Array([...encode(m), 0]);
      expect(decodeError(extended).kind, m.type).toBe("trailing-bytes");
    }
  });

  describe("integers", () => {
    it("rejects a varUint longer than 8 bytes", () => {
      const nine = bytes(6, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01);
      expect(decodeError(nine)).toEqual({ kind: "out-of-range", offset: 1 });
    });

    it("rejects a value above 2^53 − 1 that lib0 would accept on its last byte", () => {
      // 2^53 exactly: 7 groups of zero, then 0x10 in the 8th group (bits 49–55).
      const twoTo53 = frame((e) => {
        encoding.writeVarUint(e, 8);
        encoding.writeUint8Array(e, bytes(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10));
        encoding.writeVarUint(e, 0);
      });
      expect(decodeError(twoTo53)).toEqual({ kind: "out-of-range", offset: 1 });
    });

    it("accepts 2^53 − 1", () => {
      const m: Message = {
        type: "doc-meta",
        docBytes: Number.MAX_SAFE_INTEGER,
        maxDocBytes: Number.MAX_SAFE_INTEGER,
      };
      expect(decode(encode(m))).toEqual({ ok: true, message: m });
    });

    it("rejects padded (non-shortest) encodings", () => {
      expect(decodeError(bytes(6, 0x80, 0x00))).toEqual({ kind: "out-of-range", offset: 1 });
      expect(decodeError(bytes(0x80, 0x00))).toEqual({ kind: "out-of-range", offset: 0 });
    });

    it("rejects a nonce above 2^32 − 1", () => {
      const big = frame((e) => {
        encoding.writeVarUint(e, 7);
        encoding.writeVarUint(e, Limits.nonceMax + 1);
      });
      expect(decodeError(big)).toEqual({ kind: "out-of-range", offset: 1 });
    });

    it("rejects an unknown role", () => {
      expect(decodeError(bytes(3, 1, 2))).toEqual({ kind: "out-of-range", offset: 2 });
    });
  });

  describe("auth", () => {
    const auth = (version: number, token: Uint8Array, traceId: Uint8Array) =>
      frame((e) => {
        encoding.writeVarUint(e, 2);
        encoding.writeVarUint(e, version);
        encoding.writeVarUint8Array(e, token);
        encoding.writeVarUint8Array(e, traceId);
      });
    const ascii = (s: string) => new TextEncoder().encode(s);

    it("an unsupported version stops before the rest of the frame", () => {
      expect(decodeError(auth(2, ascii("t"), ascii("")))).toEqual({
        kind: "unsupported-version",
        version: 2,
        offset: 1,
      });
      expect(decodeError(bytes(2, 0, 0xff, 0xff))).toEqual({
        kind: "unsupported-version",
        version: 0,
        offset: 1,
      });
    });

    it("an empty token is out of range", () => {
      expect(decodeError(auth(1, ascii(""), ascii("")))).toEqual({
        kind: "out-of-range",
        offset: 2,
      });
    });

    it("a token over 4,096 bytes is too long, checked before reading it", () => {
      const at = auth(1, new Uint8Array(Limits.tokenMaxBytes).fill(0x61), ascii(""));
      expect(decode(at).ok).toBe(true);
      const over = auth(1, new Uint8Array(Limits.tokenMaxBytes + 1).fill(0x61), ascii(""));
      expect(decodeError(over)).toEqual({ kind: "too-long", offset: 2 });
      // A huge declared length with no bytes behind it is too long, not truncated.
      expect(decodeError(bytes(2, 1, 0xff, 0xff, 0x03))).toEqual({ kind: "too-long", offset: 2 });
    });

    it("a token that isn't UTF-8 is invalid-utf8", () => {
      expect(decodeError(auth(1, bytes(0xc3, 0x28), ascii("")))).toEqual({
        kind: "invalid-utf8",
        offset: 2,
      });
    });

    it("a traceId outside [A-Za-z0-9-] or over 64 bytes is rejected", () => {
      expect(decodeError(auth(1, ascii("t"), ascii("a b"))).kind).toBe("out-of-range");
      expect(decodeError(auth(1, ascii("t"), ascii("a".repeat(65)))).kind).toBe("too-long");
      expect(decode(auth(1, ascii("t"), ascii("a".repeat(64)))).ok).toBe(true);
    });
  });

  it("an error detail over 256 bytes is too long", () => {
    const long = frame((e) => {
      encoding.writeVarUint(e, 5);
      encoding.writeVarUint(e, 1);
      encoding.writeVarString(e, "x".repeat(Limits.detailMaxBytes + 1));
    });
    expect(decodeError(long)).toEqual({ kind: "too-long", offset: 2 });
  });
});

describe("decoded byte fields", () => {
  it("are copies, so the frame buffer can be reused", () => {
    const input = encode({ type: "sync-update", update: bytes(1, 2, 3) });
    const result = decode(input);
    input.fill(0);
    expect(result).toEqual({ ok: true, message: { type: "sync-update", update: bytes(1, 2, 3) } });
  });

  it("work for a Node Buffer input", () => {
    const input = Buffer.from(encode({ type: "ack", stateVector: sv }));
    expect(decode(input)).toEqual({ ok: true, message: { type: "ack", stateVector: sv } });
  });
});

describe("encode refuses invalid messages", () => {
  const cases: [string, Message][] = [
    ["another protocol version", { type: "auth", protocolVersion: 2, token: "t", traceId: "" }],
    ["an empty token", { type: "auth", protocolVersion: 1, token: "", traceId: "" }],
    [
      "a token over the limit",
      { type: "auth", protocolVersion: 1, token: "a".repeat(4097), traceId: "" },
    ],
    ["a bad traceId", { type: "auth", protocolVersion: 1, token: "t", traceId: "a_b" }],
    ["an unknown role", { type: "auth-ok", protocolVersion: 1, role: 2 as 0 }],
    ["a negative nonce", { type: "ping", nonce: -1 }],
    ["a fractional nonce", { type: "pong", nonce: 1.5 }],
    ["a nonce over 2^32 − 1", { type: "ping", nonce: 2 ** 32 }],
    ["an unsafe integer", { type: "doc-meta", docBytes: 2 ** 53, maxDocBytes: 0 }],
    ["a long detail", { type: "error", code: 1, detail: "é".repeat(129) }],
  ];
  it.each(cases)("%s", (_, m) => {
    expect(() => encode(m)).toThrow(RangeError);
  });
});

describe("sender", () => {
  it("classifies every message by who may send it", () => {
    expect(examples.map((m) => [m.type, sender(m.type)])).toEqual([
      ["sync-step1", "both"],
      ["sync-step2", "both"],
      ["sync-update", "both"],
      ["awareness", "both"],
      ["auth", "client"],
      ["auth-ok", "server"],
      ["ack", "server"],
      ["error", "server"],
      ["ping", "client"],
      ["pong", "server"],
      ["doc-meta", "server"],
    ]);
  });
});
