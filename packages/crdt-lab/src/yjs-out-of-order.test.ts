import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { runScenario, type Scenario } from "./harness.ts";
import { rgaReplica, yjsReplica } from "./replicas.ts";

/**
 * #131 / ADR 0016. CI's deep convergence run (seed 2115378642) found a session
 * where Yjs 13.6.33 never integrates updates that arrived out of causal order.
 * fast-check shrank it to the session below: 17 steps over 5 replicas. Replica
 * 1 never edits, and receives all 12 updates in the shuffled final drain.
 *
 * If the first test starts failing after a Yjs upgrade, the upstream bug is
 * fixed: note it in ADR 0016. The state-vector exchange stays either way; it's
 * the repair for every lossy or reordering path (M7 pub/sub too).
 */
const STALL: Scenario = {
  replicas: 5,
  steps: [
    { kind: "insert", replica: 2, at: 0, char: "a" },
    { kind: "insert", replica: 2, at: 0, char: "a" },
    { kind: "deliver", replica: 4, pick: 0, duplicate: false },
    { kind: "deliver", replica: 4, pick: 0, duplicate: false },
    { kind: "insert", replica: 4, at: 0, char: "a" },
    { kind: "deliver", replica: 2, pick: 0, duplicate: false },
    { kind: "insert", replica: 2, at: 0, char: "a" },
    { kind: "delete", replica: 0, at: 0 },
    { kind: "delete", replica: 2, at: 0 },
    { kind: "insert", replica: 0, at: 0, char: "a" },
    { kind: "insert", replica: 0, at: 0, char: "a" },
    { kind: "insert", replica: 0, at: 0, char: "a" },
    { kind: "insert", replica: 2, at: 0, char: "a" },
    { kind: "insert", replica: 0, at: 0, char: "a" },
    { kind: "deliver", replica: 0, pick: 0, duplicate: false },
    { kind: "insert", replica: 0, at: 0, char: "a" },
    { kind: "delete", replica: 0, at: 0 },
  ],
  drainSeed: -617922700,
};

function yjsReplicas() {
  const made: ReturnType<typeof yjsReplica>[] = [];
  const factory = (i: number) => {
    const r = yjsReplica(i);
    made.push(r);
    return r;
  };
  return { made, factory };
}

const pending = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

describe("Yjs and out-of-order delivery (#131)", () => {
  it("raw delivery: Yjs 13.6.33 leaves replica 1 behind with updates pending", () => {
    const { made, factory } = yjsReplicas();
    const texts = runScenario(factory, STALL);
    expect(texts).toEqual(["aaaaaaaa", "aaaaaa", "aaaaaaaa", "aaaaaaaa", "aaaaaaaa"]);
    const stuck = made[1] as (typeof made)[number];
    expect(pending(stuck.doc)).toBe(true);
    // The stall is visible: its state vector falls short of a converged peer's.
    const own = Y.decodeStateVector(Y.encodeStateVector(stuck.doc));
    const peer = Y.decodeStateVector(Y.encodeStateVector((made[0] as (typeof made)[number]).doc));
    expect([...peer].some(([client, clock]) => (own.get(client) ?? 0) < clock)).toBe(true);
  });

  it("applying another update doesn't retry the pending ones", () => {
    const { made, factory } = yjsReplicas();
    runScenario(factory, STALL);
    const stuck = (made[1] as (typeof made)[number]).doc;
    Y.applyUpdate(stuck, new Uint8Array([0, 0]));
    expect(stuck.getText("t").toString()).toBe("aaaaaa");
    expect(pending(stuck)).toBe(true);
  });

  it("one state-vector exchange (the two-step sync) repairs it", () => {
    const { made, factory } = yjsReplicas();
    const texts = runScenario(factory, STALL, { exchangeStateVectors: true });
    expect(new Set(texts)).toEqual(new Set(["aaaaaaaa"]));
    for (const r of made) expect(pending(r.doc)).toBe(false);
  });

  it("the toy RGA converges on the same session without an exchange", () => {
    expect(new Set(runScenario(rgaReplica, STALL))).toEqual(new Set(["aaaaaaaa"]));
  });

  it("refuses to exchange state vectors with replicas that can't", () => {
    expect(() => runScenario(rgaReplica, STALL, { exchangeStateVectors: true })).toThrow(
      /needs replicas with stateVector\(\) and missing\(\)/,
    );
  });
});
