import { createDatabase, type Database } from "@lockstep/db/client";
import { createRateLimiter, type RateLimiter } from "@lockstep/db/rate-limit";
import { type Auth, createAuth } from "./auth.ts";
import { type AuthConfig, authConfigFromEnv } from "./auth-config.ts";
import { logEvent } from "./log.ts";

/** What pages and routes need. */
export interface Server {
  readonly origin: string;
  readonly db: Database;
  readonly auth: Auth;
  readonly limit: RateLimiter;
  close(): Promise<void>;
}

export function createServer(config: AuthConfig): Server {
  const { db, close } = createDatabase(config.databaseUrl, (error) =>
    logEvent("warn", "an idle database connection failed", error),
  );
  const limit = createRateLimiter(db, config.secret);
  return { origin: config.origin, db, auth: createAuth(config, db, limit), limit, close };
}

let current: { server: Server | undefined } | undefined;

/** This process's instance; undefined when sign-in is off. Read at run time, never while building. */
export function getServer(): Server | undefined {
  if (current === undefined) {
    const config = authConfigFromEnv(process.env);
    current = { server: config && createServer(config) };
  }
  return current.server;
}
