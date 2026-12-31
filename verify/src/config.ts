/** A deployment for `verify smoke` to test, as given: a missing setting is the scenario's to report. */
export interface SmokeTarget {
  readonly web: string | undefined;
  readonly sync: string | undefined;
  readonly release: string | undefined;
  /** Where GitHub Actions hands out ID tokens, and the job's right to ask. */
  readonly idTokenUrl: string | undefined;
  readonly idTokenBearer: string | undefined;
}

/**
 * Configuration shared by every verify command. Values come from the
 * environment (a root `.env` is loaded if present), with defaults that match
 * infra/docker-compose.yml and .env.example.
 */
export interface Config {
  /** Where scenarios create their throwaway databases. Undefined: servers keep documents in memory. */
  readonly databaseUrl: string | undefined;
  readonly postgres: { readonly host: string; readonly port: number };
  readonly redis: { readonly host: string; readonly port: number };
  readonly ports: Readonly<Record<string, number>>;
  readonly repo: string;
  /** Undefined: the smoke test starts the apps here instead. */
  readonly smoke: SmokeTarget | undefined;
}

function hostPort(url: string | undefined, fallback: { host: string; port: number }) {
  if (!url) return fallback;
  const u = new URL(url);
  return { host: u.hostname || fallback.host, port: Number(u.port) || fallback.port };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    databaseUrl: env.DATABASE_URL || "postgres://lockstep:lockstep@127.0.0.1:5432/lockstep",
    postgres: hostPort(env.DATABASE_URL, { host: "127.0.0.1", port: 5432 }),
    redis: hostPort(env.REDIS_URL, { host: "127.0.0.1", port: 6379 }),
    ports: {
      "web (WEB_PORT)": Number(env.WEB_PORT ?? 3000),
      "sync (SYNC_PORT)": Number(env.SYNC_PORT ?? 4444),
      "sync metrics (SYNC_METRICS_PORT)": Number(env.SYNC_METRICS_PORT ?? 9464),
    },
    repo: env.GITHUB_REPOSITORY ?? "Mmolokii/lockstep",
    // Any one of them, even empty: a variable missing on GitHub arrives as "". It
    // must fail the deploy, not quietly test a copy started here.
    smoke: ["SMOKE_WEB_URL", "SMOKE_SYNC_URL", "SMOKE_RELEASE"].some((n) => env[n] !== undefined)
      ? {
          web: env.SMOKE_WEB_URL,
          sync: env.SMOKE_SYNC_URL,
          release: env.SMOKE_RELEASE,
          idTokenUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
          idTokenBearer: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        }
      : undefined,
  };
}
