import { defineConfig } from "vitest/config";
import { integrationGlob } from "../../vitest.shared.ts";

export default defineConfig({
  test: {
    include: [integrationGlob],
    testTimeout: 15_000,
  },
});
