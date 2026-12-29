import { randomBytes } from "node:crypto";

export interface PolicyOptions {
  /** Development needs eval for React's error stacks, and inline styles for Next's error overlay. */
  readonly dev: boolean;
  /**
   * True only when the site is served over HTTPS (Vercel sets VERCEL=1).
   * Adds `upgrade-insecure-requests` and HSTS. Sending them over plain HTTP
   * breaks the page: WebKit upgrades every script request to HTTPS and fails,
   * so local production builds and e2e runs would load without JavaScript.
   */
  readonly https: boolean;
  /** Origins the page may open WebSockets to (the sync server), e.g. "wss://sync.example". */
  readonly connectSrc?: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

export function policyFromEnv(env: Env): Required<PolicyOptions> {
  return {
    dev: env.NODE_ENV !== "production",
    https: env.VERCEL === "1" || env.LOCKSTEP_HTTPS === "1",
    connectSrc: env.SYNC_PUBLIC_URL ? [env.SYNC_PUBLIC_URL] : [],
  };
}

/** 128 random bits. A new one for every page, or an attacker could read it from another copy. */
export const newNonce = () => randomBytes(16).toString("base64");

/**
 * What a page may do. A script or style runs only if it's a file of ours or
 * carries this response's nonce, so markup that someone manages to inject does
 * nothing. `src/proxy.ts` sends it, and Next puts the nonce on its own tags.
 *
 * 'strict-dynamic' is left out on purpose. It exists for scripts from other
 * sites, which Lockstep has none of, and it would let through a script without
 * a nonce when page code adds it. The price: this site must never serve a file
 * that a person made as a script.
 */
export function pagePolicy(nonce: string, { dev, https, connectSrc = [] }: PolicyOptions): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'none'"],
    "script-src": ["'self'", `'nonce-${nonce}'`, ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", dev ? "'unsafe-inline'" : `'nonce-${nonce}'`],
    // CodeMirror draws tabs with a data: image.
    "img-src": ["'self'", "data:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'", ...connectSrc, ...(dev ? ["ws:"] : [])],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  const policy = Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
  return https ? `${policy}; upgrade-insecure-requests` : policy;
}

/**
 * For everything that isn't a page, such as API answers and scripts: opened as
 * a page, it can load and run nothing. A page the proxy missed gets this too,
 * so it breaks at once instead of being served without protection.
 */
export const RESOURCE_POLICY =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Sent with every response (next.config.ts). */
export function securityHeaders({ https }: Pick<PolicyOptions, "https">) {
  const hsts = https
    ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
    : [];
  return [
    { key: "Content-Security-Policy", value: RESOURCE_POLICY },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    },
    ...hsts,
  ];
}
