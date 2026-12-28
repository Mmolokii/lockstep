// What `web` uses. The sync server has its own SQL in store.ts.
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

export type Database = NodePgDatabase;

export interface DatabaseClient {
  readonly db: Database;
  close(): Promise<void>;
}

/** `onIdleError` hears about idle connections that fail; the pool replaces them. */
export function createDatabase(
  connectionString: string,
  onIdleError: (error: Error) => void = () => undefined,
): DatabaseClient {
  // Few connections: `web` runs as many small instances.
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
  });
  // Unhandled, this event would end the process.
  pool.on("error", onIdleError);
  return { db: drizzle(pool), close: () => pool.end() };
}
