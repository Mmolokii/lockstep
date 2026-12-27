/**
 * `pnpm check:image` (#47): builds the production image, runs it with docker
 * compose and checks what the Dockerfile promises, from outside the container.
 * CI runs the same command. Needs Docker, and ports 4444 and 9090.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { connectClient, generateKeyPair, tokenFor } from "./src/testing/index.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const keys = generateKeyPair("check-image");
// This checks the image, not storage, and in CI the Compose Postgres isn't running.
const env = { ...process.env, ROOM_TOKEN_PUBLIC_KEYS: keys.env, SYNC_STORAGE: "memory" };

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
const compose = (...args: string[]): string =>
  docker("compose", "-f", "infra/docker-compose.yml", "--profile", "sync", ...args);

function check(ok: boolean, what: string, detail: unknown): void {
  if (!ok) throw new Error(`${what}: got ${JSON.stringify(detail)}`);
  console.log(`  ✓ ${what}`);
}

/** Runs a command in the container and returns its exit code. */
function execStatus(container: string, ...command: string[]): number {
  try {
    docker("exec", container, ...command);
    return 0;
  } catch (error) {
    return (error as { status: number }).status;
  }
}

/** The value of an instant query, once Prometheus has a sample for it. */
async function query(expr: string, timeoutMs = 20_000): Promise<number> {
  const url = `http://127.0.0.1:9090/api/v1/query?query=${encodeURIComponent(expr)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = (await (await fetch(url)).json()) as {
      data: { result: { value: [number, string] }[] };
    };
    const value = body.data.result[0]?.value[1];
    if (value !== undefined) return Number(value);
    if (Date.now() > deadline) throw new Error(`Prometheus has no sample for ${expr}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function run(): Promise<void> {
  compose("build", "sync");
  // Recreated, so Prometheus reads the config in this checkout.
  compose("up", "-d", "--wait", "--force-recreate", "--no-deps", "prometheus", "sync");
  const container = compose("ps", "-q", "sync");
  check(container !== "", "the image runs in Docker Compose and reports healthy", container);

  const uid = docker("exec", container, "id", "-u");
  check(uid === "1000", "the server runs as a non-root user (uid 1000)", uid);
  const files = docker("exec", container, "ls", "-A", "/app").split("\n");
  check(
    files.join() === "main.js,main.js.map",
    "the image holds the bundle and nothing else of ours",
    files,
  );
  const write = execStatus(container, "touch", "/app/main.js");
  check(write !== 0, "the server can't change its own code", write);

  const docId = randomUUID();
  const join = () => connectClient({ port: 4444, docId, token: tokenFor(keys, docId) });
  const joinedAt = Date.now() / 1000;
  const [a, b] = [join(), join()];
  await Promise.all([a.handshake, b.handshake]);
  a.doc.getText("content").insert(0, "from the container");
  await a.waitUntilSynced();
  await b.waitFor((m) => m.type === "sync-update");
  const text = b.doc.getText("content").toString();
  check(text === "from the container", "two clients sync through the container", text);

  // Prometheus keeps data between runs, so only a sample taken since the
  // clients joined counts: an earlier container's would hide a broken scrape.
  const metric = 'lockstep_sync_connections_opened_total{runs_in="container"}';
  const opened = await query(`${metric} >= 2 and timestamp(${metric}) >= ${joinedAt}`);
  check(opened === 2, "Prometheus scrapes the container's metrics", opened);

  compose("stop", "sync");
  const codes = (await Promise.all([a.closed, b.closed])).map((c) => c.code);
  check(codes.join() === "1012,1012", "stopping it drains: clients are closed with 1012", codes);
  const exit = docker("inspect", container, "--format", "{{.State.ExitCode}}");
  check(exit === "0", "the server exits 0 after the drain", exit);
}

const prometheusWasUp = compose("ps", "-q", "--status", "running", "prometheus") !== "";
let failure: unknown;
try {
  await run();
} catch (error) {
  failure = error;
  const { stderr } = error as { stderr?: string };
  console.error(
    `✗ ${error instanceof Error ? error.message : error}${stderr ? `\n${stderr}` : ""}`,
  );
  console.error(compose("logs", "--no-color", "--tail", "20", "sync"));
} finally {
  compose("rm", "--stop", "--force", ...(prometheusWasUp ? ["sync"] : ["sync", "prometheus"]));
}
console.log(failure === undefined ? "PASS check:image" : "FAIL check:image");
// Clients that never closed would keep the process alive after a failure.
process.exit(failure === undefined ? 0 : 1);
