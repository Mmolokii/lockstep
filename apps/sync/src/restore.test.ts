import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DamagedDocumentError, restore } from "./restore.ts";

/** `count` updates, each adding one letter: a, b, c… */
function typed(count: number) {
  const doc = new Y.Doc();
  const updates: { seq: number; update: Uint8Array }[] = [];
  doc.on("update", (update: Uint8Array) => updates.push({ seq: updates.length + 1, update }));
  const text = doc.getText("t");
  for (let i = 0; i < count; i++) text.insert(i, String.fromCharCode(97 + i));
  return updates;
}
const textOf = (doc: Y.Doc) => doc.getText("t").toString();
const base = { epoch: 1, snapshot: undefined };
function damage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof DamagedDocumentError) {
      expect(error.message).toBe(`update ${error.seq} is ${error.problem}`);
      return error.message;
    }
    throw error;
  }
  return "nothing";
}

describe("restore", () => {
  it("gives an empty document when nothing is stored", () => {
    expect(textOf(restore({ ...base, lastSeq: 0, updates: [] }))).toBe("");
  });

  it("applies the updates, or a snapshot and the updates after it", () => {
    const updates = typed(5);
    expect(textOf(restore({ ...base, lastSeq: 5, updates }))).toBe("abcde");
    const state = Y.mergeUpdates(updates.slice(0, 3).map((u) => u.update));
    const snapshot = { uptoSeq: 3, state };
    expect(textOf(restore({ ...base, lastSeq: 5, snapshot, updates: updates.slice(3) }))).toBe(
      "abcde",
    );
    expect(textOf(restore({ ...base, lastSeq: 3, snapshot, updates: [] }))).toBe("abc");
  });

  it("refuses a missing update, wherever it is", () => {
    const updates = typed(5);
    for (const seq of [1, 3, 5]) {
      const rest = updates.filter((u) => u.seq !== seq);
      expect(damage(() => restore({ ...base, lastSeq: 5, updates: rest }))).toBe(
        `update ${seq} is missing`,
      );
    }
    expect(damage(() => restore({ ...base, lastSeq: 2, updates: [] }))).toBe("update 1 is missing");
    const snapshot = {
      uptoSeq: 2,
      state: Y.mergeUpdates(updates.slice(0, 2).map((u) => u.update)),
    };
    expect(
      damage(() => restore({ ...base, lastSeq: 5, snapshot, updates: updates.slice(3) })),
    ).toBe("update 3 is missing");
  });

  it("accepts updates written after the claim by a server that took over", () => {
    expect(textOf(restore({ ...base, lastSeq: 2, updates: typed(3) }))).toBe("abc");
  });

  it("refuses bytes that don't decode, and says which", () => {
    const updates = typed(3).map((u) =>
      u.seq === 2 ? { seq: 2, update: new Uint8Array([9, 9, 9]) } : u,
    );
    expect(damage(() => restore({ ...base, lastSeq: 3, updates }))).toBe("update 2 is unreadable");
  });
});
