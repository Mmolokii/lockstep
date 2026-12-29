import { createPublicKey, type KeyObject, sign, verify } from "node:crypto";
import type { EndReason } from "@lockstep/db/store";
import { CLOSE_FOR } from "./ended-grants.ts";

/**
 * Room tokens (ADR 0006, format in ADR 0015): JWS compact serialisation,
 * signed with Ed25519 ("EdDSA", RFC 8037). `web` holds the private key; sync
 * servers hold only public keys, looked up by `kid`.
 *
 * The algorithm is fixed, not read from the token: a header naming anything
 * but EdDSA is rejected, which rules out algorithm-confusion attacks.
 */

export type TokenRole = "editor" | "viewer";

export interface RoomClaims {
  /** User ID. */
  sub: string;
  /** Document (room) ID. */
  doc: string;
  role: TokenRole;
  /** The access this token came from. When that ends, so does the token (RFC 0003). */
  grant: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
  /** Token ID, for audit and future revocation lists. */
  jti: string;
}

export type VerifyFailure =
  | "malformed"
  | "unsupported-algorithm"
  | "wrong-type"
  | "unknown-key"
  | "bad-signature"
  | "invalid-claims"
  | "expired";

export type VerifyResult = { ok: true; claims: RoomClaims } | { ok: false; reason: VerifyFailure };

/** What `web` says when access ends (RFC 0003). */
export interface EndedNotice {
  readonly grants: readonly string[];
  readonly reason: EndReason;
  /** Expiry, seconds since the epoch. */
  readonly exp: number;
}

export type VerifyNoticeResult =
  | { ok: true; notice: EndedNotice }
  | { ok: false; reason: VerifyFailure };

export interface TokenVerifier {
  verify(token: string): VerifyResult;
  verifyNotice(notice: string): VerifyNoticeResult;
}

const ROOM_TOKEN_TYPE = "JWT";
const NOTICE_TYPE = "lockstep-ended+jwt";
const PART = /^[A-Za-z0-9_-]+$/;
/** Tolerated clock difference between `web` and `sync`. */
const CLOCK_SKEW_SECONDS = 30;

function encodePart(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeJson(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseClaims(payload: unknown): RoomClaims | undefined {
  if (!isRecord(payload)) return undefined;
  const { sub, doc, role, grant, exp, jti } = payload;
  if (!nonEmpty(sub) || !nonEmpty(doc) || !nonEmpty(grant) || !nonEmpty(jti)) return undefined;
  if (role !== "editor" && role !== "viewer") return undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return undefined;
  return { sub, doc, role, grant, exp, jti };
}

function parseNotice(payload: unknown): EndedNotice | undefined {
  if (!isRecord(payload)) return undefined;
  const { grants, reason, exp } = payload;
  if (!Array.isArray(grants) || !grants.every(nonEmpty)) return undefined;
  if (typeof reason !== "string" || !Object.hasOwn(CLOSE_FOR, reason)) return undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return undefined;
  return { grants, reason: reason as EndReason, exp };
}

/**
 * @param publicKeys key ID → Ed25519 public key. Holding more than one key is
 *   how rotation works: the current key and the previous one.
 * @param now seconds since the epoch; injectable for tests.
 */
export function createTokenVerifier(
  publicKeys: ReadonlyMap<string, KeyObject>,
  now: () => number = () => Math.floor(Date.now() / 1000),
): TokenVerifier {
  for (const [kid, key] of publicKeys) {
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
      throw new Error(`room token key "${kid}" is not an Ed25519 public key`);
    }
  }
  /** `web` signs two things with one key, so each says what it is, and neither passes for the other. */
  function open<T extends { readonly exp: number }>(
    signed: string,
    type: string,
    parse: (payload: unknown) => T | undefined,
  ): { ok: true; payload: T } | { ok: false; reason: VerifyFailure } {
    const parts = signed.split(".");
    if (parts.length !== 3 || !parts.every((p) => PART.test(p))) {
      return { ok: false, reason: "malformed" };
    }
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    const header = decodeJson(headerPart);
    if (!isRecord(header)) return { ok: false, reason: "malformed" };
    if (header.alg !== "EdDSA") return { ok: false, reason: "unsupported-algorithm" };
    if (header.typ !== type) return { ok: false, reason: "wrong-type" };
    const key = typeof header.kid === "string" ? publicKeys.get(header.kid) : undefined;
    if (key === undefined) return { ok: false, reason: "unknown-key" };

    const signature = Buffer.from(signaturePart, "base64url");
    if (!verify(null, Buffer.from(`${headerPart}.${payloadPart}`), key, signature)) {
      return { ok: false, reason: "bad-signature" };
    }
    const payload = parse(decodeJson(payloadPart));
    if (payload === undefined) return { ok: false, reason: "invalid-claims" };
    if (payload.exp + CLOCK_SKEW_SECONDS <= now()) return { ok: false, reason: "expired" };
    return { ok: true, payload };
  }

  return {
    verify(token) {
      const result = open(token, ROOM_TOKEN_TYPE, parseClaims);
      return result.ok ? { ok: true, claims: result.payload } : result;
    },
    verifyNotice(notice) {
      const result = open(notice, NOTICE_TYPE, parseNotice);
      return result.ok ? { ok: true, notice: result.payload } : result;
    },
  };
}

function signAs(type: string, payload: object, privateKey: KeyObject, kid: string): string {
  const head = `${encodePart({ alg: "EdDSA", typ: type, kid })}.${encodePart(payload)}`;
  return `${head}.${sign(null, Buffer.from(head), privateKey).toString("base64url")}`;
}

/** Signs a room token, for tests and the verify CLI. `web` has its own: apps/web/src/lib/room-token.ts. */
export function signRoomToken(claims: RoomClaims, privateKey: KeyObject, kid: string): string {
  return signAs(ROOM_TOKEN_TYPE, claims, privateKey, kid);
}

/** Signs an "access ended" notice, for the same uses. */
export function signNotice(notice: EndedNotice, privateKey: KeyObject, kid: string): string {
  return signAs(NOTICE_TYPE, notice, privateKey, kid);
}

/**
 * Parses ROOM_TOKEN_PUBLIC_KEYS: a JSON object mapping key ID to a PEM
 * (SPKI) Ed25519 public key.
 */
export function parsePublicKeys(json: string): Map<string, KeyObject> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("ROOM_TOKEN_PUBLIC_KEYS must be a JSON object of key ID to PEM public key");
  }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0) {
    throw new Error("ROOM_TOKEN_PUBLIC_KEYS must name at least one key");
  }
  const keys = new Map<string, KeyObject>();
  for (const [kid, pem] of Object.entries(parsed)) {
    if (typeof pem !== "string") throw new Error(`room token key "${kid}" must be a PEM string`);
    keys.set(kid, createPublicKey(pem));
  }
  return keys;
}
