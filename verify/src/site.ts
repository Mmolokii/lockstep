import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asRole } from "@lockstep/db/testing";
import { killAndWait, startServer, withTimeout } from "./harness.ts";
import type { Site } from "./scenarios/smoke.ts";
import type { ScenarioContext } from "./scenarios.ts";

const WEB = fileURLToPath(new URL("../../apps/web", import.meta.url));
const REPOSITORY_ID = "1";
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The production build of `web` and a sync server, as processes, sharing a
 * database and a key pair as a deployment does. Only GitHub's signing keys are
 * replaced, from outside the app (apps/web/src/testing/fake-github-keys.ts).
 */
export async function startSite(ctx: ScenarioContext): Promise<Site> {
  if (!existsSync(join(WEB, ".next", "BUILD_ID"))) {
    throw new Error("apps/web isn't built. Run `pnpm build` first");
  }
  const release = randomBytes(20).toString("hex");
  const server = await startServer(ctx, { LOCKSTEP_RELEASE: release });
  if (server.databaseUrl === undefined) throw new Error("the smoke test needs Postgres");
  const sync = `ws://127.0.0.1:${server.port}`;
  const port = await freePort();
  const web = `http://127.0.0.1:${port}`;

  const github = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...github.publicKey.export({ format: "jwk" }), kid: "verify", alg: "RS256" };
  const next = createRequire(join(WEB, "package.json")).resolve("next/dist/bin/next");
  const fake = join(WEB, "src", "testing", "fake-github-keys.ts");
  const child = ctx.teardown.add(
    "web",
    spawn(
      process.execPath,
      ["--import", fake, next, "start", "--port", `${port}`, "--hostname", "127.0.0.1"],
      {
        cwd: WEB,
        // Nothing inherited but PATH. next.config.ts reads .env, but never over what's set here.
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "production",
          NEXT_TELEMETRY_DISABLED: "1",
          DATABASE_URL: asRole(server.databaseUrl, "lockstep_web"),
          BETTER_AUTH_URL: web,
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
          GITHUB_CLIENT_ID: "unused",
          GITHUB_CLIENT_SECRET: "unused",
          SYNC_PUBLIC_URL: sync,
          ROOM_TOKEN_KID: server.keys.kid,
          ROOM_TOKEN_PRIVATE_KEY: server.keys.privateKey
            .export({ type: "pkcs8", format: "der" })
            .toString("base64"),
          SMOKE_ENVIRONMENT: "verify",
          SMOKE_REPOSITORY_ID: REPOSITORY_ID,
          LOCKSTEP_RELEASE: release,
          FAKE_GITHUB_JWKS: JSON.stringify({ keys: [jwk] }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
    killAndWait,
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Ready")) resolve();
      });
      child.once("exit", (code) => reject(new Error(`web exited with ${code}: ${stderr}`)));
    }),
    "web to be ready",
    30_000,
  );

  return {
    web,
    sync,
    release,
    proof: async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: "https://token.actions.githubusercontent.com",
        aud: web,
        repository_id: REPOSITORY_ID,
        ref: "refs/heads/main",
        environment: "verify",
        event_name: "push",
        workflow_ref: "Mmolokii/lockstep/.github/workflows/deploy.yml@refs/heads/main",
        iat: now,
        exp: now + 300,
      };
      const signed = `${part({ alg: "RS256", kid: "verify" })}.${part(claims)}`;
      const signature = sign("sha256", Buffer.from(signed), github.privateKey);
      return `${signed}.${signature.toString("base64url")}`;
    },
  };
}

/** Web has to know its own address before it starts, so it can't pick its port itself. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
