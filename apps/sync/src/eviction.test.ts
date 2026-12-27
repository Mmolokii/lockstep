import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { silentLogger } from "./log.ts";
import { type RoomMember, RoomRegistry } from "./room.ts";
import { HeldStore } from "./testing/held-store.ts";

const IDLE = 10_000;
let store: HeldStore;
let evicted: string[];
let rooms: RoomRegistry;
beforeEach(() => {
  vi.useFakeTimers();
  store = new HeldStore();
  evicted = [];
  rooms = new RoomRegistry(1_000_000, {
    store,
    flushIntervalMs: 500,
    flushMaxBytes: 1e6,
    maxUnsavedBytes: 1e6,
    compactRows: 1e6,
    compactBytes: 1e9,
    roomIdleMs: IDLE,
    log: {
      ...silentLogger,
      info: (msg, fields) => void (msg === "room.evicted" && evicted.push(String(fields?.docId))),
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const member = (): RoomMember => ({ deliver: () => undefined, evict: () => undefined });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function insert(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

describe("idle eviction", () => {
  it("frees a room once nobody has been in it for the idle time, and loads it back", async () => {
    store.auto = true;
    const [a, b] = [member(), member()];
    const room = await rooms.open("d");
    room.join(a);
    room.join(b);
    room.apply(insert("kept"), a);
    room.leave(a);
    await pass(IDLE * 2);
    expect(rooms.count).toBe(1);
    room.leave(b);
    await pass(IDLE - 1);
    expect(rooms.count).toBe(1);
    await pass(1);
    expect(rooms.count).toBe(0);
    expect(evicted).toEqual(["d"]);
    expect(vi.getTimerCount()).toBe(0);
    const again = await rooms.open("d");
    expect(again).not.toBe(room);
    expect(again.doc.getText("t").toString()).toBe("kept");
  });

  it("starts the wait again each time someone comes back", async () => {
    const room = await rooms.open("d");
    for (let i = 0; i < 3; i++) {
      const a = member();
      room.join(a);
      await pass(IDLE * 2);
      room.leave(a);
      await pass(IDLE - 1);
    }
    expect(rooms.count).toBe(1);
    await pass(1);
    expect(rooms.count).toBe(0);
  });

  it("frees a room nobody ever joined, because they gave up while it loaded", async () => {
    await rooms.open("d");
    await pass(IDLE);
    expect(rooms.count).toBe(0);
  });

  it("keeps a room that can't be saved, and frees it once it is", async () => {
    const a = member();
    const room = await rooms.open("d");
    room.join(a);
    room.apply(insert("one"), a);
    await pass(500);
    const write = store.only;
    room.apply(insert("two"), a);
    room.leave(a);
    await pass(IDLE * 5);
    expect(rooms.count).toBe(1);
    await write.commit();
    // The second batch isn't stored yet.
    expect(rooms.count).toBe(1);
    await store.only.commit();
    expect(rooms.count).toBe(0);
    expect(store.committed).toHaveLength(2);
  });

  it("stays if someone comes back while it waits to be saved", async () => {
    const [a, b] = [member(), member()];
    const room = await rooms.open("d");
    room.join(a);
    room.apply(insert("one"), a);
    room.leave(a);
    await pass(IDLE);
    room.join(b);
    await store.only.commit();
    await pass(IDLE * 2);
    expect(rooms.get("d")).toBe(room);
    room.leave(b);
    await pass(IDLE);
    expect(rooms.count).toBe(0);
  });

  it("saves at once if the idle time is shorter than the flush interval", async () => {
    store.auto = true;
    rooms = new RoomRegistry(1e6, {
      store,
      flushIntervalMs: 60_000,
      flushMaxBytes: 1e6,
      maxUnsavedBytes: 1e6,
      compactRows: 1e6,
      compactBytes: 1e9,
      roomIdleMs: 100,
    });
    const a = member();
    const room = await rooms.open("d");
    room.join(a);
    room.apply(insert("x"), a);
    room.leave(a);
    await pass(100);
    expect(store.committed).toHaveLength(1);
    expect(rooms.count).toBe(0);
  });

  it("never frees a room that lives only in memory", async () => {
    rooms = new RoomRegistry(1e6);
    const a = member();
    const room = await rooms.open("d");
    room.join(a);
    room.leave(a);
    await pass(IDLE * 1000);
    expect(rooms.get("d")).toBe(room);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when the server stops, even for a load still running", async () => {
    const a = member();
    const room = await rooms.open("d");
    room.join(a);
    let release: () => void = () => undefined;
    store.loadGate = new Promise((resolve) => {
      release = resolve;
    });
    const loading = rooms.open("e");
    rooms.stop();
    // Sockets report their close after the server has stopped.
    room.leave(a);
    release();
    await loading;
    expect(vi.getTimerCount()).toBe(0);
  });
});
