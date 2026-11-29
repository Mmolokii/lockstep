import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { parseMessage, syncAcrossTabs, type TabSync, type TabSyncOptions } from "./tab-sync.ts";

let counter = 0;
const channelName = () => `tab-sync-test-${++counter}-${Date.now()}`;

const open: TabSync[] = [];
function tab(name: string, text = "", options: TabSyncOptions = {}) {
  const doc = new Y.Doc();
  if (text) doc.getText("content").insert(0, text);
  const sync = syncAcrossTabs(doc, name, options);
  open.push(sync);
  return { doc, text: doc.getText("content"), sync };
}

/** Waits for a condition that depends on BroadcastChannel delivery (asynchronous). */
async function until(condition: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  vi.restoreAllMocks();
});

describe("syncAcrossTabs", () => {
  it("delivers a live edit to the other tab", async () => {
    const name = channelName();
    const a = tab(name);
    const b = tab(name);
    a.text.insert(0, "hello");
    await until(() => b.text.toString() === "hello");
  });

  it("brings a tab that opens later up to date", async () => {
    const name = channelName();
    tab(name, "existing work");
    const late = tab(name);
    late.sync.announce();
    await until(() => late.text.toString() === "existing work");
  });

  it("exchanges edits both ways when a tab joins with its own changes", async () => {
    const name = channelName();
    const a = tab(name, "from a ");
    const b = tab(name, "from b ");
    b.sync.announce();
    await until(() => a.text.toString() === b.text.toString() && a.text.length === 14);
    expect(a.text.toString()).toContain("from a ");
    expect(a.text.toString()).toContain("from b ");
  });

  it("never re-broadcasts an update it received (no echo)", async () => {
    const name = channelName();
    const a = tab(name);
    const b = tab(name);
    const posted = vi.spyOn(BroadcastChannel.prototype, "postMessage");
    a.text.insert(0, "x");
    await until(() => b.text.toString() === "x");
    await settle();
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed messages and bytes Yjs can't apply", async () => {
    const name = channelName();
    const b = tab(name, "intact");
    const rogue = new BroadcastChannel(name);
    rogue.postMessage("not an object");
    rogue.postMessage({ t: "update", u: [1, 2, 3] });
    rogue.postMessage({ t: "update", u: new Uint8Array([255, 255, 255, 255]) });
    rogue.postMessage({ t: "sync", u: new Uint8Array([255, 1]), sv: new Uint8Array([0]) });
    await settle();
    rogue.close();
    expect(b.text.toString()).toBe("intact");
  });

  it("stops sending and receiving once closed", async () => {
    const name = channelName();
    const a = tab(name);
    const b = tab(name);
    b.sync.close();
    a.text.insert(0, "after close");
    b.text.insert(0, "local only");
    await settle();
    expect(b.text.toString()).toBe("local only");
    expect(a.text.toString()).toBe("after close");
  });
});

describe("closing before announcing", () => {
  it("doesn't throw when announce runs after close (destroyed before IndexedDB loaded)", () => {
    const { sync } = tab(channelName());
    sync.close();
    expect(() => sync.announce()).not.toThrow();
  });
});

describe("parseMessage", () => {
  const bytes = new Uint8Array([0]);
  it.each([
    [{ t: "update", u: bytes }, "update"],
    [{ t: "hello", sv: bytes }, "hello"],
    [{ t: "sync", u: bytes, sv: bytes }, "sync"],
  ])("accepts %o", (message, type) => {
    expect(parseMessage(message)?.t).toBe(type);
  });

  it.each([
    null,
    "update",
    42,
    {},
    { t: "update" },
    { t: "update", u: [0] },
    { t: "hello", u: bytes },
    { t: "sync", u: bytes },
    { t: "other", u: bytes },
  ])("rejects %o", (message) => {
    expect(parseMessage(message)).toBeNull();
  });
});

/**
 * #132. The 12 updates one replica received in the session pinned in
 * packages/crdt-lab/src/yjs-out-of-order.test.ts (#131), in the order it
 * received them, plus the converged state. Applied in this order, Yjs 13.6.33
 * leaves three of them pending forever. The root type is "t".
 */
const STALL_UPDATES = [
  "AQEBAUQBAAFhAA==",
  "AQEBAkQBAQFhAA==",
  "AQEBAAQBAXQBYQA=",
  "AQEDA8QDAgUAAWEA",
  "AQEBBEQBAwFhAA==",
  "AQEFAEQDAQFhAA==",
  "AQEDAAQBAXQBYQA=",
  "AQEBA0QBAgFhAA==",
  "AAEBAQQB",
  "AAEDAQIB",
  "AQEDAUQDAAFhAA==",
  "AQEDAkQFAAFhAA==",
].map((b) => new Uint8Array(Buffer.from(b, "base64")));
const STALL_FULL_STATE = new Uint8Array(
  Buffer.from(
    "AwEFAEQDAQFhBAMABAEBdAFhRAMAAWFBBQABxAMCBQABYQUBAAQBAXQBYUQBAAFhRAEBAWFEAQIBYUEBAwECAwECAQEBBAE=",
    "base64",
  ),
);
const STALL_TEXT = "aaaaaaaa";

