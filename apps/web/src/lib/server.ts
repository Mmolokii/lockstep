import { createDatabase, type Database } from "@lockstep/db/client";
import type { EndedAccess } from "@lockstep/db/grants";
import { createRateLimiter, type RateLimiter } from "@lockstep/db/rate-limit";
import { type Auth, createAuth } from "./auth.ts";
import { type AuthConfig, authConfigFromEnv } from "./auth-config.ts";
import { logEvent } from "./log.ts";
import { issuerFromEnv, type TokenIssuer } from "./room-token.ts";
import { createSmokeTest, type SmokeTest, smokeConfigFromEnv } from "./smoke.ts";

/** What pages and routes need. */
export interface Server {
  readonly origin: string;
  readonly db: Database;
  readonly auth: Auth;
  readonly limit: RateLimiter;
  /** Undefined when there's no sync server, so documents can't be shared. */
  readonly rooms: TokenIssuer | undefined;
  /** Undefined unless this is a deployment that smoke-tests itself (ADR 0021). */
  readonly smoke: SmokeTest | undefined;
  /** Call it after every change that ended access. See `TokenIssuer`; true when there's no sync server. */
  tellEnded(ended: EndedAccess): Promise<boolean>;
  close(): Promise<void>;
}

export function createServer(config: AuthConfig, rooms?: TokenIssuer, smoke?: SmokeTest): Server {
  const { db, close } = createDatabase(config.databaseUrl, (error) =>
    logEvent("warn", "an idle database connection failed", error),
  );
  const limit = createRateLimiter(db, config.secret);
  return {
    origin: config.origin,
    db,
    auth: createAuth(config, db, limit),
    limit,
    rooms,
    smoke,
    tellEnded: async (ended) => rooms === undefined || rooms.tellEnded(ended),
    close,
  };
}

let current: { server: Server | undefined } | undefined;

/** This process's instance; undefined when sign-in is off. Read at run time, never while building. */
export function getServer(): Server | undefined {
  if (current === undefined) {
    const config = authConfigFromEnv(process.env);
    const smoke = smokeConfigFromEnv(process.env);
    current = {
      server:
        config &&
        createServer(config, issuerFromEnv(process.env), smoke && createSmokeTest(smoke, config)),
    };
  }
  return current.server;
}
