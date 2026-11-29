import fc from "fast-check";
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vitest";
import { type AwarenessEntry, encodeAwarenessUpdate, parseAwarenessUpdate } from "./awareness.ts";

const bytes = (...v: number[]) => new Uint8Array(v);

describe("awareness payload", () => {
  it("round-trips entries, including removals", () => {
    const entries: AwarenessEntry[] = [
      { clientID: 3_000_000_000, clock: 4, state: '{"user":{"name":"Ada"}}' },
      { clientID: 7, clock: 9, state: "null" },
    ];
    expect(parseAwarenessUpdate(encodeAwarenessUpdate(entries))).toEqual({ ok: true, entries });
  });

  it("matches the y-protocols layout", () => {
    expect(encodeAwarenessUpdate([{ clientID: 1, clock: 2, state: "{}" }])).toEqual(
      bytes(1, 1, 2, 2, 0x7b, 0x7d),
    );
    expect(parseAwarenessUpdate(bytes(0))).toEqual({ ok: true, entries: [] });
  });

  it("round-trips generated entries byte for byte", () => {
    const entry = fc.record({
      clientID: fc.maxSafeNat(),
      clock: fc.maxSafeNat(),
      state: fc.string({ unit: "binary", maxLength: 40 }),
    });
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 5 }), (entries) => {
        const encoded = encodeAwarenessUpdate(entries);
        const parsed = parseAwarenessUpdate(encoded);
        expect(parsed).toEqual({ ok: true, entries });
      }),
      { numRuns: 1000 },
    );
  });

  it("names what's wrong with a bad payload", () => {
    expect(parseAwarenessUpdate(bytes())).toEqual({ ok: false, reason: "truncated" });
    expect(parseAwarenessUpdate(bytes(1, 1, 2))).toEqual({ ok: false, reason: "truncated" });
    expect(parseAwarenessUpdate(bytes(1, 1, 2, 5, 0x7b))).toEqual({
      ok: false,
      reason: "truncated",
    });
    expect(parseAwarenessUpdate(bytes(1, 1, 2, 2, 0xc3, 0x28))).toEqual({
      ok: false,
      reason: "invalid-utf8",
    });
    expect(parseAwarenessUpdate(bytes(0, 0))).toEqual({ ok: false, reason: "trailing-bytes" });
    expect(parseAwarenessUpdate(bytes(1, 0x80, 0x00, 1, 0))).toEqual({
      ok: false,
      reason: "out-of-range",
    });
    const nine = bytes(1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 1, 0);
    expect(parseAwarenessUpdate(nine)).toEqual({ ok: false, reason: "out-of-range" });
  });

  it("rejects a count larger than the payload could hold, before looping", () => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, Number.MAX_SAFE_INTEGER);
    expect(parseAwarenessUpdate(encoding.toUint8Array(e))).toEqual({
      ok: false,
      reason: "truncated",
    });
  });

  it("refuses to encode unsafe numbers", () => {
    expect(() => encodeAwarenessUpdate([{ clientID: -1, clock: 0, state: "{}" }])).toThrow(
      RangeError,
    );
    expect(() => encodeAwarenessUpdate([{ clientID: 1, clock: 2 ** 53, state: "{}" }])).toThrow(
      /clock out of range/,
    );
  });
});
