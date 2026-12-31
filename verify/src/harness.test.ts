import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadConfig } from "./config.ts";
import { sameState, withTimeout } from "./harness.ts";
import { executeScenario } from "./runner.ts";
import { scenarios } from "./scenarios.ts";

describe("active scenarios", () => {
  // Real processes and sockets, but no Postgres or Redis, so the fast tests run
  // without them. `pnpm verify all`, also a CI step, runs these with Postgres.
  // The smoke test needs a built web app and Postgres; smoke.test.ts covers its other half.
  const active = scenarios.filter((s) => s.status === "active" && s.name !== "smoke");
  it.each(active.map((s) => [s.name, s] as const))(
    "%s passes with a fixed seed",
    async (_name, scenario) => {
      const result = await executeScenario(scenario, {
        config: { ...loadConfig({}), databaseUrl: undefined },
        seed: 20261226,
        preflight: async () => [],
      });
      expect(result.checks.filter((c) => !c.ok)).toEqual([]);
      expect(result.checks.length).toBeGreaterThan(2);
      expect(result.outcome).toBe("pass");
    },
    60_000,
  );
});

describe("sameState", () => {
  it("tells documents apart by their deletions, not only their text or state vector", () => {
    const a = new Y.Doc();
    a.getText("content").insert(0, "aa");
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(sameState(a, b)).toBe(true);
    a.getText("content").delete(0, 1);
    b.getText("content").delete(1, 1);
    expect(a.getText("content").toString()).toBe(b.getText("content").toString());
    expect(sameState(a, b)).toBe(false);
  });
});

describe("withTimeout", () => {
  it("says what it was waiting for", async () => {
    await expect(withTimeout(new Promise(() => {}), "an ack", 5)).rejects.toThrow(
      "timed out after 5 ms waiting for an ack",
    );
  });
});
