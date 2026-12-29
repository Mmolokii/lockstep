import { describe, expect, it } from "vitest";
import {
  newNonce,
  pagePolicy,
  policyFromEnv,
  RESOURCE_POLICY,
  securityHeaders,
} from "./security-headers.ts";

const PRODUCTION = { dev: false, https: false };

/** Each directive's values. */
const parse = (policy: string) =>
  Object.fromEntries(
    policy.split("; ").map((directive) => {
      const [name = "", ...values] = directive.split(" ");
      return [name, values];
    }),
  );

describe("a page's policy", () => {
  it("allows exactly this in production", () => {
    expect(parse(pagePolicy("abc", { ...PRODUCTION, connectSrc: ["wss://sync.example"] }))).toEqual(
      {
        "default-src": ["'none'"],
        "script-src": ["'self'", "'nonce-abc'"],
        "style-src": ["'self'", "'nonce-abc'"],
        "img-src": ["'self'", "data:"],
        "font-src": ["'self'"],
        "connect-src": ["'self'", "wss://sync.example"],
        "base-uri": ["'none'"],
        "form-action": ["'self'"],
        "frame-ancestors": ["'none'"],
      },
    );
  });

  it("allows eval, inline styles and ws: only in development", () => {
    const policy = parse(pagePolicy("abc", { dev: true, https: false }));
    expect(policy["script-src"]).toEqual(["'self'", "'nonce-abc'", "'unsafe-eval'"]);
    expect(policy["style-src"]).toEqual(["'self'", "'unsafe-inline'"]);
    expect(policy["connect-src"]).toEqual(["'self'", "ws:"]);
  });

  it("upgrades insecure requests only when served over HTTPS", () => {
    // Over plain HTTP the directive makes WebKit fetch scripts over HTTPS and fail (found by e2e).
    expect(pagePolicy("abc", { dev: false, https: true })).toMatch(/; upgrade-insecure-requests$/);
    expect(pagePolicy("abc", PRODUCTION)).not.toContain("upgrade-insecure-requests");
  });
});

it("makes a new 128-bit nonce each time", () => {
  const nonces = Array.from({ length: 1000 }, newNonce);
  expect(new Set(nonces).size).toBe(1000);
  for (const nonce of nonces) {
    // Base64, and so nothing that could end the directive.
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  }
});

it("reads its settings from the environment", () => {
  expect(policyFromEnv({ NODE_ENV: "production" })).toEqual({ ...PRODUCTION, connectSrc: [] });
  expect(policyFromEnv({ NODE_ENV: "development" }).dev).toBe(true);
  expect(policyFromEnv({ VERCEL: "1" }).https).toBe(true);
  expect(policyFromEnv({ LOCKSTEP_HTTPS: "1" }).https).toBe(true);
  expect(policyFromEnv({ SYNC_PUBLIC_URL: "wss://s.example" }).connectSrc).toEqual([
    "wss://s.example",
  ]);
});

describe("the headers of every response", () => {
  it("are the full set, and let nothing load or run", () => {
    expect(securityHeaders(PRODUCTION).map((header) => header.key)).toEqual([
      "Content-Security-Policy",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Cross-Origin-Opener-Policy",
      "Cross-Origin-Resource-Policy",
      "Permissions-Policy",
    ]);
    expect(securityHeaders(PRODUCTION)[0]?.value).toBe(RESOURCE_POLICY);
    for (const values of Object.values(parse(RESOURCE_POLICY))) expect(values).toEqual(["'none'"]);
  });

  it("have HSTS only over HTTPS", () => {
    const keys = (https: boolean) => securityHeaders({ https }).map((header) => header.key);
    expect(keys(true)).toContain("Strict-Transport-Security");
    expect(keys(false)).not.toContain("Strict-Transport-Security");
  });
});
