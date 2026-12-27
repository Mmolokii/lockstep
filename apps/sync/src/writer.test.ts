import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { silentLogger } from "./log.ts";
import { HeldStore } from "./testing/held-store.ts";
import { RoomWriter, type WriterOptions, writeRetryDelay } from "./writer.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

function setup(options: Partial<WriterOptions> = {}) {
  const store = new HeldStore();
  const doc = new Y.Doc();
  const commits: number[] = [];
  const lost: string[] = [];
  const logged: { msg: string; fields: unknown }[] = [];
  const record = (msg: string, fields?: object) => void logged.push({ msg, fields });
  const writer = new RoomWriter({
    docId: "d",
    doc,
    store,
    epoch: 7,
    flushIntervalMs: 500,
    flushMaxBytes: 1000,
    log: { ...silentLogger, warn: record, info: record },
    onCommit: (batch, seq) => {
      expect(seq).toBe(store.committed.length);
      commits.push(batch);
    },
    onLost: (reason) => lost.push(reason),
    random: () => 1,
    ...options,
  });
  doc.on("update", (update: Uint8Array) => writer.add(update));
  const type = (text: string) => doc.getText("t").insert(0, text);
  return { store, doc, writer, commits, lost, logged, type };
}

/** The text in a document rebuilt from stored updates only. */
function rebuilt(updates: readonly Uint8Array[]): string {
  const doc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(doc, u);
  return doc.getText("t").toString();
}

describe("RoomWriter", () => {
  it("writes one batch per interval, and nothing while idle", async () => {
    const { store, commits, type, writer } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(400);
    type("b");
    await vi.advanceTimersByTimeAsync(99);
    expect(store.held).toHaveLength(0);
    expect([writer.newest, writer.stored]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.only.epoch).toBe(7);
    await store.only.commit();
    expect(commits).toEqual([1]);
    expect([writer.newest, writer.stored]).toEqual([1, 1]);
    expect(rebuilt(store.committed)).toBe("ba");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.committed).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("writes at once when enough bytes are waiting", async () => {
    const { store, type } = setup({ flushMaxBytes: 200 });
    type("x".repeat(300));
    await settle();
    expect(rebuilt([store.only.update])).toBe("x".repeat(300));
  });

  it("never has two writes in progress, and starts the next as soon as it's overdue", async () => {
    const { store, commits, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    const first = store.only;
    type("b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.only).toBe(first);
    await first.commit();
    expect(commits).toEqual([1]);
    await settle();
    await store.only.commit();
    expect(commits).toEqual([1, 2]);
    expect(rebuilt(store.committed)).toBe("ba");
  });

  it("keeps waiting for the interval if the next batch isn't due when a write ends", async () => {
    const { store, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    type("b");
    await store.only.commit();
    await vi.advanceTimersByTimeAsync(499);
    expect(store.held).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.held).toHaveLength(1);
  });

  it("reports the state vector from when the batch was cut, not from after the write", async () => {
    const { store, doc, writer, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    const cut = Y.encodeStateVector(doc);
    type("b");
    await store.only.commit();
    expect(writer.storedVector).toEqual(cut);
    expect(writer.storedVector).not.toEqual(Y.encodeStateVector(doc));
  });

  it("retries a failed write with backoff, and logs no contents", async () => {
    const { store, commits, logged, type } = setup();
    type("secret-text");
    await vi.advanceTimersByTimeAsync(500);
    await store.only.fail(Object.assign(new Error("secret-text"), { code: "ECONNREFUSED" }));
    await vi.advanceTimersByTimeAsync(249);
    expect(store.held).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await store.only.fail();
    await vi.advanceTimersByTimeAsync(500);
    await store.only.commit();
    expect(commits).toEqual([1]);
    expect(logged.map((l) => l.msg)).toEqual([
      "room.write_failed",
      "room.write_failed",
      "room.write_recovered",
    ]);
    expect(logged[0]?.fields).toMatchObject({ attempt: 1, error: "ECONNREFUSED" });
    expect(JSON.stringify(logged)).not.toContain("secret-text");
  });

  it.each(["superseded", "deleted"] as const)("stops for good when %s", async (kind) => {
    const { store, commits, lost, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    type("b");
    await store.only.refuse(kind);
    type("c");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lost).toEqual([kind]);
    expect(commits).toEqual([]);
    expect(store.held).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("saves at once when asked, and resolves after the commit is announced", async () => {
    const { store, writer, commits, type } = setup();
    await writer.save();
    type("a");
    let saved = false;
    const saving = writer.save().then(() => {
      saved = true;
      expect(commits).toEqual([1]);
    });
    await settle();
    expect(saved).toBe(false);
    await store.only.commit();
    await saving;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("saves what is waiting behind a write in progress, but not what comes later", async () => {
    const { store, writer, commits, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    type("b");
    let saved = false;
    void writer.save().then(() => {
      saved = true;
    });
    await store.only.commit();
    await settle();
    expect(saved).toBe(false);
    type("c");
    await store.only.commit();
    await settle();
    expect(saved).toBe(true);
    expect(commits).toEqual([1, 2]);
    expect(writer.newest).toBe(3);
  });

  it("cuts short the pause after a failed write when asked to save", async () => {
    const { store, writer, commits, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(500);
    await store.only.fail();
    const saving = writer.save();
    await settle();
    await store.only.commit();
    await saving;
    expect(commits).toEqual([1]);
  });

  it("resolves a save that can't happen, because the writer stopped or lost the document", async () => {
    const stopped = setup();
    stopped.type("a");
    const first = stopped.writer.save();
    stopped.writer.stop();
    await first;
    await stopped.writer.save();
    expect(stopped.writer.newest).toBeGreaterThan(stopped.writer.stored);
    const lost = setup();
    lost.type("a");
    const second = lost.writer.save();
    await settle();
    await lost.store.only.refuse("superseded");
    await second;
  });

  it("stops while waiting, writing or retrying, and leaves no timer", async () => {
    for (const phase of ["waiting", "writing", "retrying"]) {
      const { store, writer, commits, type } = setup();
      type("a");
      if (phase !== "waiting") await vi.advanceTimersByTimeAsync(500);
      if (phase === "retrying") await store.only.fail();
      writer.stop();
      if (phase === "writing") await store.only.commit();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(commits).toEqual([]);
      expect(store.held).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe("writeRetryDelay", () => {
  it("doubles up to a cap, with full jitter", () => {
    expect([0, 1, 2, 5, 6, 50].map((n) => writeRetryDelay(n, () => 1))).toEqual([
      250, 500, 1000, 8000, 10_000, 10_000,
    ]);
    expect(writeRetryDelay(3, () => 0)).toBe(0);
  });
});
