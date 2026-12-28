// @vitest-environment node
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Role } from "@lockstep/db/schema";
import { createTokenVerifier } from "@lockstep/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issuerFromEnv, TOKEN_TTL_SECONDS, type TokenIssuer } from "./room-token.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = (key: typeof privateKey) =>
  key.export({ type: "pkcs8", format: "der" }).toString("base64");
const ENV = {
  ROOM_TOKEN_KID: "test-key",
  ROOM_TOKEN_PRIVATE_KEY: der(privateKey),
  SYNC_PUBLIC_URL: "ws://127.0.0.1:4444",
};
// The sync server's own verifier, so a token both sides disagree on fails here.
const verifier = createTokenVerifier(new Map([["test-key", publicKey]]));
const issuer = issuerFromEnv(ENV) as TokenIssuer;
const access = {
  userId: randomUUID(),
  docId: randomUUID(),
  grantId: randomUUID(),
  role: "editor" as Role,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("issuerFromEnv", () => {
  it("is off without a sync server, even when there are keys", () => {
    expect(issuerFromEnv({})).toBeUndefined();
    expect(issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: "" })).toBeUndefined();
  });

  it.each(["ROOM_TOKEN_KID", "ROOM_TOKEN_PRIVATE_KEY"])("fails without %s", (name) => {
    expect(() => issuerFromEnv({ ...ENV, [name]: undefined })).toThrow(name);
  });

  it.each([
    "http://x:1",
    "wss://x/path",
    "wss://x?a=1",
    "wss://user@x",
    "x:1",
    "wss://",
    "ws://192.168.1.4:4444",
    "ws://sync.example",
  ])("refuses %s as the sync server's address", (url) => {
    expect(() => issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: url })).toThrow(/SYNC_PUBLIC_URL/);
  });

  it.each(["wss://sync.example", "ws://localhost:4444", "ws://[::1]:4444"])("allows %s", (url) => {
    expect(issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: url })?.syncUrl).toBe(url);
  });

  it("refuses any other kind of key, without repeating it", () => {
    const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    for (const key of ["bm90IGEga2V5", der(p256)]) {
      const read = () => issuerFromEnv({ ...ENV, ROOM_TOKEN_PRIVATE_KEY: key });
      expect(read).toThrow(/Ed25519/);
      expect(read).not.toThrow(key);
    }
  });
});

describe("a room token", () => {
  it.each<[Role, string]>([
    ["owner", "editor"],
    ["editor", "editor"],
    ["viewer", "viewer"],
  ])("lets an %s in as %s, for five minutes", (role, expected) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const result = verifier.verify(issuer.issue({ ...access, role }));
    expect(result).toEqual({
      ok: true,
      claims: {
        sub: access.userId,
        doc: access.docId,
        grant: access.grantId,
        role: expected,
        exp: 1_800_000_000 + 300,
        jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    });
    expect(TOKEN_TTL_SECONDS).toBe(300);
  });

  it("has an ID of its own, and stops working", () => {
    vi.useFakeTimers();
    const [a, b] = [issuer.issue(access), issuer.issue(access)];
    expect(a).not.toBe(b);
    // The sync server allows 30 s for clocks that differ.
    vi.advanceTimersByTime((TOKEN_TTL_SECONDS + 31) * 1000);
    expect(verifier.verify(a)).toEqual({ ok: false, reason: "expired" });
  });
});
