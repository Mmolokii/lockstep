import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import {
  createTokenVerifier,
  type EndedNotice,
  parsePublicKeys,
  signNotice,
  signRoomToken,
} from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair("k1");
const NOW = 1_800_000_000;
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]), () => NOW);
const claims = {
  sub: "u1",
  doc: DOC,
  role: "editor" as const,
  grant: "g1",
  exp: NOW + 300,
  jti: "j1",
};

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const reason = (token: string) => {
  const result = verifier.verify(token);
  return result.ok ? "ok" : result.reason;
};

describe("room tokens", () => {
  it("accepts a token signed by a known key and returns its claims", () => {
    const token = signRoomToken(claims, keys.privateKey, keys.kid);
    expect(verifier.verify(token)).toEqual({ ok: true, claims });
  });

  it("drops claims it doesn't know", () => {
    const token = signRoomToken({ ...claims, admin: true } as typeof claims, keys.privateKey, "k1");
    expect(verifier.verify(token)).toEqual({ ok: true, claims });
  });

  it("rejects malformed tokens", () => {
    expect(reason("")).toBe("malformed");
    expect(reason("a.b")).toBe("malformed");
    expect(reason("a.b.c.d")).toBe("malformed");
    expect(reason("a.b=.c")).toBe("malformed");
    expect(reason("bm90IGpzb24.e30.c2ln")).toBe("malformed"); // header isn't JSON
    expect(reason(`${b64([1])}.e30.c2ln`)).toBe("malformed"); // header isn't an object
  });

  it("rejects any algorithm but EdDSA, including none and HMAC", () => {
    const body = b64(claims);
    expect(reason(`${b64({ alg: "none", kid: "k1" })}.${body}.c2ln`)).toBe("unsupported-algorithm");
    // An HMAC token keyed with the public key: the classic algorithm-confusion forgery.
    const head = `${b64({ alg: "HS256", kid: "k1" })}.${body}`;
    const pem = keys.publicKey.export({ type: "spki", format: "pem" });
    const mac = createHmac("sha256", pem).update(head).digest("base64url");
    expect(reason(`${head}.${mac}`)).toBe("unsupported-algorithm");
  });

  it("rejects anything else signed with the same key", () => {
    for (const typ of ["lockstep-ended+jwt", "jwt", undefined]) {
      const head = `${b64({ alg: "EdDSA", typ, kid: "k1" })}.${b64(claims)}`;
      expect(reason(`${head}.${signHead(head)}`)).toBe("wrong-type");
    }
  });

  it("rejects an unknown or missing key ID", () => {
    expect(reason(signRoomToken(claims, keys.privateKey, "k2"))).toBe("unknown-key");
    const noKid = `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64(claims)}.c2ln`;
    expect(reason(noKid)).toBe("unknown-key");
  });

  it("rejects a bad signature: another key, or a tampered payload", () => {
    const other = generateKeyPair("k1");
    expect(reason(signRoomToken(claims, other.privateKey, "k1"))).toBe("bad-signature");
    const [h, , s] = signRoomToken(claims, keys.privateKey, "k1").split(".");
    expect(reason(`${h}.${b64({ ...claims, role: "editor", doc: "other" })}.${s}`)).toBe(
      "bad-signature",
    );
    const viewer = signRoomToken({ ...claims, role: "viewer" }, keys.privateKey, "k1");
    const [vh, vp] = viewer.split(".");
    const [, , editorSig] = signRoomToken(claims, keys.privateKey, "k1").split(".");
    expect(reason(`${vh}.${vp}.${editorSig}`)).toBe("bad-signature");
  });

  it("rejects missing or mistyped claims even when signed", () => {
    const bad = [
      { ...claims, sub: "" },
      { ...claims, doc: 7 },
      { ...claims, jti: undefined },
      { ...claims, role: "owner" },
      { ...claims, grant: undefined },
      { ...claims, grant: "" },
      { ...claims, exp: "soon" },
      { ...claims, exp: 1.5 },
    ];
    for (const c of bad) {
      expect(reason(signRoomToken(c as typeof claims, keys.privateKey, "k1"))).toBe(
        "invalid-claims",
      );
    }
    const notObject = `${b64({ alg: "EdDSA", typ: "JWT", kid: "k1" })}.${b64("x")}`;
    expect(reason(`${notObject}.${signHead(notObject)}`)).toBe("invalid-claims");
  });

  it("rejects an expired token, allowing 30 s of clock skew", () => {
    const at = (exp: number) => reason(signRoomToken({ ...claims, exp }, keys.privateKey, "k1"));
    expect(at(NOW - 29)).toBe("ok");
    expect(at(NOW - 30)).toBe("expired");
  });

  it("accepts tokens from any configured key, which is how rotation works", () => {
    const next = generateKeyPair("k2");
    const both = createTokenVerifier(
      new Map([
        ["k1", keys.publicKey],
        ["k2", next.publicKey],
      ]),
      () => NOW,
    );
    expect(both.verify(signRoomToken(claims, keys.privateKey, "k1")).ok).toBe(true);
    expect(both.verify(signRoomToken(claims, next.privateKey, "k2")).ok).toBe(true);
  });

  it("refuses to start with a key that isn't an Ed25519 public key", () => {
    // Any non-Ed25519 public key will do; P-256 is quick to generate.
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() => createTokenVerifier(new Map([["e", ec.publicKey]]))).toThrow(/not an Ed25519/);
    expect(() => createTokenVerifier(new Map([["p", keys.privateKey]]))).toThrow(/not an Ed25519/);
  });

  it("uses the real clock by default", () => {
    const real = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));
    expect(real.verify(tokenFor(keys, DOC)).ok).toBe(true);
    expect(real.verify(tokenFor(keys, DOC, "viewer", { exp: 1 })).ok).toBe(false);
  });
});

