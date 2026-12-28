import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countUnsaved,
  deleteRoomCopies,
  noteUnsaved,
  onSignedOut,
  roomCopyName,
} from "./local-copies.ts";
import { type LocalDoc, openLocalDoc } from "./local-doc.ts";

const names = async () => (await indexedDB.databases()).map((d) => d.name).sort();
const opened: LocalDoc[] = [];
async function open(name: string, text = "x") {
  const local = openLocalDoc(name);
  opened.push(local);
  await local.whenLoaded;
  local.text.insert(0, text);
  return local;
}

beforeEach(() => localStorage.clear());
afterEach(async () => {
  await Promise.all(opened.splice(0).map((d) => d.destroy()));
  for (const name of await names()) indexedDB.deleteDatabase(name as string);
});

describe("unsaved edits", () => {
  it("counts each document once, until it's saved", () => {
    localStorage.setItem("unrelated", "1");
    noteUnsaved("a", true);
    noteUnsaved("a", true);
    noteUnsaved("b", true);
    expect(countUnsaved()).toBe(2);
    noteUnsaved("a", false);
    expect(countUnsaved()).toBe(1);
  });
});

describe("deleteRoomCopies", () => {
  it("deletes shared documents and keeps the one that lives only here", async () => {
    for (const name of [roomCopyName("a"), roomCopyName("b"), "scratch"]) {
      await (await open(name, "text")).destroy();
    }
    noteUnsaved("a", true);
    expect(await deleteRoomCopies()).toBe(true);
    expect(await names()).toEqual(["lockstep:scratch"]);
    expect(countUnsaved()).toBe(0);
    expect((await open("scratch", "")).text.toString()).toBe("text");
    expect((await open(roomCopyName("a"), "")).text.toString()).toBe("");
  });

  it("waits for another tab to leave the document", async () => {
    const other = await open(roomCopyName("a"));
    const leave = vi.fn(() => void other.destroy());
    const stop = onSignedOut(leave);
    expect(await deleteRoomCopies()).toBe(true);
    stop();
    expect(leave).toHaveBeenCalledOnce();
    expect(await names()).toEqual([]);
  });

  it("says so when something doesn't let go", async () => {
    await (await open(roomCopyName("a"))).destroy();
    const request = indexedDB.open(`lockstep:${roomCopyName("a")}`);
    await new Promise((resolve) => {
      request.onsuccess = resolve;
    });
    expect(await deleteRoomCopies(50)).toBe(false);
    request.result.close();
  });
});
