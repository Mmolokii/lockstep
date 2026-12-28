import { createPrivateKey, type KeyObject, randomUUID, sign } from "node:crypto";
import type { Role } from "@lockstep/db/schema";
import { LOOPBACK } from "./auth-config.ts";
import { can } from "./roles.ts";

/**
 * Room tokens (ADR 0006): what lets a browser into one document on the sync
 * server, which has only the public key. The format is ADR 0015's.
 */

/** Only for connecting, so it can be short. The client fetches one per connection. */
export const TOKEN_TTL_SECONDS = 300;

export interface Access {
  readonly userId: string;
  readonly docId: string;
  readonly role: Role;
  readonly grantId: string;
}

export interface TokenIssuer {
  /** Where browsers open the socket, e.g. wss://sync.lockstep.example. */
  readonly syncUrl: string;
  /** Check that the person has this access first. */
  issue(access: Access): string;
}

/**
 * Undefined (shared documents off) without SYNC_PUBLIC_URL. With it, a missing
 * or wrong setting throws, naming the setting and never its value.
 */
export function issuerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): TokenIssuer | undefined {
  const { SYNC_PUBLIC_URL: syncUrl, ROOM_TOKEN_KID: kid, ROOM_TOKEN_PRIVATE_KEY: der } = env;
  if (!syncUrl) return undefined;
  if (!kid || !der) {
    throw new Error("SYNC_PUBLIC_URL also needs ROOM_TOKEN_KID and ROOM_TOKEN_PRIVATE_KEY");
  }
  if (!/^wss?:\/\/[^/?#@]+$/.test(syncUrl) || !URL.canParse(syncUrl)) {
    throw new Error("SYNC_PUBLIC_URL must be a wss:// origin, with no path");
  }
  // Over ws:// the token and the document would travel unencrypted.
  if (syncUrl.startsWith("ws:") && !LOOPBACK.has(new URL(syncUrl).hostname)) {
    throw new Error("SYNC_PUBLIC_URL must be wss, except on this machine");
  }
  const key = privateKey(der);
  return {
    syncUrl,
    issue({ userId, docId, role, grantId }) {
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const body = `${part({ alg: "EdDSA", typ: "JWT", kid })}.${part({
        sub: userId,
        doc: docId,
        // The sync server knows two roles. An owner's other rights are used here, in `web`.
        role: can(role, "files.edit") ? "editor" : "viewer",
        grant: grantId,
        exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
        jti: randomUUID(),
      })}`;
      return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
    },
  };
}

function privateKey(der: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey({ key: Buffer.from(der, "base64"), format: "der", type: "pkcs8" });
  } catch {
    // Node's own message could describe the key.
  }
  if (key?.asymmetricKeyType !== "ed25519") {
    throw new Error("ROOM_TOKEN_PRIVATE_KEY must be a base64 PKCS#8 Ed25519 key");
  }
  return key;
}
