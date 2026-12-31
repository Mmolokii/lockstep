import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { migrateDatabase } from "@lockstep/db";
import { addTestDocument, asRole, createTestDatabase } from "@lockstep/db/testing";
import { decode, type Message } from "@lockstep/protocol";
import { generateKeyPair, type KeyPair, tokenFor } from "@lockstep/sync/testing";
import {
  type SocketFactory,
  SyncClient,
  type SyncState,
  webSocketFactory,
} from "@lockstep/sync-client";
import * as Y from "yjs";
import type { ScenarioContext } from "./scenarios.ts";

/** What scenarios share: a real server process and production sync clients. */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TIMEOUT_MS = 10_000;

type Ctx = Pick<ScenarioContext, "config" | "teardown" | "random">;

export interface ServerProcess {
  readonly port: number;
  readonly keys: KeyPair;
  /** Undefined when documents are kept in memory. */
  readonly databaseUrl: string | undefined;
  /** Creates an empty document, as `web` would, and returns its ID. */
  newDocument(): Promise<string>;
  /** False once the process has exited, for any reason. */
  running(): boolean;
}

/** An empty, migrated database for this run, dropped afterwards. */
async function freshDatabase(ctx: Ctx, baseUrl: string): Promise<string> {
  const database = ctx.teardown.add("database", await createTestDatabase(baseUrl), (d) => d.drop());
  await migrateDatabase(database.url);
  return database.url;
}

/** Stops a process at once, and waits until it has gone. */
export async function killAndWait(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  proc.kill("SIGKILL");
  await exited;
}

