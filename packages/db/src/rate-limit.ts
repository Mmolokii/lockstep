import { createHmac } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { rateLimits } from "./schema.ts";

export interface RateLimitResult {
  readonly allowed: boolean;
  /** Seconds until the count starts again, when not allowed. */
  readonly retryAfter: number | null;
}

export type RateLimiter = (
  key: string,
  rule: { readonly window: number; readonly max: number },
) => Promise<RateLimitResult>;

/**
 * Counts requests in Postgres, since instances of `web` share no memory
 * (RFC 0003). `max` requests are allowed in each `window` of seconds, which
 * starts with the first one. Keys are stored as an HMAC: they can hold an IP
 * address, and a plain hash of one is easily reversed by trying them all.
 */
export function createRateLimiter(db: Database, secret: string): RateLimiter {
  return async (key, { window, max }) => {
    const hashed = createHmac("sha256", secret).update(`rate-limit:${key}`).digest("base64url");
    const resetAt = sql`now() + make_interval(secs => ${window})`;
    // One statement, so requests at the same moment can't all read the same count.
    const [row] = await db
      .insert(rateLimits)
      .values({ key: hashed, count: 1, resetAt })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          // Stops one past the limit, so a flood can't overflow it.
          count: sql`CASE WHEN ${rateLimits.resetAt} <= now() THEN 1
                          ELSE least(${rateLimits.count} + 1, ${max + 1}) END`,
          resetAt: sql`CASE WHEN ${rateLimits.resetAt} <= now() THEN ${resetAt}
                            ELSE ${rateLimits.resetAt} END`,
        },
      })
      .returning({
        count: rateLimits.count,
        seconds: sql<number>`ceil(extract(epoch FROM ${rateLimits.resetAt} - now()))::int`,
      });
    if (row === undefined) throw new Error("the rate limit returned no row");
    // Whoever starts a new window clears out the old ones.
    if (row.count === 1) await db.delete(rateLimits).where(lt(rateLimits.resetAt, sql`now()`));
    return row.count <= max
      ? { allowed: true, retryAfter: null }
      : { allowed: false, retryAfter: Math.max(1, row.seconds) };
  };
}
