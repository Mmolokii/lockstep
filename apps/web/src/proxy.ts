import { type NextRequest, NextResponse } from "next/server";
import { newNonce, pagePolicy, policyFromEnv } from "./lib/security-headers.ts";

/** Gives every page its own script nonce. Access is checked by the pages and routes, never here. */
export function proxy(request: NextRequest) {
  const policy = pagePolicy(newNonce(), policyFromEnv(process.env));
  // Next reads the nonce from the request's copy, so one sent by the browser has to be replaced.
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  // Everything but the API and built files, which keep the policy from next.config.ts.
  matcher: "/((?!api/|_next/static/).*)",
};
