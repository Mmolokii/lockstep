import type { SyncState } from "@lockstep/sync-client";
import { describe, expect, it, vi } from "vitest";
import { fetchRoomToken, statusLabel } from "./room.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";

describe("fetchRoomToken", () => {
  it("POSTs the doc ID as JSON and returns the token from the body", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ token: "t.o.k", url: "ws://x:1" }));
    expect(await fetchRoomToken(DOC, fetchImpl)).toBe("t.o.k");
    expect(fetchImpl).toHaveBeenCalledWith("/api/room-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ doc: DOC }),
      cache: "no-store",
    });
  });

  it("throws on an error status or a body without a token", async () => {
    await expect(
      fetchRoomToken(DOC, async () => Response.json({}, { status: 404 })),
    ).rejects.toThrow(/404/);
    for (const body of [{}, { token: "" }, { token: 1 }, null]) {
      await expect(fetchRoomToken(DOC, async () => Response.json(body))).rejects.toThrow(
        /no token/,
      );
    }
  });
});

describe("statusLabel", () => {
  const base: SyncState = {
    status: "synced",
    pending: 0,
    role: "editor",
    error: undefined,
    lastClose: undefined,
    docMeta: undefined,
    retry: undefined,
    networkOnline: true,
    simulatedOffline: false,
    artificialLatencyMs: 0,
  };
  const label = (s: Partial<SyncState>) => statusLabel({ ...base, ...s });

  it("says Synced only for the synced status", () => {
    expect(label({})).toBe("Synced");
    expect(label({ status: "syncing" })).toBe("Syncing");
    expect(label({ status: "syncing", pending: 1 })).toBe("Saving · 1 pending change");
    expect(label({ status: "syncing", pending: 3 })).toBe("Saving · 3 pending changes");
    expect(label({ status: "connecting" })).toBe("Connecting");
  });

  it("tells the kinds of offline apart, with the pending count", () => {
    expect(label({ status: "offline", networkOnline: false, pending: 2 })).toBe(
      "Offline · 2 pending changes",
    );
    expect(label({ status: "offline", simulatedOffline: true })).toBe("Offline (simulated)");
    expect(label({ status: "offline", retry: { attempt: 1, at: 0 }, pending: 1 })).toBe(
      "Reconnecting · 1 pending change",
    );
    expect(label({ status: "offline" })).toBe("Disconnected");
  });

  it("names each error", () => {
    const err = (error: SyncState["error"]) => label({ status: "error", error });
    expect(err("access-removed")).toBe("Access removed");
    expect(err("room-not-found")).toBe("Room not found");
    expect(err("too-large")).toBe("Document too large");
    expect(err("unsupported-version")).toBe("A new version is available: reload");
    expect(err("protocol")).toBe("Sync error");
  });
});
