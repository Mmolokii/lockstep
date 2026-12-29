import type { Database } from "@lockstep/db/client";
import type { RateLimiter } from "@lockstep/db/rate-limit";
import { accounts, sessions, users, verifications } from "@lockstep/db/schema";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { AuthConfig } from "./auth-config.ts";
import { logEvent, withoutValues } from "./log.ts";
import { displayName } from "./names.ts";

export interface User {
  readonly id: string;
  readonly name: string;
  readonly githubLogin: string;
}

export interface Auth {
  /** Answers a request to /api/auth/…. */
  handle(request: Request): Promise<Response>;
  /** Who sent a request with these headers, if they're signed in. */
  userFrom(headers: Headers): Promise<User | undefined>;
}

const BASE_PATH = "/api/auth";

/**
 * The parts of better-auth that Lockstep uses. The rest of its API, such as
 * changing a profile or reading provider tokens, isn't reachable.
 */
const ROUTES = new Set([
  `POST ${BASE_PATH}/sign-in/social`,
  `GET ${BASE_PATH}/callback/github`,
  `POST ${BASE_PATH}/sign-out`,
]);

interface GitHubProfile {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
  readonly avatar_url: string;
}

async function gitHubUser(accessToken: string | undefined): Promise<GitHubProfile | null> {
  const response = await fetch("https://api.github.com/user", {
    headers: { authorization: `Bearer ${accessToken}`, "user-agent": "lockstep" },
  });
  return response.ok ? ((await response.json()) as GitHubProfile) : null;
}

const notFound = () => Response.json({ error: "not found" }, { status: 404 });

/** GitHub is the only way in, and sessions live in Postgres (RFC 0003). */
export function createAuth(config: AuthConfig, db: Database, limit: RateLimiter): Auth {
  const log = (level: string, msg: string, ...details: unknown[]) =>
    logEvent(level === "error" ? "error" : "warn", `auth: ${msg}`, ...details);

  // GitHub's tokens are used once, during sign-in, and then dropped. The database
  // refuses them (schema.ts), so forgetting this would make sign-in fail.
  const withoutTokens = async <T extends object>(account: T) => ({
    data: {
      ...account,
      accessToken: undefined,
      refreshToken: undefined,
      idToken: undefined,
      accessTokenExpiresAt: undefined,
      refreshTokenExpiresAt: undefined,
    },
  });

  const auth = betterAuth({
    baseURL: config.origin,
    basePath: BASE_PATH,
    secret: config.secret,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: users, session: sessions, account: accounts, verification: verifications },
    }),
    telemetry: { enabled: false },
    logger: { level: "warn", log },
    // Otherwise better-auth prints unexpected errors whole, past the logger above.
    onAPIError: { throw: true },
    advanced: {
      database: { generateId: "uuid" },
      // Stated, because better-auth skips this check when NODE_ENV is "test".
      disableOriginCheck: false,
    },
    // Only GitHub's answer can set it: the route that edits a profile isn't in ROUTES.
    user: { additionalFields: { githubLogin: { type: "string", required: true } } },
    session: {
      // Pages can read a session but not renew its cookie, so it isn't renewed at all.
      expiresIn: 7 * 24 * 60 * 60,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
    },
    // One GitHub account is one user. Matching by email could hand an account
    // to whoever holds the address next.
    account: { accountLinking: { enabled: false } },
    socialProviders: {
      github: {
        clientId: config.githubClientId,
        clientSecret: config.githubClientSecret,
        // No scopes: a public profile is all Lockstep reads.
        disableDefaultScope: true,
        overrideUserInfoOnSignIn: true,
        getUserInfo: async ({ accessToken }) => {
          const profile = await gitHubUser(accessToken);
          if (profile === null) return null;
          return {
            user: {
              name: displayName(profile.name, profile.login),
              githubLogin: profile.login,
              image: profile.avatar_url,
              // .invalid never resolves (RFC 2606).
              email: `${profile.id}@github.invalid`,
              emailVerified: false,
            },
            data: profile as never,
          };
        },
      },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 60,
      customStorage: { consume: limit },
    },
    databaseHooks: {
      account: { create: { before: withoutTokens }, update: { before: withoutTokens } },
      session: {
        create: {
          before: async (session) => ({
            data: { ...session, ipAddress: undefined, userAgent: undefined },
          }),
        },
      },
    },
  });

  return {
    async handle(request) {
      const { pathname } = new URL(request.url);
      if (!ROUTES.has(`${request.method} ${pathname}`)) return notFound();
      try {
        return await auth.handler(request);
      } catch (error) {
        log("error", "a request failed", error);
        return Response.json({ error: "something went wrong" }, { status: 500 });
      }
    },
    async userFrom(headers) {
      const session = await withoutValues("reading a session", () =>
        auth.api.getSession({ headers }),
      );
      if (session === null) return undefined;
      const { id, name, githubLogin } = session.user as User;
      return { id, name, githubLogin };
    },
  };
}
