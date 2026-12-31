import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NextConfig } from "next";
import { policyFromEnv, securityHeaders } from "./src/lib/security-headers.ts";

// Local development reads the repository's .env (pnpm keys:dev writes the
// room-token keys there). Variables already set win; CI and deployments set
// theirs directly and have no .env.
const rootEnv = join(import.meta.dirname, "..", "..", ".env");
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Signing in locally uses 127.0.0.1, and `next dev` trusts only localhost by default.
  allowedDevOrigins: ["127.0.0.1"],
  // Workspace packages export TypeScript source (ADR 0002); Next compiles them.
  transpilePackages: [
    "@lockstep/db",
    "@lockstep/protocol",
    "@lockstep/editor",
    "@lockstep/sync-client",
  ],
  // Type errors are a CI gate on their own (`pnpm typecheck` with TypeScript 7),
  // so `next build` doesn't need to run a second, older type checker.
  typescript: { ignoreBuildErrors: true },
  async headers() {
    // Fixed when the app is built, so turbo.json has to name what's read here
    // (check-pipeline.test.mjs). Pages get a policy of their own from src/proxy.ts.
    const { https } = policyFromEnv({
      VERCEL: process.env.VERCEL,
      LOCKSTEP_HTTPS: process.env.LOCKSTEP_HTTPS,
    });
    return [{ source: "/:path*", headers: securityHeaders({ https }) }];
  },
};

export default config;
