import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { runScenario, scenarioArbitrary } from "./harness.ts";
import { rgaReplica, yjsReplica } from "./replicas.ts";

const NUM_RUNS = Number(process.env.CONVERGENCE_RUNS ?? 2000);

function allEqual(texts: string[]): boolean {
  return texts.every((t) => t === texts[0]);
}

describe("convergence: every replica ends with the same text", () => {
  it(`toy RGA (${NUM_RUNS} random sessions)`, () => {
    fc.assert(
      fc.property(scenarioArbitrary, (scenario) => {
        const texts = runScenario(rgaReplica, scenario);
        expect(allEqual(texts), JSON.stringify(texts)).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Yjs 13.6.33 can leave out-of-order updates pending forever (#131), so its
  // convergence claim is the one Lockstep relies on: arbitrary delivery, then
  // one state-vector exchange (the two-step sync every client does). ADR 0016.
  it(`Yjs, after one state-vector exchange (${NUM_RUNS} random sessions)`, () => {
    fc.assert(
      fc.property(scenarioArbitrary, (scenario) => {
        const texts = runScenario(yjsReplica, scenario, { exchangeStateVectors: true });
        expect(allEqual(texts), JSON.stringify(texts)).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it(`Yjs, raw delivery: a replica either converges or knows it's behind (${NUM_RUNS} random sessions)`, () => {
    // What makes a stall safe for Lockstep: a stuck replica's state vector falls
    // short, so a server ack can't cover the edit and the client never shows
    // "synced" falsely. Replicas with nothing pending must all agree.
    fc.assert(
      fc.property(scenarioArbitrary, (scenario) => {
        const made: ReturnType<typeof yjsReplica>[] = [];
        const texts = runScenario((i) => {
          const r = yjsReplica(i);
          made.push(r);
          return r;
        }, scenario);
        const settled = made.filter(
          (r) => r.doc.store.pendingStructs === null && r.doc.store.pendingDs === null,
        );
        expect(allEqual(settled.map((r) => r.text())), JSON.stringify(texts)).toBe(true);
        const vectors = made.map((r) => Y.decodeStateVector(Y.encodeStateVector(r.doc)));
        const union = new Map<number, number>();
        for (const v of vectors)
          for (const [c, k] of v) union.set(c, Math.max(k, union.get(c) ?? 0));
        made.forEach((r, i) => {
          if (settled.includes(r)) return;
          const own = vectors[i] as Map<number, number>;
          const behind = [...union].some(([c, k]) => (own.get(c) ?? 0) < k);
          expect(behind, `replica ${i} is pending but its state vector looks complete`).toBe(true);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("toy RGA leaves nothing buffered once every message is delivered", () => {
    fc.assert(
      fc.property(scenarioArbitrary, (scenario) => {
        const made: ReturnType<typeof rgaReplica>[] = [];
        runScenario((i) => {
          const r = rgaReplica(i);
          made.push(r);
          return r;
        }, scenario);
        for (const r of made) expect(r.doc.pendingCount).toBe(0);
      }),
      { numRuns: 500 },
    );
  });
});

describe("the harness catches a broken CRDT", () => {
  it("fails when replicas apply remote inserts at raw indices (no CRDT)", () => {
    // A naive "replica" that sends positions instead of ids. Concurrent edits
    // shift each other, so the property must find a divergent session.
    const naive = () => {
      let text = "";
      let out: Array<[number, string] | [number]> = [];
      const apply = (m: [number, string] | [number]) => {
        const [pos, ch] = m;
        const p = Math.min(pos, text.length);
        text =
          ch === undefined
            ? text.slice(0, p) + text.slice(p + 1)
            : text.slice(0, p) + ch + text.slice(p);
      };
      return {
        get length() {
          return text.length;
        },
        text: () => text,
        insert: (p: number, ch: string) => {
          apply([p, ch]);
          out.push([p, ch]);
        },
        delete: (p: number) => {
          apply([p]);
          out.push([p]);
        },
        takeOutgoing: () => {
          const o = out;
          out = [];
          return o;
        },
        receive: (ms: Array<[number, string] | [number]>) => ms.forEach(apply),
      };
    };
    const result = fc.check(
      fc.property(scenarioArbitrary, (scenario) => allEqual(runScenario(naive, scenario))),
      { numRuns: 500 },
    );
    expect(result.failed).toBe(true);
  });
});
