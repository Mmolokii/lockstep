import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { createTokenVerifier, startSyncServer } from "@lockstep/sync";
import { connectClient, generateKeyPair, tokenFor } from "@lockstep/sync/testing";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { executeScenario } from "../runner.ts";
import { findScenario, type Scenario } from "../scenarios.ts";

// The deployed half, against a real sync server and a stand-in for web and GitHub
// that can be made to go wrong. `pnpm verify smoke` runs it with the real web app.
const RELEASE = "c0ffee";
const scenario = findScenario("smoke") as Scenario;
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  closing.push(async () => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

interface Faults {
  page?: { status: number; body: string };
  syncRelease?: string;
  webRelease?: string | null;
  /** Web signs with a key the sync server doesn't have. */
  wrongKey?: boolean;
  wrongSyncUrl?: boolean;
  givesTokensToAnyone?: boolean;
  refusesUs?: boolean;
  noIdToken?: boolean;
  /** The document changes between the edit and the next person opening it. */
  changesTheEdit?: boolean;
}

async function deploy(faults: Faults = {}): Promise<NodeJS.ProcessEnv> {
  const keys = generateKeyPair();
  const sync = await startSyncServer({
    port: 0,
    verifier: createTokenVerifier(new Map([[keys.kid, keys.publicKey]])),
    release: faults.syncRelease ?? RELEASE,
  });
  closing.push(() => sync.close());
  const url = `ws://127.0.0.1:${sync.port}`;
  const docId = randomUUID();
  const signer = faults.wrongKey ? generateKeyPair() : keys;
  const page = faults.page ?? { status: 200, body: '<h1 class="x">Lockstep</h1>' };
  if (faults.changesTheEdit) {
    const other = connectClient({ port: sync.port, docId, token: tokenFor(keys, docId) });
    await other.handshake;
    const text = other.doc.getText("content");
    text.observe((_, { local }) => {
      if (!local) text.insert(0, "x");
    });
    closing.push(async () => other.close());
  }
  let audience: string | null = null;
  const web = await listen((req, res) => {
    if (req.url !== "/api/smoke/token") {
      res.writeHead(page.status, { location: "https://login.example" }).end(page.body);
      return;
    }
    const proven = req.headers.authorization === "Bearer proof" && audience === web;
    if (faults.refusesUs || !(proven || faults.givesTokensToAnyone)) {
      res.writeHead(401).end("{}");
      return;
    }
    res.end(
      JSON.stringify({
        token: tokenFor(signer, docId),
        docId,
        url: faults.wrongSyncUrl ? "ws://127.0.0.1:1" : url,
        release: faults.webRelease === undefined ? RELEASE : faults.webRelease,
      }),
    );
  });
  const github = await listen((req, res) => {
    audience = new URL(req.url ?? "", "http://x").searchParams.get("audience");
    const known = req.headers.authorization === "Bearer job" && req.url?.startsWith("/id?v=1&");
    res.end(JSON.stringify(known && !faults.noIdToken ? { value: "proof" } : {}));
  });
  return {
    SMOKE_WEB_URL: web,
    SMOKE_SYNC_URL: url,
    SMOKE_RELEASE: RELEASE,
    ACTIONS_ID_TOKEN_REQUEST_URL: `${github}/id?v=1`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job",
  };
}

async function run(env: NodeJS.ProcessEnv) {
  const config = loadConfig(env);
  const result = await executeScenario(scenario, { config, seed: 1, preflight: async () => [] });
  return { ...result, failed: result.checks.filter((c) => !c.ok) };
}

describe("smoke, against a deployment", () => {
  it("passes when everything works, twice over the same document", async () => {
    const env = await deploy();
    for (let i = 0; i < 2; i++) {
      const { outcome, failed, checks } = await run(env);
      expect(failed).toEqual([]);
      expect([outcome, checks.length]).toEqual(["pass", 8]);
    }
  });

  it.each<[string, Faults, string]>([
    ["an error page", { page: { status: 500, body: "" } }, "The home page is Lockstep's"],
    [
      "the right page with an error",
      { page: { status: 503, body: "<h1>Lockstep</h1>" } },
      "The home page is Lockstep's",
    ],
    ["another site", { page: { status: 200, body: "Hi" } }, "The home page is Lockstep's"],
    ["a login page in front", { page: { status: 302, body: "" } }, "The home page is Lockstep's"],
    ["an old sync server", { syncRelease: "0ld" }, "Both run the commit being deployed"],
    ["an old web app", { webRelease: "0ld" }, "Both run the commit being deployed"],
    ["a web app that doesn't say", { webRelease: null }, "Both run the commit being deployed"],
    [
      "the wrong sync address in web",
      { wrongSyncUrl: true },
      "Web sends browsers to this sync server",
    ],
    ["tokens for anyone", { givesTokensToAnyone: true }, "Nobody gets a token without proof"],
    ["no token for us", { refusesUs: true }, "This workflow gets one"],
  ])("fails on %s", async (_, faults, name) => {
    const { outcome, failed } = await run(await deploy(faults));
    expect(outcome).toBe("fail");
    expect(failed.map((c) => c.name)).toContain(name);
  });

  it("fails when web and sync have keys that don't match", async () => {
    const { outcome, failed } = await run(await deploy({ wrongKey: true }));
    expect(outcome).toBe("fail");
    expect(failed[0]?.detail).toContain("writer to be synced");
  }, 20_000);

  it("fails when the next person gets something else", async () => {
    const { failed } = await run(await deploy({ changesTheEdit: true }));
    expect(failed.map((c) => c.name)).toEqual(["Someone who opens the document next gets it"]);
  });

  it("fails when GitHub gives no ID token", async () => {
    const { failed } = await run(await deploy({ noIdToken: true }));
    expect(failed[0]?.detail).toContain("without an ID token");
  });

  it("fails when nothing answers", async () => {
    expect((await run({ ...(await deploy()), SMOKE_SYNC_URL: "ws://127.0.0.1:1" })).outcome).toBe(
      "fail",
    );
  });
});

describe("smoke's settings", () => {
  it.each([
    "SMOKE_WEB_URL",
    "SMOKE_SYNC_URL",
    "SMOKE_RELEASE",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  ])("fails without %s, never testing a copy started here", async (name) => {
    const env = await deploy();
    for (const missing of ["", undefined]) {
      const { outcome, failed } = await run({ ...env, [name]: missing });
      expect(outcome).toBe("fail");
      expect(failed[0]?.detail).toContain(`${name} not set`);
    }
  });

  it("fails when every address is empty, as when GitHub's variables are missing", async () => {
    const { outcome } = await run({ SMOKE_WEB_URL: "", SMOKE_SYNC_URL: "", SMOKE_RELEASE: "" });
    expect(outcome).toBe("fail");
  });

  it("refuses an address with a path or a slash at the end", async () => {
    const env = await deploy();
    const { failed } = await run({ ...env, SMOKE_WEB_URL: `${env.SMOKE_WEB_URL}/` });
    expect(failed[0]?.detail).toContain("must be an origin");
  });
});
