import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { generateKeyPair } from "./testing/keys.ts";

const keys = generateKeyPair("k1");
const url = "postgres://user:secret-password@127.0.0.1:5432/db";
const base = { ROOM_TOKEN_PUBLIC_KEYS: keys.env, DATABASE_URL: url };

describe("loadConfig", () => {
  it("applies RFC 0001's defaults", () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({
      port: 4444,
      host: "127.0.0.1",
      authTimeoutMs: 5000,
      maxMessageBytes: 4 * 1024 * 1024,
      maxDocBytes: 4 * 1024 * 1024,
      ratePerSecond: 60,
      rateBurst: 300,
      maxBufferedBytes: 8 * 1024 * 1024,
      heartbeatMs: 30_000,
      drainBudgetMs: 4_000,
      logLevel: "info",
      metricsPort: 9464,
      metricsHost: "127.0.0.1",
      flushIntervalMs: 500,
      flushMaxBytes: 65_536,
      maxUnsavedBytes: 1_048_576,
      loadTimeoutMs: 5000,
      maxSessionMs: 3_600_000,
      grantCheckMs: 60_000,
      compactRows: 1000,
      compactBytes: 1_048_576,
      roomIdleMs: 600_000,
      databaseUrl: url,
    });
    expect([...config.publicKeys.keys()]).toEqual(["k1"]);
  });

  it("reads every variable", () => {
    const config = loadConfig({
      ...base,
      SYNC_PORT: "0",
      SYNC_HOST: "0.0.0.0",
      SYNC_AUTH_TIMEOUT_MS: "250",
      SYNC_MAX_MESSAGE_BYTES: "2048",
      SYNC_MAX_DOC_BYTES: "1024",
      SYNC_RATE_PER_SEC: "5",
      SYNC_RATE_BURST: "20",
      SYNC_MAX_BUFFERED_BYTES: "4096",
      SYNC_HEARTBEAT_MS: "500",
      SYNC_DRAIN_BUDGET_MS: "250",
      LOG_LEVEL: "debug",
      SYNC_METRICS_PORT: "0",
      SYNC_METRICS_HOST: "0.0.0.0",
    });
    expect(config).toMatchObject({
      port: 0,
      host: "0.0.0.0",
      authTimeoutMs: 250,
      maxMessageBytes: 2048,
      maxDocBytes: 1024,
      ratePerSecond: 5,
      rateBurst: 20,
      maxBufferedBytes: 4096,
      heartbeatMs: 500,
      drainBudgetMs: 250,
      logLevel: "debug",
      metricsPort: 0,
      metricsHost: "0.0.0.0",
    });
  });

  it("reads the storage settings", () => {
    expect(
      loadConfig({
        ...base,
        SYNC_FLUSH_INTERVAL_MS: "50",
        SYNC_FLUSH_MAX_BYTES: "1024",
        SYNC_MAX_UNSAVED_BYTES: "4096",
        SYNC_LOAD_TIMEOUT_MS: "200",
        SYNC_MAX_SESSION_MS: "60000",
        SYNC_GRANT_CHECK_MS: "5000",
        SYNC_COMPACT_ROWS: "10",
        SYNC_COMPACT_BYTES: "2048",
        SYNC_ROOM_IDLE_MS: "2147483647",
      }),
    ).toMatchObject({
      flushIntervalMs: 50,
      flushMaxBytes: 1024,
      maxUnsavedBytes: 4096,
      loadTimeoutMs: 200,
      maxSessionMs: 60_000,
      grantCheckMs: 5_000,
      compactRows: 10,
      compactBytes: 2048,
      roomIdleMs: 2_147_483_647,
    });
    expect(() => loadConfig({ ...base, SYNC_ROOM_IDLE_MS: "2147483648" })).toThrow(
      /SYNC_ROOM_IDLE_MS must be ≤/,
    );
    // Node fires a longer timer at once: every socket would close as it opened.
    expect(() => loadConfig({ ...base, SYNC_MAX_SESSION_MS: "2147483648" })).toThrow(
      /SYNC_MAX_SESSION_MS must be ≤/,
    );
    expect(() => loadConfig({ ...base, SYNC_FLUSH_INTERVAL_MS: "0" })).toThrow(
      /SYNC_FLUSH_INTERVAL_MS/,
    );
  });

  it("never falls back to memory on its own", () => {
    const { DATABASE_URL: _, ...noDatabase } = base;
    expect(() => loadConfig(noDatabase)).toThrow(/DATABASE_URL is required/);
    expect(loadConfig({ ...noDatabase, SYNC_STORAGE: "memory" }).databaseUrl).toBeUndefined();
    expect(loadConfig({ ...base, SYNC_STORAGE: "memory" }).databaseUrl).toBeUndefined();
    expect(() => loadConfig({ ...base, SYNC_STORAGE: "disk" })).toThrow(/postgres or memory/);
  });

  it("requires the token public keys", () => {
    expect(() => loadConfig({})).toThrow(/ROOM_TOKEN_PUBLIC_KEYS is required/);
    expect(() => loadConfig({ ROOM_TOKEN_PUBLIC_KEYS: "" })).toThrow(/is required/);
  });

  it("rejects values that aren't plain integers in range, naming the variable", () => {
    for (const bad of ["-1", "1.5", "abc", "1e3", " 1", "99999999999999999999"]) {
      expect(() => loadConfig({ ...base, SYNC_MAX_DOC_BYTES: bad })).toThrow(/SYNC_MAX_DOC_BYTES/);
    }
    expect(() => loadConfig({ ...base, SYNC_AUTH_TIMEOUT_MS: "0" })).toThrow(/≥ 1/);
    expect(() => loadConfig({ ...base, SYNC_PORT: "65536" })).toThrow(/SYNC_PORT must be ≤ 65535/);
    expect(() => loadConfig({ ...base, SYNC_METRICS_PORT: "65536" })).toThrow(
      /SYNC_METRICS_PORT must be ≤ 65535/,
    );
    expect(() => loadConfig({ ...base, LOG_LEVEL: "trace" })).toThrow(/LOG_LEVEL must be one of/);
    expect(() => loadConfig({ ...base, SYNC_RATE_PER_SEC: "0" })).toThrow(/SYNC_RATE_PER_SEC/);
    expect(() => loadConfig({ ...base, SYNC_RATE_BURST: "x" })).toThrow(/SYNC_RATE_BURST/);
    expect(() => loadConfig({ ...base, SYNC_HEARTBEAT_MS: "0" })).toThrow(/SYNC_HEARTBEAT_MS/);
    expect(() => loadConfig({ ...base, SYNC_DRAIN_BUDGET_MS: "-5" })).toThrow(
      /SYNC_DRAIN_BUDGET_MS/,
    );
  });

  it("requires the message limit to be at least the document limit", () => {
    expect(() =>
      loadConfig({ ...base, SYNC_MAX_MESSAGE_BYTES: "100", SYNC_MAX_DOC_BYTES: "101" }),
    ).toThrow(/at least SYNC_MAX_DOC_BYTES/);
  });

  it("requires the buffer limit to be greater than the message limit", () => {
    expect(() =>
      loadConfig({
        ...base,
        SYNC_MAX_MESSAGE_BYTES: "1000",
        SYNC_MAX_DOC_BYTES: "1000",
        SYNC_MAX_BUFFERED_BYTES: "1000",
      }),
    ).toThrow(/SYNC_MAX_BUFFERED_BYTES must be greater/);
  });
});
