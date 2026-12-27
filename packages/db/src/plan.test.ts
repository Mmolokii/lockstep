import { describe, expect, it } from "vitest";
import { MigrationHistoryError, planMigrations } from "./plan.ts";

const m = (n: number, hash = `hash-${n}`) => ({ tag: `000${n}_step`, hash, when: n * 1000 });
const tags = (list: { tag: string }[]) => list.map((x) => x.tag);

describe("planMigrations", () => {
  it("runs everything on an empty database, oldest first", () => {
    expect(tags(planMigrations([m(1), m(2)], []))).toEqual(["0001_step", "0002_step"]);
  });

  it("runs only what's new, and nothing when up to date", () => {
    expect(tags(planMigrations([m(1), m(2), m(3)], [m(1), m(2)]))).toEqual(["0003_step"]);
    expect(planMigrations([m(1), m(2)], [m(1), m(2)])).toEqual([]);
    expect(planMigrations([], [])).toEqual([]);
  });

  it("accepts a database that is ahead, as after a rollback", () => {
    expect(planMigrations([m(1)], [m(1), m(2)])).toEqual([]);
  });

  it("refuses a migration edited after it was applied", () => {
    const run = () => planMigrations([m(1, "edited"), m(2)], [m(1)]);
    expect(run).toThrow(MigrationHistoryError);
    expect(run).toThrow(/0001_step was changed after it was applied/);
  });

  it("refuses a migration that is older than one already applied", () => {
    expect(() => planMigrations([m(1), m(2), m(3)], [m(1), m(3)])).toThrow(
      /0002_step was never applied/,
    );
  });

  it("refuses files whose timestamps don't increase", () => {
    expect(() => planMigrations([m(2), m(1)], [])).toThrow(/0001_step is not newer than 0002_step/);
    expect(() => planMigrations([m(1), m(1)], [])).toThrow(/is not newer/);
  });
});
