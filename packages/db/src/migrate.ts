import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { MIGRATIONS_FOLDER, readMigrations } from "./files.ts";
import { type AppliedMigration, planMigrations } from "./plan.ts";

/** Any constant works, as long as every migrator uses the same one. */
const LOCK_KEY = 5_059_059;

/**
 * Applies every new migration in one transaction and returns their names.
 * Deploys that overlap wait for each other. A migration that can't get a table
 * lock within 5 s fails, rather than blocking the live server's queries behind it.
 */
export async function migrateDatabase(
  connectionString: string,
  folder: string = MIGRATIONS_FOLDER,
): Promise<string[]> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    // Released when the connection closes, whatever happens in between.
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query("SET lock_timeout = '5s'");
    const pending = planMigrations(readMigrations(folder), await readApplied(client));
    if (pending.length > 0) await migrate(drizzle(client), { migrationsFolder: folder });
    return pending.map((m) => m.tag);
  } finally {
    await client.end();
  }
}

async function readApplied(client: pg.Client): Promise<AppliedMigration[]> {
  const table = await client.query<{ name: string | null }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') AS name",
  );
  if (!table.rows[0]?.name) return [];
  const rows = await client.query<{ hash: string; created_at: string }>(
    "SELECT hash, created_at FROM drizzle.__drizzle_migrations",
  );
  return rows.rows.map((r) => ({ hash: r.hash, when: Number(r.created_at) }));
}
