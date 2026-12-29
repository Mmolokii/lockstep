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
    // Pages get a policy of their own from src/proxy.ts.
    return [{ source: "/:path*", headers: securityHeaders(policyFromEnv(process.env)) }];
  },
};

export default config;
