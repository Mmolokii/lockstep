import { createPrivateKey, type KeyObject, randomUUID, sign } from "node:crypto";

/**
 * Anonymous room tokens: the M3 stopgap (#46) until sign-in and real
 * membership arrive with the room-token endpoint (#72, M5).
 *
 * The format is ADR 0015's (JWS compact, EdDSA), so the sync server verifies
 * these exactly as it will verify M5's. What's missing is *who*: anyone who
 * can reach the endpoint gets an editor token for any document. So it's off
 * unless LOCKSTEP_ANONYMOUS_TOKENS=1 and a private key are both set, and
 * must never be switched on in a deployment with data worth protecting.
 * Tracked for removal in #149.
 */

/** Room tokens live 5 minutes (ADR 0006); the client fetches a fresh one per connection. */
export const TOKEN_TTL_SECONDS = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isDocId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export interface TokenIssuer {
  /** Where browsers open the socket, e.g. ws://127.0.0.1:4444. */
  readonly syncUrl: string;
  issue(docId: string, nowSeconds?: number): string;
}

/**
 * Reads the issuer's settings. Undefined (feature off) unless
 * LOCKSTEP_ANONYMOUS_TOKENS is exactly "1". Once on, a missing or bad
 * setting throws, so a misconfiguration is loud rather than a silent 404.
 */
export function issuerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): TokenIssuer | undefined {
  if (env.LOCKSTEP_ANONYMOUS_TOKENS !== "1") return undefined;
  const kid = env.ROOM_TOKEN_KID;
  const der = env.ROOM_TOKEN_PRIVATE_KEY;
  const syncUrl = env.SYNC_PUBLIC_URL;
  if (!kid || !der || !syncUrl) {
    throw new Error(
      "LOCKSTEP_ANONYMOUS_TOKENS=1 needs ROOM_TOKEN_KID, ROOM_TOKEN_PRIVATE_KEY and SYNC_PUBLIC_URL (pnpm keys:dev)",
    );
  }
  if (!/^wss?:\/\/[^/?#]+$/.test(syncUrl)) {
    throw new Error("SYNC_PUBLIC_URL must be a ws:// or wss:// origin, with no path");
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(der, "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("ROOM_TOKEN_PRIVATE_KEY must be a base64 PKCS#8 Ed25519 key (pnpm keys:dev)");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("ROOM_TOKEN_PRIVATE_KEY must be an Ed25519 key");
  }
  return {
    syncUrl,
    issue(docId, nowSeconds = Math.floor(Date.now() / 1000)) {
      if (!isDocId(docId)) throw new Error("not a document ID");
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const head = `${part({ alg: "EdDSA", typ: "JWT", kid })}.${part({
        sub: `anonymous:${randomUUID()}`,
        doc: docId,
        role: "editor",
        exp: nowSeconds + TOKEN_TTL_SECONDS,
        jti: randomUUID(),
      })}`;
      return `${head}.${sign(null, Buffer.from(head), key).toString("base64url")}`;
    },
  };
}

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /api/room-token with `{"doc": "<uuid>"}` → `{"token", "url"}`.
 *
 * - 404 while anonymous tokens are off, so the page stays local-only.
 * - The body must be `application/json`. A cross-site page can't send that
 *   without a CORS preflight, which this route never answers, so other
 *   sites can't mint tokens through a visitor's browser.
 * - The token travels in the response body, never a URL, and isn't cached.
 */
export async function respondWithToken(
  request: Request,
  issuer: TokenIssuer | undefined,
): Promise<Response> {
  if (issuer === undefined) {
    return Response.json(
      { error: "anonymous room tokens are off" },
      { status: 404, headers: NO_STORE },
    );
  }
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return Response.json({ error: "send application/json" }, { status: 415, headers: NO_STORE });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }
  const doc =
    typeof body === "object" && body !== null ? (body as { doc?: unknown }).doc : undefined;
  if (!isDocId(doc)) {
    return Response.json(
      { error: "doc must be a lowercase UUID" },
      { status: 400, headers: NO_STORE },
    );
  }
  return Response.json({ token: issuer.issue(doc), url: issuer.syncUrl }, { headers: NO_STORE });
}
