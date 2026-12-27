import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { generateKeyPair, tokenFor } from "@lockstep/sync/testing";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { SyncClient, type SyncState } from "./client.ts";

/**
 * #48: the server process goes away while people are typing, and a new one
 * takes its place. Rooms live in memory until M4, so the new process starts
 * empty: everything it ends up with came back from the clients.
 */
const DOC = "7a0c9d52-41be-4f0e-8a63-2d9be1f7c048";
const SYNC_DIR = fileURLToPath(new URL("../../../apps/sync", import.meta.url));
const keys = generateKeyPair();

const servers: ChildProcess[] = [];
const people: Person[] = [];
afterEach(async () => {
  for (const p of people.splice(0)) p.leave();
  for (const s of servers.splice(0)) await stop(s, "SIGKILL");
});

async function start(port: number): Promise<{ process: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: SYNC_DIR,
    env: {
      PATH: process.env.PATH,
      SYNC_PORT: String(port),
      SYNC_METRICS_PORT: "0",
      ROOM_TOKEN_PUBLIC_KEYS: keys.env,
      // An empty server on purpose: everything must come back from the clients.
      SYNC_STORAGE: "memory",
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
  readonly typed: string[] = [];
  readonly states: SyncState[] = [];
  readonly sync: SyncClient;
  private readonly name: string;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(name: string, port: number) {
    this.name = name;
    this.sync = new SyncClient({
      url: `ws://127.0.0.1:${port}`,
      docId: DOC,
      doc: this.doc,
      token: () => tokenFor(keys, DOC, "editor", { sub: name }),
      reconnect: { baseMs: 50, capMs: 200, restartJitterMs: 50 },
    });
    this.sync.subscribe((s) => this.states.push(s));
    this.sync.connect();
    people.push(this);
  }

  type(): void {
    const word = `${this.name}${this.typed.length} `;
    this.text.insert(0, word);
    this.typed.push(word);
  }

  /** Deletes one of this person's own words, which must then stay deleted. */
  erase(word: string): void {
    this.text.delete(this.text.toString().indexOf(word), word.length);
    this.typed.splice(this.typed.indexOf(word), 1);
  }

  startTyping(): void {
    this.timer = setInterval(() => this.type(), 5);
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

const words = (p: Person) =>
  p.text
    .toString()
    .split(/(?<= )/)
    .sort();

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
