import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  COMPACT_RETRY_MS,
  CompactionQueue,
  Compactor,
  type CompactorOptions,
} from "./compactor.ts";
import { silentLogger } from "./log.ts";
import { noopPersistenceMetrics } from "./metrics.ts";
import { HeldStore } from "./testing/held-store.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

function setup(options: Partial<CompactorOptions> = {}) {
  const store = new HeldStore();
  const doc = new Y.Doc();
  doc.getText("t").insert(0, "secret-text");
  const logged: { msg: string; fields: Record<string, unknown> }[] = [];
  const record = (msg: string, fields: object = {}) =>
    void logged.push({ msg, fields: { ...fields } });
  const compacted: number[] = [];
  const compactor = new Compactor({
    docId: "d",
    doc,
    store,
    epoch: 4,
    compactRows: 3,
    compactBytes: 1000,
    rows: 0,
    bytes: 0,
    queue: new CompactionQueue(),
    log: { ...silentLogger, info: record, warn: record, error: record },
    metrics: { ...noopPersistenceMetrics, compacted: (ms) => compacted.push(ms) },
    ...options,
  });
  const save = vi.spyOn(store, "saveSnapshot");
  const drop = vi.spyOn(store, "deleteCovered");
  return { store, doc, compactor, logged, compacted, save, drop };
}

