/** Settings for signing in (RFC 0003). */
export interface AuthConfig {
  readonly databaseUrl: string;
  readonly secret: string;
  /** The site's own origin, such as https://lockstep.example. */
  readonly origin: string;
  readonly githubClientId: string;
  readonly githubClientSecret: string;
}

const NAMES = [
  "BETTER_AUTH_URL",
  "BETTER_AUTH_SECRET",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
] as const;
/** Host names that never leave this machine. */
export const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Undefined (sign-in off) when none of the settings are there. If only some
 * are, or one is wrong, this throws, naming the setting and never its value.
 */
export function authConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): AuthConfig | undefined {
  const missing: string[] = NAMES.filter((name) => !env[name]);
  if (missing.length === NAMES.length) return undefined;
  if (!env.DATABASE_URL) missing.push("DATABASE_URL");
  if (missing.length > 0) throw new Error(`signing in also needs ${missing.join(", ")}`);
  const secret = env.BETTER_AUTH_SECRET as string;
  if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  return {
    databaseUrl: env.DATABASE_URL as string,
    secret,
    origin: parseOrigin(env.BETTER_AUTH_URL as string),
    githubClientId: env.GITHUB_CLIENT_ID as string,
    githubClientSecret: env.GITHUB_CLIENT_SECRET as string,
  };
}

function parseOrigin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || url.origin !== value) {
    throw new Error("BETTER_AUTH_URL must be an origin, such as https://lockstep.example");
  }
  // Over plain HTTP the session cookie would travel unencrypted, and without `Secure`.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error("BETTER_AUTH_URL must be https, except on this machine");
  }
  return url.origin;
}
