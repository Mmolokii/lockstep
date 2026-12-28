// Builds and starts the web app for the suite, with a database of its own and
// a fake GitHub. The fake is loaded from here, so the app has no switch that
// could turn it on in production. Needs `pnpm infra:up`.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { migrateDatabase } from "@lockstep/db";
import { asRole, recreateTestDatabase } from "@lockstep/db/testing";

const web = join(import.meta.dirname, "..", "..", "apps", "web");
const next = createRequire(join(web, "package.json")).resolve("next/dist/bin/next");

const database = await recreateTestDatabase("lockstep_e2e");
await migrateDatabase(database);
// The app gets only what its role may do.
const DATABASE_URL = asRole(database, "lockstep_web");

function run(...args: string[]): Promise<number> {
  const child = spawn(process.execPath, args, {
    cwd: web,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL },
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

process.exitCode = await run(next, "build");
if (process.exitCode === 0) {
  const fake = join(web, "src", "testing", "fake-github.ts");
  const port = process.env.WEB_PORT ?? "3000";
  process.exitCode = await run("--import", fake, next, "start", "--port", port);
}
