import type { KeyObject } from "node:crypto";
import { isLogLevel, LOG_LEVELS, type LogLevel } from "./log.ts";
import { DEFAULTS } from "./server.ts";
import { parsePublicKeys } from "./tokens.ts";

export interface SyncConfig {
  port: number;
  host: string;
  authTimeoutMs: number;
  maxMessageBytes: number;
  maxDocBytes: number;
  ratePerSecond: number;
  rateBurst: number;
  maxBufferedBytes: number;
  heartbeatMs: number;
  drainBudgetMs: number;
  publicKeys: Map<string, KeyObject>;
  /** The commit this was built from, for /healthz to report. */
  release: string | undefined;
  logLevel: LogLevel;
  metricsPort: number;
  metricsHost: string;
  flushIntervalMs: number;
  flushMaxBytes: number;
  maxUnsavedBytes: number;
  compactRows: number;
  compactBytes: number;
  roomIdleMs: number;
  loadTimeoutMs: number;
  maxSessionMs: number;
  grantCheckMs: number;
  /** Undefined means documents live only in memory (SYNC_STORAGE=memory). */
  databaseUrl: string | undefined;
}

type Env = Record<string, string | undefined>;

function integer(env: Env, name: string, fallback: number, min: number, max = Infinity): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) {
    throw new Error(`${name} must be an integer ≥ ${min}, got "${raw}"`);
  }
  if (Number(raw) > max) throw new Error(`${name} must be ≤ ${max}, got "${raw}"`);
  return Number(raw);
}

function logLevel(env: Env): LogLevel {
  const raw = env.LOG_LEVEL;
  if (raw === undefined || raw === "") return "info";
  if (!isLogLevel(raw)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  return raw;
}

/**
 * Keeping documents only in memory has to be asked for. If a missing
 * DATABASE_URL meant the same, a misconfigured deploy would tell people their
 * edits were saved when they weren't.
 */
function databaseUrl(env: Env): string | undefined {
  const storage = env.SYNC_STORAGE || "postgres";
  if (storage === "memory") return undefined;
  if (storage !== "postgres") throw new Error("SYNC_STORAGE must be postgres or memory");
  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required (see .env.example), unless SYNC_STORAGE=memory");
  }
  return env.DATABASE_URL;
}

/** Reads and validates the sync server's environment. Throws with the variable's name. */
export function loadConfig(env: Env): SyncConfig {
  const keys = env.ROOM_TOKEN_PUBLIC_KEYS;
  if (keys === undefined || keys === "") {
    throw new Error("ROOM_TOKEN_PUBLIC_KEYS is required (see .env.example)");
  }
  const config: SyncConfig = {
    port: integer(env, "SYNC_PORT", 4444, 0),
    host: env.SYNC_HOST || "127.0.0.1",
    authTimeoutMs: integer(env, "SYNC_AUTH_TIMEOUT_MS", DEFAULTS.authTimeoutMs, 1),
    maxMessageBytes: integer(env, "SYNC_MAX_MESSAGE_BYTES", DEFAULTS.maxMessageBytes, 1),
    maxDocBytes: integer(env, "SYNC_MAX_DOC_BYTES", DEFAULTS.maxDocBytes, 1),
    ratePerSecond: integer(env, "SYNC_RATE_PER_SEC", DEFAULTS.ratePerSecond, 1),
    rateBurst: integer(env, "SYNC_RATE_BURST", DEFAULTS.rateBurst, 1),
    maxBufferedBytes: integer(env, "SYNC_MAX_BUFFERED_BYTES", DEFAULTS.maxBufferedBytes, 1),
    heartbeatMs: integer(env, "SYNC_HEARTBEAT_MS", DEFAULTS.heartbeatMs, 1),
    drainBudgetMs: integer(env, "SYNC_DRAIN_BUDGET_MS", DEFAULTS.drainBudgetMs, 1),
    publicKeys: parsePublicKeys(keys),
    release: env.LOCKSTEP_RELEASE || undefined,
    logLevel: logLevel(env),
    metricsPort: integer(env, "SYNC_METRICS_PORT", 9464, 0),
    metricsHost: env.SYNC_METRICS_HOST || "127.0.0.1",
    flushIntervalMs: integer(env, "SYNC_FLUSH_INTERVAL_MS", DEFAULTS.flushIntervalMs, 1),
    flushMaxBytes: integer(env, "SYNC_FLUSH_MAX_BYTES", DEFAULTS.flushMaxBytes, 1),
    maxUnsavedBytes: integer(env, "SYNC_MAX_UNSAVED_BYTES", DEFAULTS.maxUnsavedBytes, 1),
    compactRows: integer(env, "SYNC_COMPACT_ROWS", DEFAULTS.compactRows, 1),
    compactBytes: integer(env, "SYNC_COMPACT_BYTES", DEFAULTS.compactBytes, 1),
    // Node fires a longer timer than this at once.
    roomIdleMs: integer(env, "SYNC_ROOM_IDLE_MS", DEFAULTS.roomIdleMs, 1, 2 ** 31 - 1),
    loadTimeoutMs: integer(env, "SYNC_LOAD_TIMEOUT_MS", DEFAULTS.loadTimeoutMs, 1),
    maxSessionMs: integer(env, "SYNC_MAX_SESSION_MS", DEFAULTS.maxSessionMs, 1, 2 ** 31 - 1),
    grantCheckMs: integer(env, "SYNC_GRANT_CHECK_MS", DEFAULTS.grantCheckMs, 1, 2 ** 31 - 1),
    databaseUrl: databaseUrl(env),
  };
  for (const [name, port] of [
    ["SYNC_PORT", config.port],
    ["SYNC_METRICS_PORT", config.metricsPort],
  ] as const) {
    if (port > 65_535) throw new Error(`${name} must be ≤ 65535, got ${port}`);
  }
  // RFC 0001: any legal document must fit in one step 2.
  if (config.maxMessageBytes < config.maxDocBytes) {
    throw new Error("SYNC_MAX_MESSAGE_BYTES must be at least SYNC_MAX_DOC_BYTES");
  }
  // RFC 0001: sending one legal message must never count as a slow consumer.
  if (config.maxBufferedBytes <= config.maxMessageBytes) {
    throw new Error("SYNC_MAX_BUFFERED_BYTES must be greater than SYNC_MAX_MESSAGE_BYTES");
  }
  return config;
}
