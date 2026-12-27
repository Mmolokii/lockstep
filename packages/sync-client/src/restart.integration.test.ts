import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { migrateDatabase } from "@lockstep/db";
import { createPostgresStore, type PostgresStore } from "@lockstep/db/store";
import { createTestDatabase, type TestDatabase } from "@lockstep/db/testing";
import { generateKeyPair, tokenFor } from "@lockstep/sync/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { SyncClient, type SyncState } from "./client.ts";

/**
 * The server process goes away while people are typing, and a new one takes
 * its place. First without storage (#48), so everything the new one ends up
 * with came back from the clients. Then with Postgres (#66), where a crash
 * comes before the latest edits were saved. The second part needs `pnpm infra:up`.
 */
let docId: string;
beforeEach(() => {
  docId = randomUUID();
});
const SYNC_DIR = fileURLToPath(new URL("../../../apps/sync", import.meta.url));
const keys = generateKeyPair();

const servers: ChildProcess[] = [];
const people: Person[] = [];
afterEach(async () => {
  for (const p of people.splice(0)) p.leave();
  for (const s of servers.splice(0)) await stop(s, "SIGKILL");
});

type Storage =
  | { SYNC_STORAGE: "memory" }
  | { DATABASE_URL: string; SYNC_FLUSH_INTERVAL_MS: string };

async function start(
  port: number,
  // An empty server on purpose: everything must come back from the clients.
  storage: Storage = { SYNC_STORAGE: "memory" },
): Promise<{ process: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: SYNC_DIR,
    env: {
      PATH: process.env.PATH,
      SYNC_PORT: String(port),
      SYNC_METRICS_PORT: "0",
      ROOM_TOKEN_PUBLIC_KEYS: keys.env,
      ...storage,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  servers.push(child);
  const listening = await new Promise<number>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`the server exited with ${code}`)));
    // Reading every line keeps the pipe drained for the life of the process.
    createInterface({ input: child.stdout }).on("line", (line) => {
      const entry = JSON.parse(line) as { msg: string; port: number };
      if (entry.msg === "listening") resolve(entry.port);
    });
  });
  return { process: child, port: listening };
}

async function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
}

/** Someone with a document, a connection, and a habit of typing without stopping. */
class Person {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText("content");
  /** This person's words that are still there, and the ones they erased. */
  readonly typed: string[] = [];
  readonly erased: string[] = [];
  private count = 0;
  readonly states: SyncState[] = [];
  readonly sync: SyncClient;
  private readonly name: string;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(name: string, port: number) {
    this.name = name;
    this.sync = new SyncClient({
      url: `ws://127.0.0.1:${port}`,
      docId,
      doc: this.doc,
      token: () => tokenFor(keys, docId, "editor", { sub: name }),
      reconnect: { baseMs: 50, capMs: 200, restartJitterMs: 50 },
    });
    this.sync.subscribe((s) => this.states.push(s));
    this.sync.connect();
    people.push(this);
  }

  type(): string {
    const word = `${this.name}${this.count++} `;
    this.text.insert(0, word);
    this.typed.push(word);
    return word;
  }

  /** Deletes one of this person's own words, which must then stay deleted. */
  erase(word: string): void {
    this.text.delete(this.text.toString().indexOf(word), word.length);
    this.typed.splice(this.typed.indexOf(word), 1);
    this.erased.push(word);
  }

  startTyping(everyMs = 5): void {
    this.timer = setInterval(() => this.type(), everyMs);
  }

  stopTyping(): void {
    clearInterval(this.timer);
  }

  leave(): void {
    this.stopTyping();
    this.sync.destroy();
  }

  until(test: (s: SyncState) => boolean, what: string): Promise<void> {
    return waitFor(
      () => test(this.sync.state),
      (check) => this.sync.subscribe(check),
      () => `${this.name} ${what}; state ${JSON.stringify(this.sync.state)}`,
    );
  }

  synced(): Promise<void> {
    return this.until((s) => s.status === "synced", "to be synced");
  }
}

