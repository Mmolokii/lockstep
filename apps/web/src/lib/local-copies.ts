import { storageName } from "./storage-name.ts";

/**
 * Shared documents leave a copy in this browser. Signing out deletes them, so
 * the next person at the computer can't read them (RFC 0003). The plain
 * /scratch document stays: it was never part of an account, and this browser
 * holds the only copy.
 */

const ROOMS = storageName("room:");
const UNSAVED = "lockstep:unsaved:";
const CHANNEL = "lockstep:session";
/** How long to wait for other tabs to let go of a document before giving up on it. */
const DELETE_TIMEOUT_MS = 5_000;

export const roomCopyName = (docId: string) => `room:${docId}`;

/**
 * Notes whether this browser may hold edits the server doesn't have. Set when
 * a room opens, and cleared only by "Synced".
 */
export function noteUnsaved(docId: string, unsaved: boolean): void {
  if (unsaved) localStorage.setItem(UNSAVED + docId, "1");
  else localStorage.removeItem(UNSAVED + docId);
}

/** How many documents may have edits that signing out would lose. */
export function countUnsaved(): number {
  return Object.keys(localStorage).filter((key) => key.startsWith(UNSAVED)).length;
}

/** Calls `leave` when another tab signs out. Returns a function that stops listening. */
export function onSignedOut(leave: () => void): () => void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = leave;
  return () => channel.close();
}

/** Makes other tabs leave their documents, then deletes every copy. False if one is still there. */
export async function deleteRoomCopies(timeoutMs = DELETE_TIMEOUT_MS): Promise<boolean> {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage("signed-out");
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name?.startsWith(ROOMS) ? [name] : [],
  );
  const results = await Promise.all(names.map((name) => deleteDatabase(name, timeoutMs)));
  channel.close();
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(UNSAVED)) localStorage.removeItem(key);
  }
  return results.every(Boolean);
}

function deleteDatabase(name: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // y-indexeddb lets go when asked. If something else has it open, the request
    // waits, and goes through once that closes.
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const request = indexedDB.deleteDatabase(name);
    const finish = (deleted: boolean) => {
      clearTimeout(timer);
      resolve(deleted);
    };
    request.onsuccess = () => finish(true);
    request.onerror = () => finish(false);
  });
}
