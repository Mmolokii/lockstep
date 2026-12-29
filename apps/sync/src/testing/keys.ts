import { generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import {
  type EndedNotice,
  type RoomClaims,
  signNotice,
  signRoomToken,
  type TokenRole,
} from "../tokens.ts";

export interface KeyPair {
  kid: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
  /** ROOM_TOKEN_PUBLIC_KEYS for a server process. */
  env: string;
}

/** A fresh Ed25519 key pair; tests and verify scenarios make one per run. */
export function generateKeyPair(kid = "test"): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { kid, publicKey, privateKey, env: JSON.stringify({ [kid]: pem }) };
}

/** A real signed token, valid for five minutes unless overridden. */
export function tokenFor(
  keys: KeyPair,
  doc: string,
  role: TokenRole = "editor",
  overrides: Partial<RoomClaims> = {},
): string {
  const claims: RoomClaims = {
    sub: "user-1",
    doc,
    role,
    grant: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 300,
    jti: randomUUID(),
    ...overrides,
  };
  return signRoomToken(claims, keys.privateKey, keys.kid);
}

/** A real signed "access ended" notice, valid for a minute unless overridden. */
export function noticeFor(
  keys: KeyPair,
  grants: readonly string[],
  overrides: Partial<EndedNotice> = {},
): string {
  const exp = Math.floor(Date.now() / 1000) + 60;
  return signNotice({ grants, reason: "removed", exp, ...overrides }, keys.privateKey, keys.kid);
}
