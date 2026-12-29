import { type ChildProcess, spawn } from "node:child_process";
import { sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createInterface } from "node:readline";
import { encodeAwarenessUpdate, type Message, parseAwarenessUpdate } from "@lockstep/protocol";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bundle } from "../build.ts";
import { type SyncServer, type SyncServerOptions, startSyncServer } from "./server.ts";
import { connectClient, type TestClient } from "./testing/client.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { connectStalledClient } from "./testing/stalled-client.ts";
import { createTokenVerifier } from "./tokens.ts";

/**
 * #33 acceptance: real sockets (Node's WebSocket), real signed tokens, a real
 * server on port 0. Randomness is seeded and the seed is in the test name, so
 * a failure replays exactly.
 */
const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const SEED = Number(process.env.SYNC_TEST_SEED ?? 20261129);
const keys = generateKeyPair();

let server: SyncServer | undefined;
let child: ChildProcess | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server?.close();
  server = undefined;
  if (child && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  child = undefined;
});

async function start(limits: Partial<SyncServerOptions> = {}): Promise<SyncServer> {
  server = await startSyncServer({
    port: 0,
    verifier: createTokenVerifier(new Map([[keys.kid, keys.publicKey]])),
    ...limits,
  });
  return server;
}

function join(port: number, role: "editor" | "viewer" = "editor"): TestClient {
  const client = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC, role) });
  clients.push(client);
  return client;
}

