import { generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import { SignJWT } from "jose";

/** GitHub's side of proving which workflow is running, for tests. Nothing in the app imports it. */

export const JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
export const REPOSITORY_ID = "1472873218";

export interface FakeGitHubKeys {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwks: { readonly keys: object[] };
}

export function githubKeys(kid = "github-1"): FakeGitHubKeys {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
  return { kid, privateKey, jwks: { keys: [jwk] } };
}

/** The claims our deploy job gets. `over` changes some; undefined leaves one out. */
export function deployClaims(audience: string, over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: audience,
    sub: "repo:Mmolokii/lockstep:environment:staging",
    repository: "Mmolokii/lockstep",
    repository_id: REPOSITORY_ID,
    ref: "refs/heads/main",
    environment: "staging",
    event_name: "push",
    workflow_ref: "Mmolokii/lockstep/.github/workflows/deploy.yml@refs/heads/main",
    jti: randomUUID(),
    iat: now,
    nbf: now - 5,
    exp: now + 300,
    ...over,
  };
}

export const signProof = (claims: Record<string, unknown>, { kid, privateKey }: FakeGitHubKeys) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", typ: "JWT", kid }).sign(privateKey);
