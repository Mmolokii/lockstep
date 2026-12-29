import { generateKeyPairSync } from "node:crypto";
import { migrateDatabase } from "@lockstep/db";
import { createPostgresStore } from "@lockstep/db/store";
import { asRole, createTestDatabase } from "@lockstep/db/testing";
import { createTokenVerifier, startSyncServer } from "@lockstep/sync";
import { vi } from "vitest";
import { getServer, type Server } from "../lib/server.ts";
import { signInAs } from "./sign-in.ts";

export const ORIGIN = "https://lockstep.example";

export interface Person {
  readonly id: string;
  readonly cookie: string;
}

/** What the routes run on, for real: settings, sessions, Postgres and the sync server. Only GitHub is fake. */
export async function startApp() {
  const database = await createTestDatabase();
  await migrateDatabase(database.url);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeys = new Map([["test", publicKey]]);
  const store = createPostgresStore({ connectionString: asRole(database.url, "lockstep_sync") });
  const verifier = createTokenVerifier(publicKeys);
  // The usual minute between checks, so what closes sockets sooner is the notice.
  const sync = await startSyncServer({ port: 0, verifier, store, flushIntervalMs: 10 });
  const env = {
    // With only what the web role may do, as in production.
    DATABASE_URL: asRole(database.url, "lockstep_web"),
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: "s".repeat(32),
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    SYNC_PUBLIC_URL: `ws://127.0.0.1:${sync.port}`,
    ROOM_TOKEN_KID: "test",
    ROOM_TOKEN_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const server = getServer() as Server;
  return {
    server,
    /** The database without the web role's limits. */
    databaseUrl: database.url,
    sync,
    store,
    verifier,
    person: async (id: number, login: string): Promise<Person> => {
      const cookie = await signInAs(server, { id, login, name: login });
      const user = await server.auth.userFrom(new Headers({ cookie }));
      return { cookie, id: user?.id as string };
    },
    close: async () => {
      vi.unstubAllEnvs();
      await server.close();
      await sync.close();
      await store.close();
      await database.drop();
    },
  };
}

/** A request as a browser on the site would send it. */
export const request = (method: string, cookie: string, body: string, headers = {}) =>
  new Request(`${ORIGIN}/api`, {
    method,
    headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...headers },
    body,
  });
