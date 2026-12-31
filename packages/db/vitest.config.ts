import { defineConfig } from "vitest/config";
import { integrationGlob, standardCoverage } from "../../vitest.shared.ts";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: [integrationGlob],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // These only talk to Postgres, so the integration tests run them instead
      // (cli.ts as a real process). What decides which migrations run is in
      // plan.ts and files.ts, and counts here.
      exclude: [
        "src/**/*.test.ts",
        "src/migrate.ts",
        "src/store.ts",
        "src/audit.ts",
        "src/client.ts",
        "src/documents.ts",
        "src/grants.ts",
        "src/links.ts",
        "src/members.ts",
        "src/projects.ts",
        "src/rate-limit.ts",
        "src/cli.ts",
        "src/testing.ts",
      ],
      thresholds: standardCoverage,
    },
  },
});