describe("an ended-access notice", () => {
  const notice = { grants: ["g1", "g2"], reason: "removed", exp: NOW + 60 } as const;
  const sealed = (payload: object) => signNotice(payload as EndedNotice, keys.privateKey, "k1");

  it("is accepted with its grants and reason", () => {
    expect(verifier.verifyNotice(sealed(notice))).toEqual({ ok: true, notice });
  });

  it("can't be used as a room token, nor a room token as one", () => {
    const wrong = { ok: false, reason: "wrong-type" };
    expect(verifier.verify(sealed({ ...claims, ...notice }))).toEqual(wrong);
    const token = signRoomToken({ ...claims, ...notice }, keys.privateKey, "k1");
    expect(verifier.verifyNotice(token)).toEqual(wrong);
  });

  it("is refused when old or incomplete", () => {
    expect(verifier.verifyNotice(sealed({ ...notice, exp: NOW - 29 })).ok).toBe(true);
    for (const [change, reason] of [
      [{ exp: NOW - 30 }, "expired"],
      [{ exp: undefined }, "invalid-claims"],
      [{ grants: "g1" }, "invalid-claims"],
      [{ grants: ["g1", 2] }, "invalid-claims"],
      [{ reason: "constructor" }, "invalid-claims"],
      [{ reason: undefined }, "invalid-claims"],
    ] as const) {
      const result = verifier.verifyNotice(sealed({ ...notice, ...change }));
      expect([change, result]).toEqual([change, { ok: false, reason }]);
    }
  });
});

/** Signs an arbitrary `header.payload` with the test key, to reach checks after the signature. */
function signHead(head: string): string {
  return sign(null, Buffer.from(head), keys.privateKey).toString("base64url");
}

describe("ROOM_TOKEN_PUBLIC_KEYS", () => {
  it("parses a JSON object of key ID to PEM", () => {
    const parsed = parsePublicKeys(keys.env);
    expect([...parsed.keys()]).toEqual(["k1"]);
    expect(parsed.get("k1")?.asymmetricKeyType).toBe("ed25519");
  });

  it("explains what's wrong with a bad value", () => {
    expect(() => parsePublicKeys("not json")).toThrow(/must be a JSON object/);
    expect(() => parsePublicKeys("{}")).toThrow(/at least one key/);
    expect(() => parsePublicKeys("[]")).toThrow(/at least one key/);
    expect(() => parsePublicKeys('{"k":1}')).toThrow(/must be a PEM string/);
    expect(() => parsePublicKeys('{"k":"nope"}')).toThrow();
  });
});
