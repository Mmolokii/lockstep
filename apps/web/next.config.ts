import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NextConfig } from "next";
import { securityHeaders } from "./src/lib/security-headers.ts";

// Local development reads the repository's .env (pnpm keys:dev writes the
// room-token keys there). Variables already set win; CI and deployments set
// theirs directly and have no .env.
const rootEnv = join(import.meta.dirname, "..", "..", ".env");
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const dev = process.env.NODE_ENV !== "production";
// HTTPS-only headers (upgrade-insecure-requests, HSTS) are sent only where the site is served over HTTPS.
const https = process.env.VERCEL === "1" || process.env.LOCKSTEP_HTTPS === "1";
// The sync server's origin, allowed in connect-src. Fixed at build time, like the CSP.
const connectSrc = process.env.SYNC_PUBLIC_URL ? [process.env.SYNC_PUBLIC_URL] : [];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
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
    return [{ source: "/:path*", headers: securityHeaders({ dev, https, connectSrc }) }];
  },
};

export default config;
