// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { createTokenVerifier } from "@lockstep/sync";
import { describe, expect, it } from "vitest";
import { isDocId, issuerFromEnv, respondWithToken, TOKEN_TTL_SECONDS } from "./room-token.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const ENV = {
  LOCKSTEP_ANONYMOUS_TOKENS: "1",
  ROOM_TOKEN_KID: "test-key",
  ROOM_TOKEN_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  SYNC_PUBLIC_URL: "ws://127.0.0.1:4444",
};
// The sync server's own verifier: what M3's server will accept.
const verifier = createTokenVerifier(new Map([["test-key", publicKey]]));

function post(body: unknown, contentType = "application/json"): Request {
  return new Request("http://localhost/api/room-token", {
    method: "POST",
    headers: { "content-type": contentType },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("issuerFromEnv", () => {
  it("is off unless LOCKSTEP_ANONYMOUS_TOKENS is exactly 1", () => {
    expect(issuerFromEnv({})).toBeUndefined();
    expect(issuerFromEnv({ ...ENV, LOCKSTEP_ANONYMOUS_TOKENS: "true" })).toBeUndefined();
    expect(issuerFromEnv({ ...ENV, LOCKSTEP_ANONYMOUS_TOKENS: "0" })).toBeUndefined();
  });

  it("fails loudly when switched on without its settings", () => {
    for (const missing of ["ROOM_TOKEN_KID", "ROOM_TOKEN_PRIVATE_KEY", "SYNC_PUBLIC_URL"]) {
      expect(() => issuerFromEnv({ ...ENV, [missing]: undefined })).toThrow(/pnpm keys:dev/);
    }
    for (const url of ["http://x:1", "ws://x:1/path", "ws://x?token=1", "x:1"]) {
      expect(() => issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: url })).toThrow(/origin/);
    }
    expect(() => issuerFromEnv({ ...ENV, ROOM_TOKEN_PRIVATE_KEY: "bm90IGEga2V5" })).toThrow(
      /base64 PKCS#8/,
    );
    // Any key that isn't Ed25519 is refused; P-256 stands in for "the wrong type".
    const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    expect(() =>
      issuerFromEnv({
        ...ENV,
        ROOM_TOKEN_PRIVATE_KEY: p256.export({ type: "pkcs8", format: "der" }).toString("base64"),
      }),
    ).toThrow(/Ed25519/);
  });

  it("issues 5-minute editor tokens the sync server's verifier accepts, each with its own IDs", () => {
    const issuer = issuerFromEnv(ENV);
    if (issuer === undefined) throw new Error("issuer is off");
    expect(issuer.syncUrl).toBe("ws://127.0.0.1:4444");
    const now = Math.floor(Date.now() / 1000);
    const a = verifier.verify(issuer.issue(DOC, now));
    const b = verifier.verify(issuer.issue(DOC, now));
    if (!a.ok || !b.ok) throw new Error("rejected");
    expect(a.claims).toMatchObject({ doc: DOC, role: "editor", exp: now + TOKEN_TTL_SECONDS });
    expect(a.claims.sub).toMatch(/^anonymous:[0-9a-f-]{36}$/);
    expect(a.claims.jti).not.toBe(b.claims.jti);
    expect(a.claims.sub).not.toBe(b.claims.sub);
    // An old token is refused by the server: the TTL is real.
    expect(verifier.verify(issuer.issue(DOC, now - TOKEN_TTL_SECONDS - 120))).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(() => issuer.issue("not-a-uuid")).toThrow(/document ID/);
  });

  it("checks document IDs the way the sync server's room path does", () => {
    expect(isDocId(DOC)).toBe(true);
    expect(isDocId(DOC.toUpperCase())).toBe(false);
    expect(isDocId(`${DOC}x`)).toBe(false);
    expect(isDocId(42)).toBe(false);
  });
});

describe("respondWithToken", () => {
  const issuer = issuerFromEnv(ENV);

  it("answers 404 while anonymous tokens are off", async () => {
    const res = await respondWithToken(post({ doc: DOC }), undefined);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("returns a token and the sync URL in the body, never cached", async () => {
    const res = await respondWithToken(post({ doc: DOC }), issuer);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { token: string; url: string };
    expect(body.url).toBe("ws://127.0.0.1:4444");
    const result = verifier.verify(body.token);
    expect(result.ok && result.claims.doc).toBe(DOC);
  });

  it("refuses anything but a JSON body naming a document", async () => {
    expect((await respondWithToken(post({ doc: DOC }, "text/plain"), issuer)).status).toBe(415);
    expect((await respondWithToken(post("{nope", "application/json"), issuer)).status).toBe(400);
    expect((await respondWithToken(post({ doc: "x" }), issuer)).status).toBe(400);
    expect((await respondWithToken(post(null), issuer)).status).toBe(400);
    expect((await respondWithToken(post({}), issuer)).status).toBe(400);
  });
});
