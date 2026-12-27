// Helpers for integration tests, here and in packages that use the database.
import { randomUUID } from "node:crypto";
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

async function admin(connectionString: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}
