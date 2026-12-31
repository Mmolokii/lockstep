import { createHmac } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { logEvent } from "./log.ts";
import { uuidV4 } from "./uuid.ts";

/**
 * How the deploy's smoke test gets a room token (ADR 0021). It has no account
 * and no stored secret: GitHub signs a statement about the job that's running,
 * and only this repository's deploy workflow, on main, deploying to this
 * environment, gets a token. The token opens one document, which belongs to nobody.
 */

const ISSUER = "https://token.actions.githubusercontent.com";
const WORKFLOW = "/.github/workflows/deploy.yml@refs/heads/main";

export interface SmokeConfig {
  /** GitHub's name for the environment this app is, such as staging. */
  readonly environment: string;
  /** GitHub's numeric ID. A name can be given up and taken by someone else. */
  readonly repositoryId: string;
}

export interface SmokeTest {
  /** The one document the smoke test may open. */
  readonly docId: string;
  /** Whether this Authorization header holds GitHub's word that our deploy is asking. */
  allows(authorization: string | null): Promise<boolean>;
}

/** Undefined (off) when neither setting is there. With only one, this throws. */
export function smokeConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): SmokeConfig | undefined {
  const { SMOKE_ENVIRONMENT: environment, SMOKE_REPOSITORY_ID: repositoryId } = env;
  if (!environment && !repositoryId) return undefined;
  if (!environment || !repositoryId) {
    throw new Error("the smoke test needs both SMOKE_ENVIRONMENT and SMOKE_REPOSITORY_ID");
  }
  if (!/^\d+$/.test(repositoryId)) {
    throw new Error("SMOKE_REPOSITORY_ID must be the repository's number, not its name");
  }
  return { environment, repositoryId };
}

export function createSmokeTest(
  { environment, repositoryId }: SmokeConfig,
  { origin, secret }: { readonly origin: string; readonly secret: string },
): SmokeTest {
  // Fetched when first needed, then kept. An unknown key ID fetches again, at most every 30 s.
  const keys = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`));
  const expected: Readonly<Record<string, (value: unknown) => boolean>> = {
    repository_id: (value) => value === repositoryId,
    ref: (value) => value === "refs/heads/main",
    environment: (value) => value === environment,
    event_name: (value) => value === "push" || value === "workflow_dispatch",
    workflow_ref: (value) => typeof value === "string" && value.endsWith(WORKFLOW),
  };
  // Not a constant: this file is public, so someone could make a document with that ID first.
  const id = createHmac("sha256", secret).update("smoke-test document").digest();
  return {
    docId: uuidV4((bytes) => bytes.set(id.subarray(0, bytes.length))),
    async allows(authorization) {
      const proof = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
      if (proof === undefined) return false;
      try {
        const { payload } = await jwtVerify(proof, keys, {
          issuer: ISSUER,
          // This site only, so a proof made for staging is worth nothing at production.
          audience: origin,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "iat"],
          maxTokenAge: "10m",
          clockTolerance: 30,
        });
        const wrong = Object.keys(expected).filter((name) => !expected[name]?.(payload[name]));
        if (wrong.length === 0) return true;
        logEvent("warn", `a smoke test was refused: wrong ${wrong.join(", ")}`);
      } catch (error) {
        // Also when GitHub's keys can't be fetched: no proof, no token.
        logEvent("warn", "a smoke test was refused", error);
      }
      return false;
    },
  };
}
