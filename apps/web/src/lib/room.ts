import type { SyncState } from "@lockstep/sync-client";

/**
 * Fetches a room token from the web app (#46). Called by the sync client on
 * every connection attempt, so each socket gets a fresh 5-minute token. The
 * token comes back in the body and is sent in the socket's first message:
 * never in a URL.
 */
export async function fetchRoomToken(
  docId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl("/api/room-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ doc: docId }),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`room token request failed: ${res.status}`);
  const body: unknown = await res.json();
  const token =
    typeof body === "object" && body !== null ? (body as { token?: unknown }).token : undefined;
  if (typeof token !== "string" || token === "")
    throw new Error("room token response had no token");
  return token;
}

const pending = (n: number) => `${n} pending ${n === 1 ? "change" : "changes"}`;

/**
 * A one-line status for the editor header. It never says "Synced" unless the
 * client does, and the client says so only once the server has acknowledged
 * every local edit (ADR 0017). The full indicator is M6 (#88).
 */
export function statusLabel(state: SyncState): string {
  switch (state.status) {
    case "synced":
      return "Synced";
    case "syncing":
      return state.pending > 0 ? `Saving · ${pending(state.pending)}` : "Syncing";
    case "connecting":
      return "Connecting";
    case "offline": {
      const suffix = state.pending > 0 ? ` · ${pending(state.pending)}` : "";
      if (state.simulatedOffline) return `Offline (simulated)${suffix}`;
      if (!state.networkOnline) return `Offline${suffix}`;
      return `${state.retry === undefined ? "Disconnected" : "Reconnecting"}${suffix}`;
    }
    case "error":
      switch (state.error) {
        case "access-removed":
          return "Access removed";
        case "room-not-found":
          return "Room not found";
        case "too-large":
          return "Document too large";
        case "unsupported-version":
          return "A new version is available: reload";
        default:
          return "Sync error";
      }
  }
}
