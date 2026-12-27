import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { silentLogger } from "./log.ts";
import { type Room, type RoomMember, RoomRegistry } from "./room.ts";
import { HeldStore } from "./testing/held-store.ts";

const DOC = "d";
const CLIENTS = 3;
const editor = (): RoomMember => ({ deliver: () => undefined, evict: () => undefined });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const step = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      client: fc.nat(CLIENTS - 1),
      at: fc.nat(1000),
      text: fc.string({ minLength: 1, maxLength: 8 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("delete" as const),
      client: fc.nat(CLIENTS - 1),
      at: fc.nat(1000),
      length: fc.integer({ min: 1, max: 6 }),
    }),
  },
  /** Deliver a client's waiting updates, newest first if `reversed`, so Yjs has to hold some back. */
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("deliver" as const),
      client: fc.nat(CLIENTS - 1),
      reversed: fc.boolean(),
    }),
  },
  /** The client catches up with the server, so later edits build on other people's. */
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("receive" as const), client: fc.nat(CLIENTS - 1) }),
  },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("save" as const) }) },
  /** Postgres goes away, or comes back. */
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("outage" as const), down: fc.boolean() }),
  },
);
/** What an outage logs. Anything else is a problem. */
const OUTAGE = new Set(["room.write_failed", "room.buffer_dropped"]);

function expectSame(a: Y.Doc, b: Y.Doc): void {
  expect(a.getText("content").toString()).toBe(b.getText("content").toString());
  // The state vector and every deletion, not only the visible text.
  expect(Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b))).toBe(true);
}

describe("loading", () => {
  it("gives back the document that was in memory, for any edits, batches, delivery order, compactions and outages", async () => {
    let compacted = 0;
    let recovered = 0;
    let dropped = 0;
    const problems: string[] = [];
    let heldBack = 0;
    let manyRows = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 10, maxLength: 80 }),
        fc.nat(),
        fc.constantFrom(1, 3, 1e9),
        fc.constantFrom(1, 100, 1e6),
        async (steps, cut, compactRows, maxUnsavedBytes) => {
          const log = {
            ...silentLogger,
            info: (msg: string) => {
              if (msg === "room.compacted") compacted += 1;
              if (msg === "room.write_recovered") recovered += 1;
            },
            warn: (msg: string) => {
              if (msg === "room.buffer_dropped") dropped += 1;
              if (!OUTAGE.has(msg)) problems.push(msg);
            },
            error: (msg: string) => void problems.push(msg),
          };
          const store = new HeldStore();
          store.auto = true;
          const registry = () =>
            new RoomRegistry(1_000_000, {
              store,
              flushIntervalMs: 500,
              flushMaxBytes: 200,
              maxUnsavedBytes,
              compactRows,
              compactBytes: 1e9,
              roomIdleMs: 1e9,
              log,
            });
          const before: Room = await registry().open(DOC);
          const clients = Array.from({ length: CLIENTS }, () => {
            const doc = new Y.Doc();
            const waiting: Uint8Array[] = [];
            const remote = Symbol();
            doc.on(
              "update",
              (u: Uint8Array, origin: unknown) => origin !== remote && waiting.push(u),
            );
            return { doc, waiting, remote, text: doc.getText("content") };
          });
          for (const s of steps) {
            if (s.kind === "save") {
              await vi.advanceTimersByTimeAsync(500);
              continue;
            }
            if (s.kind === "outage") {
              store.down = s.down;
              continue;
            }
            const c = clients[s.client] as (typeof clients)[number];
            if (s.kind === "insert") c.text.insert(s.at % (c.text.length + 1), s.text);
            else if (s.kind === "delete") {
              const at = s.at % (c.text.length + 1);
              c.text.delete(at, Math.min(s.length, c.text.length - at));
            } else if (s.kind === "receive") {
              Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(before.doc), c.remote);
            } else {
              const updates = c.waiting.splice(0);
              if (s.reversed) updates.reverse();
              for (const u of updates) before.apply(u, editor());
            }
          }
          // Lose the oldest waiting update of the first client: what follows it depends on it.
          const lost = clients[0]?.waiting.shift();
          for (const c of clients) for (const u of c.waiting) before.apply(u, editor());
          store.down = false;
          // The longest pause between attempts, then the usual interval.
          await vi.advanceTimersByTimeAsync(10_500);
          expect(before.unsaved).toBe(false);
          if (before.doc.store.pendingStructs !== null) heldBack += 1;
          if (store.committed.length > 2) manyRows += 1;

          const after = await registry().open(DOC);
          expectSame(after.doc, before.doc);
          expect(after).not.toBe(before);

          if (store.deletedUpto === 0) {
            // The same with a snapshot in place of the first rows.
            const upto = cut % (store.committed.length + 1);
            const state = Y.mergeUpdates([
              Y.encodeStateAsUpdate(new Y.Doc()),
              ...store.committed.slice(0, upto),
            ]);
            store.snapshot = { uptoSeq: upto, state };
            expectSame((await registry().open(DOC)).doc, before.doc);
          }

          // What Yjs was holding back came through too: the lost update completes both.
          if (lost !== undefined) {
            Y.applyUpdate(before.doc, lost);
            Y.applyUpdate(after.doc, lost);
            expectSame(after.doc, before.doc);
          }
        },
      ),
      { numRuns: 300 },
    );
    // The runs really did reach the interesting cases.
    expect(heldBack).toBeGreaterThan(5);
    expect(manyRows).toBeGreaterThan(20);
    expect(compacted).toBeGreaterThan(50);
    expect(recovered).toBeGreaterThan(20);
    expect(dropped).toBeGreaterThan(20);
    expect(problems).toEqual([]);
  }, 30_000);
});
