import { issuerFromEnv, respondWithToken, type TokenIssuer } from "../../../lib/room-token.ts";

// Read at request time: the settings are runtime secrets, never build-time constants.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

let issuer: TokenIssuer | undefined | null = null;

export function POST(request: Request): Promise<Response> {
  if (issuer === null) issuer = issuerFromEnv(process.env);
  return respondWithToken(request, issuer);
}
