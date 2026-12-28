import { generateKeyPairSync, randomBytes } from "node:crypto";
import { asRole, testDatabaseUrl } from "@lockstep/db/testing";
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.WEB_PORT ?? 3000);
const baseURL = `http://127.0.0.1:${port}`;
// The suite's own sync server, away from a dev one on 4444.
const syncPort = Number(process.env.E2E_SYNC_PORT ?? 4445);

// A fresh room-token key pair per run: the web app signs with one half, the
// sync server verifies with the other. Only the main process starts servers,
// so each worker generating its own (unused) pair is harmless.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const kid = "e2e";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: [
    {
      // The real sync server, from source. Settings come only from here, never .env.
      command: "pnpm --filter @lockstep/sync exec node src/main.ts",
      url: `http://127.0.0.1:${syncPort}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        SYNC_PORT: String(syncPort),
        SYNC_METRICS_PORT: "0",
        // support/web.ts creates the database; the server connects when a document is opened.
        DATABASE_URL: asRole(testDatabaseUrl("lockstep_e2e"), "lockstep_sync"),
        SYNC_FLUSH_INTERVAL_MS: "50",
        ROOM_TOKEN_PUBLIC_KEYS: JSON.stringify({
          [kid]: publicKey.export({ type: "spki", format: "pem" }).toString(),
        }),
      },
    },
    {
      // Always test the production build: dev mode has different CSP and behaviour.
      // A reused local server must have been started with these settings for
      // the shared-room tests to pass.
      command: "node support/web.ts",
      url: baseURL,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      env: {
        WEB_PORT: String(port),
        ROOM_TOKEN_KID: kid,
        ROOM_TOKEN_PRIVATE_KEY: privateKey
          .export({ type: "pkcs8", format: "der" })
          .toString("base64"),
        // Sign-in is on, with a fake GitHub (support/web.ts).
        BETTER_AUTH_URL: baseURL,
        BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
        GITHUB_CLIENT_ID: "e2e",
        GITHUB_CLIENT_SECRET: "e2e",
        SYNC_PUBLIC_URL: `ws://127.0.0.1:${syncPort}`,
      },
    },
  ],
});
