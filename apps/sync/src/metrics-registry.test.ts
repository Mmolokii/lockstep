import { describe, expect, it } from "vitest";
import { CONTENT_TYPE, Counter, Gauge, Histogram, Registry } from "./metrics-registry.ts";

describe("Registry.render", () => {
  it("writes HELP, TYPE and one line per series, ending in a newline", () => {
    const r = new Registry();
    const c = r.register(new Counter("app_events_total", "Events.", ["kind"]));
    r.register(new Gauge("app_up", "Up.", () => 1));
    c.inc({ kind: "a" });
    c.inc({ kind: "a" }, 2);
    c.inc({ kind: "b" });
    expect(r.render()).toBe(
      [
        "# HELP app_events_total Events.",
        "# TYPE app_events_total counter",
        'app_events_total{kind="a"} 3',
        'app_events_total{kind="b"} 1',
        "# HELP app_up Up.",
        "# TYPE app_up gauge",
        "app_up 1",
        "",
      ].join("\n"),
    );
    expect(CONTENT_TYPE).toBe("text/plain; version=0.0.4; charset=utf-8");
  });

  it("shows an unlabelled counter at 0 before it's incremented, and a labelled one with no series", () => {
    const r = new Registry();
    r.register(new Counter("a_total", "A."));
    r.register(new Counter("b_total", "B.", ["x"]));
    expect(r.render()).toBe(
      "# HELP a_total A.\n# TYPE a_total counter\na_total 0\n# HELP b_total B.\n# TYPE b_total counter\n",
    );
  });

  it("init starts a labelled series at 0 and never resets one", () => {
    const r = new Registry();
    const c = r.register(new Counter("a_total", "A.", ["x"]));
    c.init({ x: "1" });
    expect(r.render()).toContain('a_total{x="1"} 0');
    c.inc({ x: "1" });
    c.init({ x: "1" });
    expect(r.render()).toContain('a_total{x="1"} 1');
  });

  it("escapes label values and help text", () => {
    const r = new Registry();
    const c = r.register(new Counter("a_total", 'Back\\slash\nnew "line"', ["v"]));
    c.inc({ v: 'q"b\\n\nx' });
    const text = r.render();
    expect(text).toContain('# HELP a_total Back\\\\slash\\nnew "line"');
    expect(text).toContain('a_total{v="q\\"b\\\\n\\nx"} 1');
  });

  it("writes labels in declaration order whatever order they're passed in", () => {
    const r = new Registry();
    const c = r.register(new Counter("a_total", "A.", ["first", "second"]));
    c.inc({ second: "2", first: "1" });
    expect(r.render()).toContain('a_total{first="1",second="2"} 1');
  });

  it("formats special numbers the way Prometheus reads them", () => {
    const r = new Registry();
    const g = r.register(new Gauge("a", "A."));
    for (const [value, text] of [
      [Number.NaN, "NaN"],
      [Number.POSITIVE_INFINITY, "+Inf"],
      [Number.NEGATIVE_INFINITY, "-Inf"],
      [0.25, "0.25"],
    ] as const) {
      g.set(value);
      expect(r.render()).toContain(`\na ${text}\n`);
    }
  });

  it("reads collected gauges at render time and runs afterRender hooks after", () => {
    const r = new Registry();
    let value = 1;
    const seen: number[] = [];
    r.register(new Gauge("a", "A.", () => value));
    r.afterRender(() => seen.push(value));
    expect(r.render()).toContain("\na 1\n");
    value = 7;
    expect(r.render()).toContain("\na 7\n");
    expect(seen).toEqual([1, 7]);
  });
});

describe("Histogram", () => {
  it("writes cumulative buckets with inclusive bounds, then the sum and count", () => {
    const r = new Registry();
    const h = r.register(new Histogram("app_wait_seconds", "Waits.", [0.5, 1, 2.5]));
    const empty = r.render();
    expect(empty).toContain('app_wait_seconds_bucket{le="+Inf"} 0\n');
    expect(empty).toContain("app_wait_seconds_count 0\n");
    for (const value of [0, 0.5, 0.75, 2, 100]) h.observe(value);
    expect(r.render()).toBe(
      [
        "# HELP app_wait_seconds Waits.",
        "# TYPE app_wait_seconds histogram",
        'app_wait_seconds_bucket{le="0.5"} 2',
        'app_wait_seconds_bucket{le="1"} 3',
        'app_wait_seconds_bucket{le="2.5"} 4',
        'app_wait_seconds_bucket{le="+Inf"} 5',
        "app_wait_seconds_sum 103.25",
        "app_wait_seconds_count 5",
        "",
      ].join("\n"),
    );
  });

  it("refuses values that would spoil the sum, and buckets that don't increase", () => {
    const h = new Histogram("a", "A.", [1]);
    expect(() => h.observe(Number.NaN)).toThrow(/can't observe NaN/);
    expect(() => h.observe(-1)).toThrow(/can't observe -1/);
    expect(h.render()).toContain("a_count 0");
    for (const bounds of [[], [1, 1], [2, 1]]) {
      expect(() => new Histogram("a", "A.", bounds)).toThrow(/must increase/);
    }
  });
});

describe("declarations", () => {
  it("rejects invalid metric and label names", () => {
    expect(() => new Gauge("1bad", "x")).toThrow(/invalid metric name/);
    expect(() => new Gauge("has-dash", "x")).toThrow(/invalid metric name/);
    expect(() => new Histogram("has-dash", "x", [1])).toThrow(/invalid metric name/);
    expect(() => new Counter("a_total", "x", ["bad-label"])).toThrow(/invalid label name/);
    expect(() => new Counter("a_total", "x", ["__reserved"])).toThrow(/invalid label name/);
  });

  it("requires counters to end in _total", () => {
    expect(() => new Counter("events", "x")).toThrow(/must end in _total/);
  });

  it("refuses the same name twice", () => {
    const r = new Registry();
    r.register(new Gauge("a", "A."));
    expect(() => r.register(new Gauge("a", "again"))).toThrow(/registered twice/);
  });
});

describe("Counter", () => {
  it("only goes up", () => {
    const c = new Counter("a_total", "A.");
    expect(() => c.inc({}, -1)).toThrow(/only increase/);
    expect(() => c.inc({}, Number.NaN)).toThrow(/only increase/);
    c.inc({}, 0);
  });

  it("refuses missing, extra or unknown labels", () => {
    const c = new Counter("a_total", "A.", ["x"]);
    expect(() => c.inc()).toThrow(/takes labels \[x\]/);
    expect(() => c.inc({ x: "1", y: "2" })).toThrow(/takes labels/);
    expect(() => c.inc({ y: "1" })).toThrow(/takes labels/);
  });
});
