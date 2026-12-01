/**
 * Structured logs (#40): one JSON object per line, with `time`, `level` and
 * `msg` first, then flat fields.
 *
 * AGENTS.md rule 1: logs never carry document or message contents, tokens
 * or cookies. The type only admits primitives, so a `Uint8Array` or a
 * decoded message can't be passed by accident. A value that gets past the
 * type anyway is replaced with a marker, and strings are capped, so even a
 * mistake can't spill a payload into the log.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export type LogValue = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogValue | undefined>>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line, such as a connection ID. */
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  /** Lines below this level are dropped. Defaults to `info`. */
  level?: LogLevel;
  /** Receives each line, without the newline. Defaults to stdout. */
  write?: (line: string) => void;
  /** ISO 8601 timestamp; injectable for tests. */
  now?: () => string;
}

/** Longer strings are cut: close reasons and IDs are far shorter, so only a mistake hits this. */
export const MAX_STRING_LENGTH = 256;
const RESERVED = new Set(["time", "level", "msg"]);

function sanitize(value: unknown): LogValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string") {
    return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  }
  return `[dropped ${typeof value}]`;
}

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level ?? "info");
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date().toISOString());

  const make = (base: LogFields): Logger => {
    const emit = (level: LogLevel, msg: string, fields: LogFields = {}) => {
      if (LOG_LEVELS.indexOf(level) < threshold) return;
      const line: Record<string, LogValue> = { time: now(), level, msg: sanitize(msg) };
      for (const source of [base, fields]) {
        for (const [key, value] of Object.entries(source)) {
          if (value !== undefined && !RESERVED.has(key)) line[key] = sanitize(value);
        }
      }
      write(JSON.stringify(line));
    };
    return {
      debug: (msg, fields) => emit("debug", msg, fields),
      info: (msg, fields) => emit("info", msg, fields),
      warn: (msg, fields) => emit("warn", msg, fields),
      error: (msg, fields) => emit("error", msg, fields),
      child: (fields) => make({ ...base, ...fields }),
    };
  };
  return make({});
}

/** Discards everything: the default for tests and embedded servers. */
export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};
