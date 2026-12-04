import { describe, expect, it } from "vitest";
import { uuidV4 } from "./uuid.ts";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidV4", () => {
  it("formats 16 random bytes as a v4 UUID, setting the version and variant bits", () => {
    expect(uuidV4((b) => b.fill(0xff))).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(uuidV4((b) => b.fill(0))).toBe("00000000-0000-4000-8000-000000000000");
    expect(uuidV4((b) => b.set(Array.from(b, (_, i) => i)))).toBe(
      "00010203-0405-4607-8809-0a0b0c0d0e0f",
    );
  });

  it("uses crypto.getRandomValues by default, so it works outside secure contexts", () => {
    const a = uuidV4();
    expect(a).toMatch(V4);
    expect(uuidV4()).not.toBe(a);
  });
});
