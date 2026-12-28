// uuidV4 is a copy of packages/sync-client/src/uuid.ts, kept here so /scratch doesn't load the sync client to make an ID.
/**
 * A random (v4) UUID from `crypto.getRandomValues`. `crypto.randomUUID` exists
 * only in secure contexts, and a page served over plain http on a LAN address
 * (two machines on one network, #46) isn't one; getRandomValues works anywhere.
 */
export function uuidV4(
  random: (bytes: Uint8Array) => void = (b) => globalThis.crypto.getRandomValues(b),
): string {
  const b = new Uint8Array(16);
  random(b);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Lowercase only, as in the sync server's room paths, so one ID is always one string. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
