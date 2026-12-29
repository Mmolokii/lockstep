// A real sync server that kills itself at a chosen point of its first compaction.
// Run as its own process by storage.integration.test.ts: SIGKILL, so nothing is
// cleaned up, as in a crash or an out-of-memory kill.
import { createPostgresStore, type DocumentStore } from "@lockstep/db/store";
import { startSyncServer } from "../server.ts";
import { createTokenVerifier, parsePublicKeys } from "../tokens.ts";

export const CRASH_POINTS = [
  "before-snapshot",
  "during-snapshot",
  "after-snapshot",
  "during-delete",
  "after-delete",
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

function crash(): Promise<never> {
  process.kill(process.pid, "SIGKILL");
  return new Promise(() => undefined);
}

/** Crashes before `run`, once its query is on its way, or after it has finished. */
async function around<T>(step: "snapshot" | "delete", at: string, run: () => Promise<T>) {
  if (at === `before-${step}`) return crash();
  const result = run();
  if (at === `during-${step}`) {
    // Long enough for the query to leave this process, too short to wait for the answer.
    await new Promise((resolve) => setImmediate(resolve));
    return crash();
  }
  const value = await result;
  return at === `after-${step}` ? crash() : value;
}

if (process.env.CRASH_AT !== undefined) {
  const { CRASH_AT: at, DATABASE_URL, ROOM_TOKEN_PUBLIC_KEYS } = process.env;
  const real = createPostgresStore({ connectionString: DATABASE_URL as string });
  const store: DocumentStore = {
    load: real.load,
    append: real.append,
    endedGrants: real.endedGrants,
    saveSnapshot: (...args) => around("snapshot", at, () => real.saveSnapshot(...args)),
    deleteCovered: (...args) => around("delete", at, () => real.deleteCovered(...args)),
  };
  const server = await startSyncServer({
    port: 0,
    verifier: createTokenVerifier(parsePublicKeys(ROOM_TOKEN_PUBLIC_KEYS as string)),
    store,
    flushIntervalMs: 5,
    compactRows: 5,
  });
  console.log(JSON.stringify({ msg: "listening", port: server.port }));
}
