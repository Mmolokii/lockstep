import { defineConfig } from "vitest/config";
import { criticalCoverage, integrationGlob } from "../../vitest.shared.ts";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: [integrationGlob],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // main.ts only reads the environment and calls startSyncServer; an
      // integration test runs it as a real process instead.
      exclude: ["src/**/*.test.ts", "src/main.ts"],
      thresholds: criticalCoverage,
    },
  },
});