describe("Compactor", () => {
  it("compacts after enough updates, then counts from zero again", async () => {
    const { compactor, save, drop, doc, logged } = setup();
    compactor.stored(1, 10);
    compactor.stored(2, 10);
    await settle();
    expect(save).not.toHaveBeenCalled();
    compactor.stored(3, 10);
    await settle();
    expect(save.mock.calls).toEqual([["d", 4, 3, Y.encodeStateAsUpdate(doc)]]);
    expect(drop.mock.calls).toEqual(save.mock.calls);
    expect(logged).toMatchObject([{ msg: "room.compacted", fields: { seq: 3, rows: 3 } }]);
    compactor.stored(4, 10);
    compactor.stored(5, 10);
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    compactor.stored(6, 10);
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("compacts after enough bytes, and counts what was there when it loaded", async () => {
    const big = setup();
    big.compactor.stored(1, 1000);
    await settle();
    expect(big.save).toHaveBeenCalledTimes(1);
    const loaded = setup({ rows: 2 });
    loaded.compactor.stored(3, 1);
    await settle();
    expect(loaded.save).toHaveBeenCalledTimes(1);
  });

  it("times what it did, and only when it worked", async () => {
    const { compactor, compacted, save, drop } = setup({ compactRows: 1 });
    save.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 120)),
    );
    compactor.stored(1, 1);
    await vi.advanceTimersByTimeAsync(120);
    expect(compacted).toEqual([120]);
    // Another server has it, the snapshot is bad, or the store fails.
    save.mockResolvedValueOnce(false);
    compactor.stored(2, 1);
    await settle();
    drop.mockResolvedValueOnce({ kind: "mismatch" });
    compactor.stored(3, 1);
    await settle();
    await vi.advanceTimersByTimeAsync(COMPACT_RETRY_MS);
    save.mockRejectedValueOnce(new Error("down"));
    compactor.stored(4, 1);
    await settle();
    expect(save).toHaveBeenCalledTimes(4);
    expect(compacted).toEqual([120]);
  });

  it("keeps counting updates that are stored while it runs", async () => {
    const { compactor, save, store } = setup();
    let finish: (saved: boolean) => void = () => undefined;
    save.mockImplementationOnce(
      (_d, _e, uptoSeq, state) =>
        new Promise((resolve) => {
          store.snapshot = { uptoSeq, state };
          finish = resolve;
        }),
    );
    for (const seq of [1, 2, 3, 4, 5]) {
      compactor.stored(seq, 1);
      await settle();
    }
    expect(save).toHaveBeenCalledTimes(1);
    finish(true);
    await settle();
    expect(store.deletedUpto).toBe(3);
    // 4 and 5 count towards the next one.
    compactor.stored(6, 1);
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("deletes nothing when another server has the document", async () => {
    const { compactor, save, drop, logged } = setup({ compactRows: 1 });
    save.mockResolvedValueOnce(false);
    compactor.stored(1, 1);
    await settle();
    expect(drop).not.toHaveBeenCalled();
    drop.mockResolvedValueOnce({ kind: "refused" });
    compactor.stored(2, 1);
    await settle();
    expect(logged).toEqual([]);
  });

  it("stores nothing if the encoding lost a deletion, or doesn't decode", async () => {
    // Taken before the deletion: the state vector is the same, so only a full comparison notices.
    const stale = new Y.Doc();
    stale.getText("t").insert(0, "abc");
    const early = Y.encodeStateAsUpdate(stale);
    const vector = Y.encodeStateVector(stale);
    stale.getText("t").delete(0, 1);
    expect(Y.encodeStateVector(stale)).toEqual(vector);
    for (const bad of [early, new Uint8Array([9, 9, 9])]) {
      const { compactor, save, logged } = setup({ doc: stale, compactRows: 1, encode: () => bad });
      compactor.stored(1, 1);
      compactor.stored(2, 1);
      await settle();
      expect(save).not.toHaveBeenCalled();
      expect(logged).toEqual([
        { msg: "room.snapshot_invalid", fields: { docId: "d", seq: 2, stage: "encoded" } },
      ]);
    }
  });

  it("notices if the encoding lost an edit that Yjs is holding back", async () => {
    const source = new Y.Doc();
    source.getText("t").insert(0, "a");
    const vector = Y.encodeStateVector(source);
    source.getText("t").insert(1, "b");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source, vector));
    expect(doc.store.pendingStructs).not.toBeNull();
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const bad = setup({ doc, compactRows: 1, encode: () => empty });
    bad.compactor.stored(1, 1);
    const good = setup({ doc, compactRows: 1 });
    good.compactor.stored(1, 1);
    await settle();
    expect(bad.save).not.toHaveBeenCalled();
    expect(good.store.deletedUpto).toBe(1);
  });

  it("logs a mismatch as an error and waits before trying again", async () => {
    const { compactor, save, drop, logged } = setup({ compactRows: 1 });
    drop.mockResolvedValueOnce({ kind: "mismatch" });
    compactor.stored(1, 1);
    await settle();
    expect(logged).toEqual([
      { msg: "room.snapshot_invalid", fields: { docId: "d", seq: 1, stage: "stored" } },
    ]);
    compactor.stored(2, 1);
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COMPACT_RETRY_MS);
    compactor.stored(3, 1);
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("survives a storage failure, logs no contents, and waits before trying again", async () => {
    const { compactor, save, logged, store } = setup({ compactRows: 1 });
    save.mockRejectedValueOnce(Object.assign(new Error("secret-text"), { code: "57P01" }));
    compactor.stored(1, 1);
    await settle();
    expect(logged).toEqual([
      { msg: "room.compaction_failed", fields: { docId: "d", seq: 1, error: "57P01" } },
    ]);
    compactor.stored(2, 1);
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COMPACT_RETRY_MS);
    compactor.stored(3, 1);
    await settle();
    expect(store.deletedUpto).toBe(3);
  });

  it("doesn't start, or go on to delete, once the room has stopped", async () => {
    const before = setup({ compactRows: 1 });
    before.compactor.stored(1, 1);
    before.compactor.stop();
    await settle();
    expect(before.save).not.toHaveBeenCalled();
    const during = setup({ compactRows: 1 });
    during.save.mockImplementationOnce(async () => {
      during.compactor.stop();
      return true;
    });
    during.compactor.stored(1, 1);
    await settle();
    expect(during.save).toHaveBeenCalledTimes(1);
    expect(during.drop).not.toHaveBeenCalled();
  });

  it("does one room at a time", async () => {
    const queue = new CompactionQueue();
    const [a, b] = [setup({ queue, compactRows: 1 }), setup({ queue, compactRows: 1 })];
    let finish: (saved: boolean) => void = () => undefined;
    a.save.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    a.compactor.stored(1, 1);
    b.compactor.stored(1, 1);
    await settle();
    expect(b.save).not.toHaveBeenCalled();
    finish(true);
    await settle();
    expect(b.save).toHaveBeenCalledTimes(1);
  });
});