/** Resolves once `condition` holds, checking every 10 ms; rejects after `timeoutMs`. */
async function eventually(condition: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** mulberry32: a small seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const text = (c: TestClient) => c.doc.getText("content").toString();

/** Resolves once every client's text is equal, re-checking on each document change. */
function converged(all: TestClient[], timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const first = text(all[0] as TestClient);
      if (all.every((c) => text(c) === first)) {
        cleanup();
        resolve(first);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`no convergence after ${timeoutMs} ms: ${JSON.stringify(all.map(text))}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      for (const c of all) c.doc.off("update", check);
    };
    for (const c of all) c.doc.on("update", check);
    check();
  });
}

describe("sync server walking skeleton", () => {
  it(`two clients converge on concurrent same-line edits (seed ${SEED})`, async () => {
    const { port } = await start();
    const a = join(port);
    const b = join(port);
    await Promise.all([a.handshake, b.handshake]);

    const random = prng(SEED);
    // Both clients edit the same short line at the same time: neither waits for
    // the other's updates between operations, so edits cross on the wire.
    for (let round = 0; round < 200; round++) {
      for (const c of [a, b]) {
        const t = c.doc.getText("content");
        if (t.length > 0 && random() < 0.3) {
          const at = Math.floor(random() * t.length);
          t.delete(at, Math.min(1 + Math.floor(random() * 3), t.length - at));
        } else {
          t.insert(
            Math.floor(random() * (t.length + 1)),
            String.fromCharCode(97 + Math.floor(random() * 26)),
          );
        }
      }
    }

    await Promise.all([a.waitUntilSynced(), b.waitUntilSynced()]);
    const final = await converged([a, b]);
    expect(final.length).toBeGreaterThan(0);
    expect(final).not.toContain("\n");
    expect(server?.rooms.get(DOC).doc.getText("content").toString()).toBe(final);
  });

  it("a late joiner receives the full state", async () => {
    const { port } = await start();
    const a = join(port);
    const b = join(port);
    await Promise.all([a.handshake, b.handshake]);
    a.doc.getText("content").insert(0, "const a = 1;\n");
    b.doc.getText("content").insert(0, "// written by b\n");
    await Promise.all([a.waitUntilSynced(), b.waitUntilSynced()]);
    const expected = await converged([a, b]);

    const late = join(port);
    await late.handshake;
    expect(text(late)).toBe(expected);
    // The state arrived in the server's step 2, before the handshake's ack.
    const types = late.received.map((m) => m.type);
    expect(types.indexOf("sync-step2")).toBeLessThan(types.indexOf("ack"));
    expect(late.isSynced()).toBe(true);
  });

  it("a late joiner that also holds offline edits merges both ways", async () => {
    const { port } = await start();
    const a = join(port);
    await a.handshake;
    a.doc.getText("content").insert(0, "server side");
    await a.waitUntilSynced();

    const offline = new Y.Doc();
    offline.getText("content").insert(0, "offline side ");
    const late = connectClient({ port, docId: DOC, token: tokenFor(keys, DOC), doc: offline });
    clients.push(late);
    await late.waitUntilSynced();
    const merged = await converged([a, late]);
    expect(merged).toContain("server side");
    expect(merged).toContain("offline side");
  });

  it("each ack's state vector covers every update its client sent", async () => {
    const { port } = await start();
    const a = join(port);
    const b = join(port);
    await Promise.all([a.handshake, b.handshake]);

    for (let i = 0; i < 20; i++) {
      a.doc.getText("content").insert(0, `a${i}`);
      b.doc.getText("content").insert(0, `b${i}`);
    }
    // Not yet acknowledged: synced must be false right after local edits.
    expect(a.isSynced()).toBe(false);
    expect(b.isSynced()).toBe(false);
    await Promise.all([a.waitUntilSynced(), b.waitUntilSynced()]);

    for (const c of [a, b]) {
      const acked = c.lastAck() as Map<number, number>;
      const own = c.doc.clientID;
      const local = Y.decodeStateVector(Y.encodeStateVector(c.doc));
      expect(acked.get(own)).toBeGreaterThanOrEqual(local.get(own) as number);
      expect(local.get(own)).toBeGreaterThan(0);
    }
  });

  it("a viewer receives edits but can't make them", async () => {
    const { port } = await start();
    const editor = join(port);
    const viewer = join(port, "viewer");
    await Promise.all([editor.handshake, viewer.handshake]);
    editor.doc.getText("content").insert(0, "read me");
    await converged([editor, viewer]);
    viewer.doc.getText("content").insert(0, "nope ");
    expect(await viewer.closed).toEqual({ code: 4403, reason: "viewer sent an update" });
    expect(server?.rooms.get(DOC).doc.getText("content").toString()).toBe("read me");
  });

  describe("a socket without a good token (#73)", () => {
    const other = "1c5a5b9f-7a74-4e1d-8b3f-2a3e4d5c6b7a";
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const [head, claims, signature] = tokenFor(keys, DOC).split(".") as [string, string, string];
    /** Properly signed, so only what it says is wrong. */
    const signed = (header: object, payload = claims) => {
      const body = `${part({ alg: "EdDSA", typ: "JWT", kid: keys.kid, ...header })}.${payload}`;
      return `${body}.${sign(null, Buffer.from(body), keys.privateKey).toString("base64url")}`;
    };
    const now = Math.floor(Date.now() / 1000);

    it.each<[string, string, number, string]>([
      ["expired", tokenFor(keys, DOC, "editor", { exp: now - 31 }), 4401, "token expired"],
      ["for another room", tokenFor(keys, other), 4403, "token is for another room"],
      ["signed by someone else", tokenFor(generateKeyPair(), DOC), 4401, "token bad-signature"],
      [
        "changed after signing",
        `${head}.${part({ ...JSON.parse(Buffer.from(claims, "base64url").toString()), sub: "x" })}.${signature}`,
        4401,
        "token bad-signature",
      ],
      [
        "unsigned",
        `${part({ alg: "none", typ: "JWT", kid: keys.kid })}.${claims}.AA`,
        4401,
        "token unsupported-algorithm",
      ],
      ["another kind", signed({ typ: "lockstep-ended+jwt" }), 4401, "token wrong-type"],
      ["from an unknown key", signed({ kid: "gone" }), 4401, "token unknown-key"],
      [
        "without a grant",
        tokenFor(keys, DOC, "editor", { grant: "" }),
        4401,
        "token invalid-claims",
      ],
    ])("is refused when the token is %s", async (_, token, code, reason) => {
      const { port } = await start();
      const owner = join(port);
      owner.doc.getText("content").insert(0, "private");
      await owner.waitUntilSynced();

      const intruder = connectClient({ port, docId: DOC, token });
      clients.push(intruder);
      expect(await intruder.closed).toEqual({ code, reason });
      // Nothing about the document came back.
      expect(intruder.received).toEqual([]);
    });

    it("is closed when the token never comes, or something else comes first", async () => {
      const { port } = await start({ authTimeoutMs: 100 });
      const silent = connectClient({ port, docId: DOC, token: "", manual: true });
      const pushy = connectClient({ port, docId: DOC, token: "", manual: true });
      clients.push(silent, pushy);
      await pushy.opened;
      const doc = new Y.Doc();
      doc.getText("content").insert(0, "sneaked in");
      pushy.send({ type: "sync-update", update: Y.encodeStateAsUpdate(doc) });
      expect(await pushy.closed).toEqual({ code: 4401, reason: "message before auth" });
      expect(await silent.closed).toEqual({ code: 4401, reason: "auth timeout" });

      const later = join(port);
      await later.handshake;
      expect(text(later)).toBe("");
    });
  });

  it("peers see presence join and leave, and a late joiner sees who's there (#34)", async () => {
    const { port } = await start();
    const a = join(port);
    const b = join(port);
    await Promise.all([a.handshake, b.handshake]);
    const presenceOf = (m: Message) => {
      if (m.type !== "awareness") return [];
      const parsed = parseAwarenessUpdate(m.update);
      return parsed.ok ? parsed.entries : [];
    };
    const sees = (c: TestClient, clientID: number, state: string) =>
      c.waitFor((m) => presenceOf(m).some((e) => e.clientID === clientID && e.state === state));

    const cursor = JSON.stringify({ user: { name: "Ada" }, cursor: { anchor: 3, head: 3 } });
    a.send({
      type: "awareness",
      update: encodeAwarenessUpdate([{ clientID: a.doc.clientID, clock: 1, state: cursor }]),
    });
    await sees(b, a.doc.clientID, cursor);

    const late = join(port);
    await late.handshake;
    await sees(late, a.doc.clientID, cursor);

    a.close();
    await Promise.all([sees(b, a.doc.clientID, "null"), sees(late, a.doc.clientID, "null")]);

    const later = join(port);
    await later.handshake;
    expect(later.received.some((m) => m.type === "awareness")).toBe(false);
  });

  describe("limits over real sockets (#35)", () => {
    it("a frame over SYNC_MAX_MESSAGE_BYTES closes with 4413", async () => {
      const { port } = await start({ maxMessageBytes: 1024 });
      const a = join(port);
      await a.handshake;
      // Over the limit but under the transport cap (2×), so the server's own check answers.
      a.sendRaw(new Uint8Array(1500));
      expect(await a.closed).toEqual({ code: 4413, reason: "message of 1500 bytes exceeds 1024" });
    });

    it("a flood beyond the token bucket closes with 4429", async () => {
      const { port } = await start({ ratePerSecond: 1, rateBurst: 10 });
      const a = join(port);
      await a.handshake;
      for (let i = 0; i < 20; i++) a.send({ type: "ping", nonce: i });
      expect(await a.closed).toEqual({ code: 4429, reason: "rate limit exceeded" });
    });

    it("an edit that would take the document past SYNC_MAX_DOC_BYTES closes with 4413, unapplied", async () => {
      const { port } = await start({ maxDocBytes: 2000, maxMessageBytes: 4096 });
      const a = join(port);
      const b = join(port);
      await Promise.all([a.handshake, b.handshake]);
      a.doc.getText("content").insert(0, "x".repeat(500));
      await a.waitUntilSynced();
      b.doc.getText("content").insert(0, "y".repeat(3000));
      expect(await b.closed).toEqual({
        code: 4413,
        reason: "document would exceed 2000 bytes; update not applied",
      });
      expect(server?.rooms.get(DOC).doc.getText("content").toString()).toBe("x".repeat(500));
      expect(a.received.some((m) => m.type === "sync-update" && m.update.length > 3000)).toBe(
        false,
      );
    });
  });

  it("a client that stops reading is closed with 1013 at the threshold, and its queue stays bounded (#36)", async () => {
    const LIMIT = 256 * 1024;
    const CHUNK = 64 * 1024;
    const closes: { code: number; reason: string }[] = [];
    const { port } = await start({
      maxBufferedBytes: LIMIT,
      maxMessageBytes: 1024 * 1024,
      maxDocBytes: 64 * 1024 * 1024,
      slowConsumerGraceMs: 100,
      onConnectionClosed: (info) => closes.push(info),
    });
    const slow = await connectStalledClient(port, DOC, tokenFor(keys, DOC));
    const fast = join(port);
    await fast.handshake;
    await eventually(() => server?.rooms.get(DOC).size === 2, "the stalled client to join");

    // Push edits at the stalled client until the server gives up on it. Kernel
    // buffers absorb the first few hundred KB, so allow up to 64 MiB in total.
    const text = fast.doc.getText("content");
    for (let sent = 0; closes.length === 0 && sent < 1024; sent++) {
      text.insert(text.length, "z".repeat(CHUNK));
      await fast.waitUntilSynced();
    }

    expect(closes).toHaveLength(1);
    const [close] = closes as [{ code: number; reason: string }];
    expect(close.code).toBe(1013);
    const buffered = Number(/slow consumer: (\d+) bytes buffered/.exec(close.reason)?.[1]);
    // Bounded: at most the limit plus the one frame that crossed it.
    expect(buffered).toBeGreaterThan(LIMIT);
    expect(buffered).toBeLessThanOrEqual(LIMIT + CHUNK + 1024);
    expect(server?.rooms.get(DOC).size).toBe(1);

    // The socket is destroyed after the grace period, which frees its queue.
    await eventually(() => server?.socketCount() === 1, "the slow socket to be destroyed");
    slow.destroy();

    // The fast client was never affected.
    text.insert(0, "still here ");
    await fast.waitUntilSynced();
    expect(fast.isSynced()).toBe(true);
  });

  /** Starts `node <entry>` on port 0 and returns the port from its "listening" line. */
  async function spawnServer(entry: string): Promise<number> {
    child = spawn(process.execPath, [entry], {
      env: {
        PATH: process.env.PATH,
        SYNC_PORT: "0",
        SYNC_METRICS_PORT: "0",
        ROOM_TOKEN_PUBLIC_KEYS: keys.env,
        SYNC_STORAGE: "memory",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    const [first] = (await once(lines, "line")) as [string];
    const { msg, port } = JSON.parse(first) as { msg: string; port: number };
    expect(msg).toBe("listening");
    return port;
  }

  async function editTogether(port: number, content: string): Promise<void> {
    const a = join(port);
    const b = join(port);
    await Promise.all([a.handshake, b.handshake]);
    a.doc.getText("content").insert(0, content);
    await a.waitUntilSynced();
    expect(await converged([a, b])).toBe(content);
  }

  describe("SIGTERM drains the real process (#38)", () => {
    /** Spawns `node src/main.ts` and returns its port plus a reader for its JSON log lines. */
    async function spawnWithLog(extraEnv: Record<string, string>) {
      child = spawn(process.execPath, ["src/main.ts"], {
        env: {
          PATH: process.env.PATH,
          SYNC_PORT: "0",
          SYNC_METRICS_PORT: "0",
          ROOM_TOKEN_PUBLIC_KEYS: keys.env,
          SYNC_STORAGE: "memory",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines: Record<string, unknown>[] = [];
      const reader = createInterface({ input: child.stdout as NodeJS.ReadableStream });
      reader.on("line", (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
      const proc = child;
      const isListening = () => {
        if (proc.exitCode !== null) throw new Error(`the server exited with ${proc.exitCode}`);
        return lines.some((l) => l.msg === "listening");
      };
      // Starting a process can take seconds on a busy CI runner, and isn't what these tests measure.
      await eventually(isListening, "the listening line", 10_000);
      const port = (lines.find((l) => l.msg === "listening") as { port: number }).port;
      return { port, lines, proc: child };
    }

    it("stops accepting, closes clients with 1012, and exits 0 within the budget", async () => {
      const BUDGET = 1000;
      const { port, lines, proc } = await spawnWithLog({ SYNC_DRAIN_BUDGET_MS: String(BUDGET) });
      const a = join(port);
      const b = join(port);
      await Promise.all([a.handshake, b.handshake]);

      const sent = performance.now();
      const exited = once(proc, "exit") as Promise<[number | null, string | null]>;
      proc.kill("SIGTERM");
      const [code] = await exited;
      const elapsed = performance.now() - sent;

      expect(code).toBe(0);
      expect(elapsed).toBeLessThan(BUDGET);
      expect(await a.closed).toEqual({ code: 1012, reason: "server restarting" });
      expect(await b.closed).toEqual({ code: 1012, reason: "server restarting" });
      expect(lines.find((l) => l.msg === "draining")).toMatchObject({
        level: "info",
        msg: "draining",
        signal: "SIGTERM",
        budgetMs: BUDGET,
      });
      expect(lines.find((l) => l.msg === "draining")?.time).toMatch(/^\d{4}-\d\d-\d\dT/);
      // The real process logs each client's close, with its connection ID (#40).
      const closes = lines.filter((l) => l.msg === "connection.close");
      expect(closes.map((l) => [l.initiator, l.code, l.reason])).toEqual([
        ["server", 1012, "server restarting"],
        ["server", 1012, "server restarting"],
      ]);
      expect(new Set(closes.map((l) => l.connId)).size).toBe(2);
      expect(lines.find((l) => l.msg === "drained")).toMatchObject({
        msg: "drained",
        clients: 2,
        terminated: 0,
      });
      // Nothing is listening any more.
      const late = join(port);
      expect((await late.closed).code).toBe(1006);
    });

    it("exits within the budget even when a client never finishes closing", async () => {
      const BUDGET = 300;
      const { port, lines, proc } = await spawnWithLog({ SYNC_DRAIN_BUDGET_MS: String(BUDGET) });
      const stalled = await connectStalledClient(port, DOC, tokenFor(keys, DOC));
      const watcher = join(port);
      await watcher.handshake;

      const sent = performance.now();
      const exited = once(proc, "exit") as Promise<[number | null, string | null]>;
      proc.kill("SIGTERM");
      const [code] = await exited;
      const elapsed = performance.now() - sent;
      stalled.destroy();

      expect(code).toBe(0);
      expect(elapsed).toBeGreaterThanOrEqual(BUDGET - 10);
      expect(elapsed).toBeLessThan(BUDGET + 500); // the budget, plus process exit
      expect(lines.find((l) => l.msg === "drained")).toMatchObject({ clients: 2, terminated: 1 });
    });
  });

  it("runs as a process straight from source (Node type stripping)", async () => {
    await editTogether(await spawnServer("src/main.ts"), "from source");
  });

  it("runs as a process from the esbuild bundle", async () => {
    const dir = await mkdtemp(joinPath(tmpdir(), "lockstep-sync-"));
    try {
      const outfile = joinPath(dir, "main.js");
      await bundle(outfile);
      await editTogether(await spawnServer(outfile), "from the bundle");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to start without ROOM_TOKEN_PUBLIC_KEYS, and says why", async () => {
    child = spawn(process.execPath, ["src/main.ts"], {
      env: { PATH: process.env.PATH, SYNC_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const [code] = (await once(child, "exit")) as [number];
    expect(code).not.toBe(0);
    expect(stderr).toContain("ROOM_TOKEN_PUBLIC_KEYS is required");
  });
});