/** Starts `apps/sync` as its own process on free ports, with its own key pair and database. */
export async function startServer(
  ctx: Ctx,
  env: Readonly<Record<string, string>> = {},
): Promise<ServerProcess> {
  const keys = generateKeyPair("verify");
  const { databaseUrl } = ctx.config;
  const database = databaseUrl === undefined ? undefined : await freshDatabase(ctx, databaseUrl);
  const storage =
    database === undefined
      ? { SYNC_STORAGE: "memory" }
      : { DATABASE_URL: asRole(database, "lockstep_sync") };
  const child = ctx.teardown.add(
    "sync server",
    spawn(process.execPath, ["apps/sync/src/main.ts"], {
      cwd: ROOT,
      // Nothing inherited but PATH, so a local .env can't change the result.
      env: {
        PATH: process.env.PATH,
        SYNC_PORT: "0",
        SYNC_METRICS_PORT: "0",
        ROOM_TOKEN_PUBLIC_KEYS: keys.env,
        // Shorter than the default 500 ms: a scenario makes hundreds of saves, one after another.
        SYNC_FLUSH_INTERVAL_MS: "25",
        ...storage,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }),
    killAndWait,
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const port = await withTimeout(
    new Promise<number>((resolve, reject) => {
      // Reading every line also keeps the pipe drained, so logging never blocks the server.
      createInterface({ input: child.stdout }).on("line", (line) => {
        const entry = JSON.parse(line) as { msg: string; port: number };
        if (entry.msg === "listening") resolve(entry.port);
      });
      child.once("exit", (code) => reject(new Error(`server exited with ${code}: ${stderr}`)));
    }),
    "the server to listen",
  );
  const newDocument = async () => {
    const docId = randomUUID();
    // Without storage, a document exists as soon as someone opens it.
    if (database !== undefined) await addTestDocument(database, docId);
    return docId;
  };
  return {
    port,
    keys,
    databaseUrl: database,
    newDocument,
    running: () => child.exitCode === null && child.signalCode === null,
  };
}

/** One decoded frame, as it crossed the socket. */
export interface Frame {
  readonly direction: "sent" | "received";
  /** 1 for the client's first connection, 2 for the next, and so on. */
  readonly connection: number;
  readonly message: Message;
}

export interface Client {
  readonly name: string;
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly sync: SyncClient;
  /** Every frame in both directions, seen independently of the client being tested. */
  readonly frames: readonly Frame[];
  /** Resolves once `test` holds for the client's state. */
  until(test: (s: SyncState) => boolean, what: string): Promise<void>;
  synced(): Promise<void>;
}

/** A client of a server this scenario started, with a token of its own. */
export function openClient(
  ctx: Ctx,
  server: ServerProcess,
  docId: string,
  name: string,
  role: "editor" | "viewer" = "editor",
): Client {
  return openSocket(ctx, {
    url: `ws://127.0.0.1:${server.port}`,
    docId,
    name,
    token: () => tokenFor(server.keys, docId, role, { sub: name }),
  });
}

/** A production SyncClient on a real socket, with its frames recorded. Connects at once. */
export function openSocket(
  ctx: Pick<Ctx, "teardown" | "random">,
  { url, docId, name, token }: { url: string; docId: string; name: string; token: () => string },
): Client {
  const doc = new Y.Doc();
  // Yjs breaks ties between concurrent inserts by client ID: seeded, so a replay is exact.
  doc.clientID = Math.floor(ctx.random() * 2 ** 32);
  const frames: Frame[] = [];
  let connection = 0;
  const record = (direction: Frame["direction"], of: number, data: Uint8Array | string) => {
    const result = typeof data === "string" ? undefined : decode(data);
    if (!result?.ok) throw new Error(`${name} ${direction} a malformed frame`);
    frames.push({ direction, connection: of, message: result.message });
  };
  const socket: SocketFactory = (url, handlers) => {
    connection += 1;
    const current = connection;
    const real = webSocketFactory(url, {
      ...handlers,
      message: (data) => {
        record("received", current, data);
        handlers.message(data);
      },
    });
    return {
      send: (frame) => {
        record("sent", current, frame);
        real.send(frame);
      },
      close: (code, reason) => real.close(code, reason),
    };
  };
  const sync = ctx.teardown.add(
    `client ${name}`,
    new SyncClient({
      url,
      docId,
      doc,
      token,
      socket,
      random: ctx.random,
    }),
    (c) => c.destroy(),
  );
  const until: Client["until"] = (test, what) => {
    let off = () => {};
    return withTimeout(
      new Promise<void>((resolve) => {
        if (test(sync.state)) return resolve();
        off = sync.subscribe((s) => {
          if (test(s)) resolve();
        });
      }),
      `${name} ${what}`,
    ).finally(() => off());
  };
  sync.connect();
  return {
    name,
    doc,
    text: doc.getText("content"),
    sync,
    frames,
    until,
    synced: () => until((s) => s.status === "synced", "to be synced"),
  };
}

export function withTimeout<T>(work: Promise<T>, what: string, ms = TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)),
      ms,
    );
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Resolves once every client holds the same state, or rejects after the timeout. */
export async function converged(clients: readonly Client[]): Promise<void> {
  const same = () => clients.every((c) => sameState(c.doc, (clients[0] as Client).doc));
  let check = () => {};
  const done = new Promise<void>((resolve) => {
    check = () => {
      if (same()) resolve();
    };
  });
  for (const c of clients) c.doc.on("update", check);
  check();
  try {
    await withTimeout(done, `${clients.map((c) => c.name).join(" and ")} to converge`);
  } finally {
    for (const c of clients) c.doc.off("update", check);
  }
}

/** Byte-identical: the same inserts and the same deletions, encoded the same way. */
export function sameState(a: Y.Doc, b: Y.Doc): boolean {
  return Buffer.from(Y.encodeStateAsUpdate(a)).equals(Y.encodeStateAsUpdate(b));
}

/** The state vector in the latest `ack` this client received. */
export function lastAck(client: Client): Map<number, number> {
  const ack = client.frames.findLast(
    (f) => f.direction === "received" && f.message.type === "ack",
  )?.message;
  return ack?.type === "ack" ? Y.decodeStateVector(ack.stateVector) : new Map();
}

/** Random lowercase letters from the scenario's generator. */
export function letters(random: () => number, length: number): string {
  return Array.from({ length }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
}
