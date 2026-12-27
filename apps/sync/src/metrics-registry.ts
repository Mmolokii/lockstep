/**
 * A minimal Prometheus registry (#41): counters, gauges and histograms (#67),
 * rendered in the text exposition format 0.0.4. It's small on purpose; see #41's PR for
 * why not prom-client.
 *
 * Label sets are fixed when a metric is declared and their values come from
 * closed sets in the caller, so a client can't create new series.
 */

export type Labels = Readonly<Record<string, string>>;

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  return String(value);
}

interface Metric {
  readonly name: string;
  render(): string;
}

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error(`invalid metric name "${name}"`);
}

function header(name: string, help: string, type: string): string[] {
  return [`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`];
}

abstract class Series implements Metric {
  protected readonly values = new Map<string, number>();
  readonly name: string;
  private readonly help: string;
  private readonly type: "counter" | "gauge";
  private readonly labelNames: readonly string[];

  constructor(
    name: string,
    help: string,
    type: "counter" | "gauge",
    labelNames: readonly string[],
  ) {
    checkName(name);
    for (const label of labelNames) {
      if (!LABEL.test(label) || label.startsWith("__")) {
        throw new Error(`invalid label name "${label}" on ${name}`);
      }
    }
    this.name = name;
    this.help = help;
    this.type = type;
    this.labelNames = labelNames;
  }

  /** The series key: label values in declaration order. Throws on a missing or extra label. */
  protected key(labels: Labels): string {
    const names = Object.keys(labels);
    if (
      names.length !== this.labelNames.length ||
      !this.labelNames.every((n) => labels[n] !== undefined)
    ) {
      throw new Error(`${this.name} takes labels [${this.labelNames.join(", ")}]`);
    }
    return this.labelNames.map((n) => `${n}="${escapeLabelValue(labels[n] as string)}"`).join(",");
  }

  /** Called before rendering, so collected gauges can refresh. */
  protected refresh(): void {}

  render(): string {
    this.refresh();
    const lines = header(this.name, this.help, this.type);
    if (this.labelNames.length === 0 && this.values.size === 0) {
      lines.push(`${this.name} 0`);
    }
    for (const [key, value] of this.values) {
      lines.push(`${this.name}${key === "" ? "" : `{${key}}`} ${formatValue(value)}`);
    }
    return lines.join("\n");
  }
}

export class Counter extends Series {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    if (!name.endsWith("_total")) throw new Error(`counter "${name}" must end in _total`);
    super(name, help, "counter", labelNames);
  }

  inc(labels: Labels = {}, by = 1): void {
    if (!(by >= 0)) throw new Error(`${this.name} can only increase, got ${by}`);
    const key = this.key(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  /** Starts a series at 0, so rate() sees it before its first event. */
  init(labels: Labels = {}): void {
    const key = this.key(labels);
    if (!this.values.has(key)) this.values.set(key, 0);
  }
}

export class Gauge extends Series {
  private readonly collect: (() => number) | undefined;

  /** With `collect`, the value is read at each scrape instead of being set. */
  constructor(name: string, help: string, collect?: () => number) {
    super(name, help, "gauge", []);
    this.collect = collect;
  }

  set(value: number): void {
    this.values.set("", value);
  }

  protected override refresh(): void {
    if (this.collect !== undefined) this.set(this.collect());
  }
}

/** Counts observations in buckets, so Prometheus can estimate percentiles across servers. */
export class Histogram implements Metric {
  readonly name: string;
  private readonly help: string;
  /** Upper bounds, inclusive. The last bucket, +Inf, is implied. */
  private readonly bounds: readonly number[];
  /** Observations per bucket, not yet cumulative. One more than `bounds`, for +Inf. */
  private readonly counts: number[];
  private sum = 0;

  constructor(name: string, help: string, bounds: readonly number[]) {
    checkName(name);
    if (bounds.length === 0 || !bounds.every((b, i) => i === 0 || b > (bounds[i - 1] as number))) {
      throw new Error(`the buckets of ${name} must increase`);
    }
    this.name = name;
    this.help = help;
    this.bounds = bounds;
    this.counts = new Array<number>(bounds.length + 1).fill(0);
  }

  observe(value: number): void {
    // A negative or missing value would break the sum for good.
    if (!(value >= 0)) throw new Error(`${this.name} can't observe ${value}`);
    const found = this.bounds.findIndex((bound) => value <= bound);
    const bucket = found === -1 ? this.bounds.length : found;
    this.counts[bucket] = (this.counts[bucket] as number) + 1;
    this.sum += value;
  }

  render(): string {
    const lines = header(this.name, this.help, "histogram");
    let total = 0;
    for (const [i, count] of this.counts.entries()) {
      total += count;
      const le = formatValue(this.bounds[i] ?? Number.POSITIVE_INFINITY);
      lines.push(`${this.name}_bucket{le="${le}"} ${total}`);
    }
    lines.push(`${this.name}_sum ${formatValue(this.sum)}`, `${this.name}_count ${total}`);
    return lines.join("\n");
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];
  private readonly names = new Set<string>();
  private readonly hooks: (() => void)[] = [];

  register<M extends Metric>(metric: M): M {
    if (this.names.has(metric.name)) throw new Error(`metric "${metric.name}" registered twice`);
    this.names.add(metric.name);
    this.metrics.push(metric);
    return metric;
  }

  /** Runs after each render: for state that resets per scrape, such as lag percentiles. */
  afterRender(hook: () => void): void {
    this.hooks.push(hook);
  }

  /** The text exposition format, ending in a newline. */
  render(): string {
    const text = `${this.metrics.map((m) => m.render()).join("\n")}\n`;
    for (const hook of this.hooks) hook();
    return text;
  }
}

export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