const pendingIn = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

/** Posts the stalled sequence from a channel the test controls, as other tabs would. */
function sendStalledSequence(name: string) {
  const sender = new BroadcastChannel(name);
  for (const u of STALL_UPDATES) sender.postMessage({ t: "update", u });
  return sender;
}

/** Records every message on the channel. */
function listen(name: string) {
  const listener = new BroadcastChannel(name);
  const seen: string[] = [];
  listener.onmessage = (e: MessageEvent<{ t: string }>) => seen.push(e.data.t);
  return { seen, close: () => listener.close() };
}

describe("repairing out-of-order stalls (#132)", () => {
  it("the fixture really stalls: a lone tab ends behind with updates pending", async () => {
    const name = channelName();
    const stuck = tab(name, "", { repairDelayMs: 10 });
    const sender = sendStalledSequence(name);
    await settle();
    sender.close();
    expect(stuck.doc.getText("t").toString()).toBe("aaaaaa");
    expect(pendingIn(stuck.doc)).toBe(true);
  });

  it("a stalled tab asks for a repair and converges without a reload", async () => {
    const name = channelName();
    // A tab that already has everything (it would also stall on this order if it hadn't).
    const peerDoc = new Y.Doc();
    Y.applyUpdate(peerDoc, STALL_FULL_STATE);
    open.push(syncAcrossTabs(peerDoc, name));
    const stuck = tab(name, "", { repairDelayMs: 20 });
    const traffic = listen(name);
    const sender = sendStalledSequence(name);

    await until(() => stuck.doc.getText("t").toString() === STALL_TEXT);
    expect(pendingIn(stuck.doc)).toBe(false);
    expect(traffic.seen).toContain("hello");
    expect(traffic.seen).toContain("sync");
    sender.close();
    traffic.close();
  });

  it("tabs in sync send nothing beyond their edits", async () => {
    const name = channelName();
    const a = tab(name, "", { repairDelayMs: 10 });
    const b = tab(name, "", { repairDelayMs: 10 });
    const traffic = listen(name);
    a.text.insert(0, "one ");
    b.text.insert(0, "two ");
    await until(() => a.text.toString() === b.text.toString() && a.text.length === 8);
    await new Promise((r) => setTimeout(r, 100)); // ten repair delays
    expect(traffic.seen).toEqual(["update", "update"]);
    traffic.close();
  });

  it("retries with a doubling delay while updates stay pending, and stops once closed", async () => {
    const name = channelName();
    const stuck = tab(name, "", { repairDelayMs: 10, maxRepairDelayMs: 40 });
    const sender = sendStalledSequence(name);
    await until(() => pendingIn(stuck.doc));
    sender.close();
    const hellos: number[] = [];
    const spy = vi.spyOn(BroadcastChannel.prototype, "postMessage").mockImplementation((m) => {
      if ((m as { t: string }).t === "hello") hellos.push(Date.now());
    });
    // Delays 10, 20, 40, 40… → at least 4 hellos in 200 ms, nowhere near one per 10 ms.
    await new Promise((r) => setTimeout(r, 200));
    expect(hellos.length).toBeGreaterThanOrEqual(4);
    expect(hellos.length).toBeLessThanOrEqual(8);
    stuck.sync.close();
    const count = hellos.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(hellos.length).toBe(count);
    spy.mockRestore();
  });

  it("asks for nothing when pending updates resolve on their own", async () => {
    // Client 1's second edit arrives before its first: pending until the first arrives.
    const name = channelName();
    const t = tab(name, "", { repairDelayMs: 30 });
    const sender = new BroadcastChannel(name);
    const hellos = vi.spyOn(BroadcastChannel.prototype, "postMessage");
    const [clock1, , clock0] = STALL_UPDATES as [Uint8Array, Uint8Array, Uint8Array];
    expect(Y.decodeUpdate(clock1).structs[0]?.id).toEqual({ client: 1, clock: 1 });
    expect(Y.decodeUpdate(clock0).structs[0]?.id).toEqual({ client: 1, clock: 0 });
    sender.postMessage({ t: "update", u: clock1 });
    await until(() => pendingIn(t.doc));
    sender.postMessage({ t: "update", u: clock0 });
    await until(() => !pendingIn(t.doc));
    await new Promise((r) => setTimeout(r, 60)); // past the repair delay
    expect(t.doc.getText("t").length).toBe(2);
    expect(hellos.mock.calls.filter(([m]) => (m as { t: string }).t === "hello")).toEqual([]);
    sender.close();
  });
});
