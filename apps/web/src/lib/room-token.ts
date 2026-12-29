import { createPrivateKey, type KeyObject, randomUUID, sign } from "node:crypto";
import type { EndedAccess } from "@lockstep/db/grants";
import type { Role } from "@lockstep/db/schema";
import { LOOPBACK } from "./auth-config.ts";
import { logEvent } from "./log.ts";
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
  /**
   * Tells the sync server that access has ended, so it closes those sockets at
   * once (ADR 0019). Do it after the change is committed. False if it may not
   * have heard: then its own check finds out within a minute.
   */
  tellEnded(ended: EndedAccess): Promise<boolean>;
}

const NOTICE_TTL_SECONDS = 60;
/** The person who made the change is waiting. */
export const NOTICE_TIMEOUT_MS = 2_000;
/** The sync server takes up to 64 KiB. This many come to about 27 KB. */
export const GRANTS_PER_NOTICE = 500;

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
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = (typ: string, payload: object) => {
    const body = `${part({ alg: "EdDSA", typ, kid })}.${part(payload)}`;
    return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
  };
  const inSeconds = (ttl: number) => Math.floor(Date.now() / 1000) + ttl;
  const noticeUrl = `${syncUrl.replace(/^ws/, "http")}/internal/ended-grants`;
  return {
    syncUrl,
    issue({ userId, docId, role, grantId }) {
      return signed("JWT", {
        sub: userId,
        doc: docId,
        // The sync server knows two roles. An owner's other rights are used here, in `web`.
        role: can(role, "files.edit") ? "editor" : "viewer",
        grant: grantId,
        exp: inSeconds(TOKEN_TTL_SECONDS),
        jti: randomUUID(),
      });
    },
    async tellEnded({ reason, grantIds }) {
      const signal = AbortSignal.timeout(NOTICE_TIMEOUT_MS);
      const send = async (grants: readonly string[]) => {
        const response = await fetch(noticeUrl, {
          method: "POST",
          // Its own type, so it can't pass for a room token, nor a room token for it.
          body: signed("lockstep-ended+jwt", {
            grants,
            reason,
            exp: inSeconds(NOTICE_TTL_SECONDS),
          }),
          cache: "no-store",
          redirect: "error",
          signal,
        });
        if (response.status !== 204) {
          throw Object.assign(new Error("refused"), { code: `HTTP ${response.status}` });
        }
      };
      const notices: Promise<void>[] = [];
      for (let i = 0; i < grantIds.length; i += GRANTS_PER_NOTICE) {
        notices.push(send(grantIds.slice(i, i + GRANTS_PER_NOTICE)));
      }
      const lost = (await Promise.allSettled(notices)).filter((n) => n.status === "rejected");
      if (lost.length === 0) return true;
      logEvent("warn", "the sync server missed that access ended", ...lost.map((n) => n.reason));
      return false;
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
