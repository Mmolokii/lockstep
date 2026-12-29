import type { EndReason, RecentlyEnded } from "@lockstep/db/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndedGrants, type EndSource } from "./ended-grants.ts";
import type { Logger } from "./log.ts";

const MINUTE = 60_000;

/** A database whose clock is the fake one. */
class Table {
  rows: { grantId: string; reason: EndReason }[] = [];
  down = false;
  readonly reads: (Date | undefined)[] = [];
  read = async (since?: Date): Promise<RecentlyEnded> => {
    this.reads.push(since);
    if (this.down) throw Object.assign(new Error("secret"), { code: "ECONNREFUSED" });
    return { asOf: new Date(), grants: this.rows };
  };
}

let table: Table;
let grants: EndedGrants;
let logged: string[];
let counted: [EndSource, number][];
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  table = new Table();
  logged = [];
  counted = [];
});
afterEach(() => {
  grants.stop();
  vi.useRealTimers();
});

async function start({ read }: { read?: typeof table.read | undefined } = table): Promise<void> {
  const write = (msg: string, fields?: object) => logged.push(`${msg} ${JSON.stringify(fields)}`);
  const log = { info: write, warn: write } as unknown as Logger;
  grants = new EndedGrants({
    read,
    checkMs: MINUTE,
    log,
    onEnded: (...args) => counted.push(args),
  });
  await vi.advanceTimersByTimeAsync(0);
}

describe("ended grants", () => {
  it("tell every socket using one, and nobody else, once", async () => {
    await start();
    const [a, b, other] = [vi.fn(), vi.fn(), vi.fn()];
    grants.watch("g1", a);
    grants.watch("g1", b);
    grants.watch("g2", other);
    grants.end(["g1", "g3"], "changed", "notice");
    grants.end(["g1", "g3"], "removed", "notice");
    expect(a.mock.calls).toEqual([["changed"]]);
    expect(b.mock.calls).toEqual([["changed"]]);
    expect(other).not.toHaveBeenCalled();
    // The first reason stands: a grant ends once.
    expect(grants.reasonFor("g1")).toBe("changed");
    expect(grants.reasonFor("g2")).toBeUndefined();
    expect(counted).toEqual([["notice", 2]]);
  });

  it("don't tell a socket that has closed, even while the others are being told", async () => {
    await start();
    const [gone, second] = [vi.fn(), vi.fn()];
    grants.watch("g1", gone)();
    const stop = grants.watch("g1", () => stop());
    grants.watch("g1", second);
    grants.end(["g1"], "removed", "notice");
    expect(gone).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  it("are remembered for 10 minutes, longer than any token that names one", async () => {
    await start({});
    grants.end(["g1"], "removed", "notice");
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    grants.end(["g2"], "removed", "notice");
    expect(grants.reasonFor("g1")).toBe("removed");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    grants.end([], "removed", "notice");
    expect(grants.reasonFor("g1")).toBeUndefined();
    expect(grants.reasonFor("g2")).toBe("removed");
  });
});

describe("the check", () => {
  it("runs at startup, and holds rooms back until it has worked", async () => {
    table.down = true;
    table.rows = [{ grantId: "g1", reason: "removed" }];
    await start();
    const ready = vi.fn();
    void grants.ready?.then(ready);
    await vi.advanceTimersByTimeAsync(4_999);
    expect([table.reads.length, ready.mock.calls.length]).toEqual([1, 0]);
    table.down = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toHaveBeenCalledOnce();
    expect(grants.ready).toBeUndefined();
    expect(grants.reasonFor("g1")).toBe("removed");
    // Not a lost notice.
    expect(counted).toEqual([["startup", 1]]);
  });

  it("finds what a lost notice would have said, every minute from the last read", async () => {
    await start();
    const [first, startedAt] = [vi.fn(), new Date()];
    grants.watch("g1", first);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(table.reads).toEqual([undefined]);
    table.rows = [{ grantId: "g1", reason: "removed" }];
    await vi.advanceTimersByTimeAsync(1);
    expect(table.reads).toEqual([undefined, startedAt]);
    expect(first.mock.calls).toEqual([["removed"]]);
    expect(counted).toEqual([["check", 1]]);
  });

  it("keeps its place through an outage, tries sooner, and logs it once without details", async () => {
    await start();
    const startedAt = new Date();
    grants.watch("g1", vi.fn());
    table.down = true;
    await vi.advanceTimersByTimeAsync(MINUTE + 3 * 5_000);
    expect(table.reads.slice(1)).toEqual([startedAt, startedAt, startedAt, startedAt]);
    expect(grants.checkAgeMs()).toBe(MINUTE + 3 * 5_000);
    // Known access still works: only a new server waits for the first read.
    expect(grants.ready).toBeUndefined();
    table.down = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(grants.checkAgeMs()).toBe(0);
    expect(logged).toEqual([
      'grants.check_failed {"error":"ECONNREFUSED"}',
      "grants.check_recovered undefined",
    ]);
  });

  it("stops while nobody is connected, and runs as soon as someone is", async () => {
    await start();
    const stop = grants.watch("g1", vi.fn());
    stop();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(table.reads).toHaveLength(1);
    expect(grants.checkAgeMs()).toBe(0);
    const late = vi.fn();
    table.rows = [{ grantId: "g2", reason: "removed" }];
    grants.watch("g2", late);
    grants.watch("g3", vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    // One read for both, of the last 10 minutes: older access can't be in a valid token.
    expect(table.reads).toEqual([undefined, undefined]);
    expect(late).toHaveBeenCalledOnce();
  });

  it("does nothing more once stopped, even if a read was on its way", async () => {
    let answer: (value: RecentlyEnded) => void = () => undefined;
    await start({ read: () => new Promise((resolve) => (answer = resolve)) });
    const end = vi.fn();
    grants.watch("g1", end);
    grants.stop();
    answer({ asOf: new Date(), grants: [{ grantId: "g1", reason: "removed" }] });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isn't there without a database", async () => {
    await start({});
    expect(grants.ready).toBeUndefined();
    grants.watch("g1", vi.fn());
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect([grants.checkAgeMs(), vi.getTimerCount()]).toEqual([0, 0]);
  });
});
