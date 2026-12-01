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
  logLevel: LogLevel;
  metricsPort: number;
  metricsHost: string;
}

type Env = Record<string, string | undefined>;

function integer(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) {
    throw new Error(`${name} must be an integer ≥ ${min}, got "${raw}"`);
  }
  return Number(raw);
}

function logLevel(env: Env): LogLevel {
  const raw = env.LOG_LEVEL;
  if (raw === undefined || raw === "") return "info";
  if (!isLogLevel(raw)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  return raw;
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
    logLevel: logLevel(env),
    metricsPort: integer(env, "SYNC_METRICS_PORT", 9464, 0),
    metricsHost: env.SYNC_METRICS_HOST || "127.0.0.1",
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
