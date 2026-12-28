// Helpers for integration tests, here and in packages that use the database.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { promisify } from "node:util";
import pg from "pg";

/** Same default as .env.example and infra/docker-compose.yml. */
const DEFAULT_URL = "postgres://lockstep:lockstep@127.0.0.1:5432/lockstep";

export interface TestDatabase {
  readonly url: string;
  drop(): Promise<void>;
}

/** Creates an empty database for one test, so tests never share or touch real data. */
export async function createTestDatabase(
  baseUrl: string = process.env.DATABASE_URL ?? DEFAULT_URL,
): Promise<TestDatabase> {
  const name = `lockstep_test_${randomUUID().replaceAll("-", "")}`;
  await admin(baseUrl, `CREATE DATABASE ${name}`);
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => admin(baseUrl, `DROP DATABASE ${name} WITH (FORCE)`) };
}

/** The same database, with only what one service's role may do (migration 0004). */
export function asRole(url: string, role: "lockstep_web" | "lockstep_sync"): string {
  const limited = new URL(url);
  limited.searchParams.set("options", `-c role=${role}`);
  return limited.href;
}

/** Adds an empty document that no project owns, as the sync server's tests need. */
export function addTestDocument(url: string, docId: string): Promise<void> {
  return admin(url, "INSERT INTO documents (id) VALUES ($1)", [docId]);
}

/**
 * Replaces the database of this name with an empty one, and returns its URL.
 * For a suite whose servers may be killed before they could drop their own.
 */
export async function recreateTestDatabase(
  name: "lockstep_e2e",
  baseUrl: string = process.env.DATABASE_URL ?? DEFAULT_URL,
): Promise<string> {
  await admin(baseUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin(baseUrl, `CREATE DATABASE ${name}`);
  return testDatabaseUrl(name, baseUrl);
}

/** Where `recreateTestDatabase` puts it. */
export function testDatabaseUrl(
  name: "lockstep_e2e",
  baseUrl: string = process.env.DATABASE_URL ?? DEFAULT_URL,
): string {
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.href;
}

async function admin(
  connectionString: string,
  statement: string,
  values?: unknown[],
): Promise<void> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query(statement, values);
  } finally {
    await client.end();
  }
}

/** A Postgres of the test's own, so it can be stopped without disturbing anything else. */
export interface TestPostgres {
  readonly url: string;
  readonly container: string;
  /** Runs a docker command, such as `stop` or `pause`, on the container. */
  docker(command: string, ...args: string[]): Promise<void>;
  /** Runs one query on a connection of its own. */
  query<T extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<T[]>;
  /** Waits until Postgres answers. */
  ready(): Promise<void>;
  /** Removes the container and starts a new one, which has only the volume to go on. */
  replace(): Promise<void>;
  /** Deletes the container and its data. */
  remove(): Promise<void>;
}

/** Starts the Postgres version the local stack uses, with an empty database. */
export async function startTestPostgres(): Promise<TestPostgres> {
  const compose = readFileSync(
    new URL("../../../infra/docker-compose.yml", import.meta.url),
    "utf8",
  );
  const image = /image: (postgres:\S+)/.exec(compose)?.[1];
  if (image === undefined) throw new Error("no postgres image in infra/docker-compose.yml");
  const run = promisify(execFile);
  // The container and its volume share the name.
  const name = `lockstep-test-${randomUUID()}`;
  const port = await freePort();
  const url = `postgres://lockstep:lockstep@127.0.0.1:${port}/lockstep`;
  const env = ["USER", "PASSWORD", "DB"].flatMap((v) => ["-e", `POSTGRES_${v}=lockstep`]);
  const create = () =>
    run("docker", [
      ...["run", "-d", "--name", name, "-p", `127.0.0.1:${port}:5432`],
      ...["-v", `${name}:/var/lib/postgresql`, ...env, image],
    ]);
  const postgres: TestPostgres = {
    url,
    container: name,
    docker: async (command, ...args) => {
      await run("docker", [command, ...args, name]);
    },
    query: (text, values) => query(url, text, values),
    ready: () => ready(url),
    replace: async () => {
      await run("docker", ["rm", "-f", name]);
      await create();
      await ready(url);
    },
    remove: async () => {
      await run("docker", ["rm", "-f", name]);
      await run("docker", ["volume", "rm", "-f", name]);
    },
  };
  try {
    await create();
    await postgres.ready();
  } catch (error) {
    await postgres.remove();
    throw error;
  }
  return postgres;
}

/** Chosen here rather than by Docker, which would pick a new one at each start. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function query<T extends pg.QueryResultRow>(
  connectionString: string,
  text: string,
  values?: unknown[],
): Promise<T[]> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1_000 });
  // Postgres may still be starting, and drops the connection.
  client.on("error", () => undefined);
  try {
    await client.connect();
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function ready(url: string): Promise<void> {
  const deadline = performance.now() + 30_000;
  for (;;) {
    try {
      await query(url, "SELECT 1");
      return;
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
