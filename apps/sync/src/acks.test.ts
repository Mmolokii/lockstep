import { describe, expect, it } from "vitest";
import { AckLedger } from "./acks.ts";

function ledger(...members: string[]) {
  const l = new AckLedger<string>();
  for (const m of members) l.join(m);
  return l;
}

describe("AckLedger", () => {
  it("acknowledges at once when everything sent is already stored", () => {
    const l = ledger("a");
    expect(l.sent("a", 0)).toBe(true);
    expect(l.sent("a", 3, 3)).toBe(true);
    expect(l.stored(4)).toEqual([]);
  });

  it("acknowledges only members with something in the batch, once each", () => {
    const l = ledger("a", "b", "c");
    expect(l.sent("a", 0, 1)).toBe(false);
    expect(l.sent("a", 0, 1)).toBe(false);
    expect(l.sent("b", 0, 1)).toBe(false);
    expect(l.stored(1)).toEqual(["a", "b"]);
    expect(l.stored(2)).toEqual([]);
  });

  it("acknowledges again for what went into the next batch", () => {
    const l = ledger("a");
    l.sent("a", 0, 1);
    l.sent("a", 0, 2);
    expect(l.stored(1)).toEqual(["a"]);
    expect(l.stored(2)).toEqual(["a"]);
    expect(l.stored(3)).toEqual([]);
  });

  it("after a ping, holds the ack until everything sent before it is stored", () => {
    const l = ledger("a", "b");
    l.sent("a", 0, 1);
    l.sent("b", 0, 1);
    l.sent("a", 0, 2);
    l.ping("a");
    expect(l.stored(1)).toEqual(["b"]);
    expect(l.stored(2)).toEqual(["a"]);
  });

  it("isn't held back by what was sent after the ping", () => {
    const l = ledger("a");
    l.sent("a", 0, 1);
    l.ping("a");
    l.sent("a", 0, 2);
    expect(l.stored(1)).toEqual(["a"]);
  });

  it("counts an empty update as sent with the last one that had content", () => {
    const l = ledger("a");
    l.sent("a", 0, 1);
    expect(l.sent("a", 0)).toBe(false);
    expect(l.stored(1)).toEqual(["a"]);
    expect(l.sent("a", 1)).toBe(true);
  });

  it("forgets members who left", () => {
    const l = ledger("a");
    l.sent("a", 0, 1);
    l.leave("a");
    l.ping("a");
    expect(l.stored(1)).toEqual([]);
    expect(l.sent("a", 1)).toBe(false);
  });
});
