import { getServer } from "../../../../lib/server.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(request: Request): Promise<Response> {
  const auth = getServer()?.auth;
  if (auth === undefined) return Response.json({ error: "sign-in is off" }, { status: 404 });
  return auth.handle(request);
}

export { handle as GET, handle as POST };
