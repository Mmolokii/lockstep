import { describe, expect, it } from "vitest";
import {
  createLogger,
  isLogLevel,
  type LogFields,
  MAX_STRING_LENGTH,
  silentLogger,
} from "./log.ts";

function capture(level?: "debug" | "info" | "warn" | "error") {
  const lines: string[] = [];
  const log = createLogger({
    write: (line) => lines.push(line),
    now: () => "2026-11-30T00:00:00.000Z",
    ...(level === undefined ? {} : { level }),
  });
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { log, lines, parsed };
}

describe("createLogger", () => {
  it("writes one JSON object per line, time, level and msg first", () => {
    const { log, lines } = capture();
    log.info("connection.open", { connId: "c1", bytes: 12, ok: true, none: null });
    expect(lines).toEqual([
      '{"time":"2026-11-30T00:00:00.000Z","level":"info","msg":"connection.open","connId":"c1","bytes":12,"ok":true,"none":null}',
    ]);
  });

  it("drops lines below the level, info by default", () => {
    const { log, parsed } = capture();
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(parsed().map((l) => l.level)).toEqual(["info", "warn", "error"]);

    const quiet = capture("error");
    quiet.log.warn("w");
    quiet.log.error("e");
    expect(quiet.parsed().map((l) => l.msg)).toEqual(["e"]);

    const loud = capture("debug");
    loud.log.debug("d");
    expect(loud.parsed().map((l) => l.msg)).toEqual(["d"]);
  });

  it("child loggers add their fields to every line; call fields win", () => {
    const { log, parsed } = capture();
    const conn = log.child({ connId: "c1", docId: "d1" });
    conn.info("a");
    conn.child({ docId: "d2" }).info("b", { connId: "c9" });
    expect(parsed()).toMatchObject([
      { msg: "a", connId: "c1", docId: "d1" },
      { msg: "b", connId: "c9", docId: "d2" },
    ]);
  });

  it("never lets fields overwrite time, level or msg, and skips undefined", () => {
    const { log, parsed } = capture();
    log.child({ level: "error" }).warn("real", { time: "fake", msg: "fake", gone: undefined });
    const [line] = parsed();
    expect(line).toEqual({ time: "2026-11-30T00:00:00.000Z", level: "warn", msg: "real" });
  });

  it("replaces a non-primitive that slips past the type, so bytes can't be logged", () => {
    const { log, lines } = capture();
    const smuggled = {
      update: new TextEncoder().encode("SECRET"),
      message: { type: "sync-update" },
      list: ["SECRET"],
    } as unknown as LogFields;
    log.info("x", smuggled);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      update: "[dropped object]",
      message: "[dropped object]",
      list: "[dropped object]",
    });
    expect(lines[0]).not.toContain("SECRET");
    expect(lines[0]).not.toContain("83"); // "S" as a byte
  });

  it("caps long strings and keeps non-finite numbers valid JSON", () => {
    const { log, parsed } = capture();
    log.info("x", { long: "a".repeat(MAX_STRING_LENGTH + 50), nan: Number.NaN, inf: 1 / 0 });
    const [line] = parsed();
    expect(line?.long).toBe(`${"a".repeat(MAX_STRING_LENGTH)}…`);
    expect([line?.nan, line?.inf]).toEqual(["NaN", "Infinity"]);
  });

  it("writes to stdout by default", () => {
    const writes: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string) => {
      writes.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      createLogger().info("to-stdout");
    } finally {
      process.stdout.write = original;
    }
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^\{"time":"\d{4}-.*","level":"info","msg":"to-stdout"\}\n$/);
  });
});

describe("silentLogger", () => {
  it("accepts every call and its children are silent too", () => {
    expect(() => {
      silentLogger.info("x");
      silentLogger.child({ a: 1 }).error("y");
    }).not.toThrow();
  });
});

describe("isLogLevel", () => {
  it("accepts the four levels and nothing else", () => {
    expect(["debug", "info", "warn", "error"].every(isLogLevel)).toBe(true);
    expect(["", "INFO", "trace", "fatal"].some(isLogLevel)).toBe(false);
  });
});