function waitFor(
  test: () => boolean,
  subscribe: (check: () => void) => () => void,
  what: () => string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let off = () => {};
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for ${what()}`));
    }, 5000);
    const check = () => {
      if (!test()) return;
      clearTimeout(timer);
      off();
      resolve();
    };
    off = subscribe(check);
    check();
  });
}

/** Resolves once everyone holds byte-identical state: the same inserts and the same deletions. */
function converged(all: readonly Person[]): Promise<void> {
  const state = (p: Person) => Buffer.from(Y.encodeStateAsUpdate(p.doc));
  return waitFor(
    () => all.every((p) => state(p).equals(state(all[0] as Person))),
    (check) => {
      for (const p of all) p.doc.on("update", check);
      return () => {
        for (const p of all) p.doc.off("update", check);
      };
    },
    () => "everyone to converge",
  );
}

const split = (text: Y.Text) =>
  text
    .toString()
    .split(/(?<= )/)
    .sort();
const words = (p: Person) => split(p.text);

describe("the server restarts mid-session (#48)", () => {
  it.each([
    { how: "a deploy", signal: "SIGTERM", code: 1012 },
    { how: "a crash", signal: "SIGKILL", code: 1006 },
  ] as const)(
    "after $how, clients reconnect to an empty server and lose nothing",
    async ({ signal, code }) => {
      const first = await start(0);
      const ana = new Person("a", first.port);
      const ben = new Person("b", first.port);
      const gone = new Person("g", first.port);
      await Promise.all([ana.synced(), ben.synced(), gone.synced()]);
      // Someone who has left by the time of the restart: only the others can bring this back.
      gone.type();
      for (let i = 0; i < 3; i++) ana.type();
      await converged([ana, ben, gone]);
      gone.leave();

      for (const p of [ana, ben]) p.startTyping();
      await ben.until((s) => s.pending > 0, "to have an edit in flight");
      const marks = [ana, ben].map((p) => p.states.length);
      await stop(first.process, signal);
      await Promise.all([ana, ben].map((p) => p.until((s) => s.status === "offline", "offline")));
      // The first close is the server's. A quick retry may already have failed with its own 1006.
      for (const [i, p] of [ana, ben].entries()) {
        const dropped = p.states.slice(marks[i]).find((s) => s.status === "offline");
        expect(dropped?.lastClose?.code).toBe(code);
      }

      // Still typing while there's no server at all, and deleting something it had.
      ana.erase("a0 ");
      await Promise.all(
        [ana, ben].map((p) => p.until((s) => (s.retry?.attempt ?? 0) >= 2, "to retry")),
      );
      for (const [i, p] of [ana, ben].entries()) {
        expect(p.sync.state.pending).toBeGreaterThan(0);
        // Never "synced" from the moment the connection dropped.
        const since = p.states.slice(marks[i]);
        const dropped = since.findIndex((s) => s.status === "offline");
        expect(since.slice(dropped).map((s) => s.status)).not.toContain("synced");
      }

      const second = await start(first.port);
      expect(second.process.pid).not.toBe(first.process.pid);
      await Promise.all(
        [ana, ben].map((p) =>
          p.until((s) => s.status === "syncing" || s.status === "synced", "back"),
        ),
      );
      for (const p of [ana, ben]) p.stopTyping();
      await Promise.all([ana.synced(), ben.synced()]);

      const late = new Person("l", second.port);
      await late.synced();
      await converged([ana, ben, late]);
      expect(words(late)).toEqual([...ana.typed, ...ben.typed, ...gone.typed].sort());
      expect(late.text.toString()).not.toContain("a0 ");
    },
  );
});

describe("the server crashes before saving (#66)", () => {
  let database: TestDatabase;
  let store: PostgresStore;
  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateDatabase(database.url);
    store = createPostgresStore({ connectionString: database.url });
  });
  afterAll(async () => {
    await store.close();
    await database.drop();
  });
  const startWithPostgres = (port: number, flushIntervalMs: number) =>
    start(port, {
      DATABASE_URL: database.url,
      SYNC_FLUSH_INTERVAL_MS: String(flushIntervalMs),
    });

  /** What Postgres alone holds. Only while no server runs: loading takes over the document. */
  async function saved(): Promise<{ lastSeq: number; words: string[]; doc: Y.Doc }> {
    const { snapshot, updates, lastSeq } = await store.load(docId);
    const doc = new Y.Doc();
    if (snapshot !== undefined) Y.applyUpdate(doc, snapshot.state);
    for (const { update } of updates) Y.applyUpdate(doc, update);
    return { lastSeq, words: split(doc.getText("content")), doc };
  }

  it("clients bring back every edit, including one whose author has left", async () => {
    // Some text that is safely stored, by someone nobody will hear from again.
    const first = await startWithPostgres(0, 10);
    const early = new Person("e", first.port);
    for (let i = 0; i < 3; i++) early.type();
    await early.synced();
    early.leave();
    await stop(first.process, "SIGKILL");
    const before = await saved();
    expect(before.words).toEqual([...early.typed].sort());

    // This server won't save for a minute, so the kill always comes first.
    const second = await startWithPostgres(first.port, 60_000);
    const [ana, ben, gone] = ["a", "b", "g"].map((name) => new Person(name, second.port)) as [
      Person,
      Person,
      Person,
    ];
    await Promise.all([ana.synced(), ben.synced(), gone.synced()]);
    const marks = [ana, ben].map((p) => p.states.length);
    gone.type();
    for (const p of [ana, ben]) for (let i = 0; i < 3; i++) p.type();
    // One deletion of stored text, and one of text that was never stored.
    ana.text.delete(ana.text.toString().indexOf("e1 "), 3);
    ana.erase("a0 ");
    await converged([ana, ben, gone]);
    gone.leave();
    await stop(second.process, "SIGKILL");

    // Nothing had been saved, and nobody was told otherwise.
    const after = await saved();
    expect([after.lastSeq, after.words]).toEqual([before.lastSeq, before.words]);
    await Promise.all([ana, ben].map((p) => p.until((s) => s.status === "offline", "offline")));
    for (const [i, p] of [ana, ben].entries()) {
      expect(p.sync.state.pending).toBeGreaterThan(0);
      const typing = p.states.slice(marks[i]).findIndex((s) => s.pending > 0);
      expect(p.states.slice((marks[i] ?? 0) + typing).map((s) => s.status)).not.toContain("synced");
    }

    // Reconnecting is all it takes: nobody types again.
    const third = await startWithPostgres(first.port, 10);
    await Promise.all([ana.synced(), ben.synced()]);
    for (const p of [ana, ben]) p.leave();
    await stop(third.process, "SIGKILL");
    const restored = await saved();
    expect(Y.equalSnapshots(Y.snapshot(restored.doc), Y.snapshot(ana.doc))).toBe(true);
    expect(restored.words).toEqual(
      ["e0 ", "e2 ", ...ana.typed, ...ben.typed, ...gone.typed].sort(),
    );
  });

  it("anything shown as synced is in Postgres, however often the server crashes", async () => {
    let { process, port } = await startWithPostgres(0, 20);
    const fast = new Person("f", port);
    // Slow enough to be told "synced" between words.
    const slow = new Person("s", port);
    const all = [fast, slow];
    /** Each person's own words the last time they were told "synced". */
    const promised = new Map<Person, { typed: string[]; erased: string[] }>();
    let promises = 0;
    for (const p of all) {
      p.sync.subscribe((s) => {
        if (s.status !== "synced") return;
        promised.set(p, { typed: [...p.typed], erased: [...p.erased] });
        promises += 1;
      });
    }
    let midEdit = 0;
    let whileTyping = 0;
    for (let crash = 0; crash < 6; crash++) {
      await Promise.all(all.map((p) => p.synced()));
      const quiet = promises;
      fast.startTyping();
      slow.startTyping(40);
      for (const p of all) p.erase(p.typed[0] ?? p.type());
      // A different point of the save cycle each time.
      await new Promise((resolve) => setTimeout(resolve, 150 + crash * 7));
      await stop(process, "SIGKILL");
      for (const p of all) p.stopTyping();
      whileTyping += promises - quiet;
      await Promise.all(all.map((p) => p.until((s) => s.status === "offline", "offline")));
      const { words: stored } = await saved();
      for (const p of all) {
        if (p.sync.state.pending > 0) midEdit += 1;
        const { typed, erased } = promised.get(p) as { typed: string[]; erased: string[] };
        // A word may have been erased since, and that saved too.
        const missing = typed.filter((w) => !stored.includes(w) && !p.erased.includes(w));
        expect(missing).toEqual([]);
        expect(erased.filter((w) => stored.includes(w))).toEqual([]);
      }
      ({ process, port } = await startWithPostgres(port, 20));
    }
    // The crashes really did come with edits still unsaved.
    expect(midEdit).toBeGreaterThan(0);
    // And "synced" was shown between edits, not only while everything was quiet.
    expect(whileTyping).toBeGreaterThan(5);

    await Promise.all(all.map((p) => p.synced()));
    for (const p of all) p.leave();
    await stop(process, "SIGKILL");
    expect((await saved()).words).toEqual(all.flatMap((p) => p.typed).sort());
  });
});
