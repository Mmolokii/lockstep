import { addSmokeDocument } from "@lockstep/db/documents";
import { logEvent } from "../../../../lib/log.ts";
import { getServer } from "../../../../lib/server.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const answer = (status: number, body: object) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * A room token for the deploy's smoke test (ADR 0021). Not made by `change`:
 * nobody is signed in, and GitHub's signed statement takes the session's place.
 */
export async function POST(request: Request): Promise<Response> {
  const server = getServer();
  if (server?.smoke === undefined || server.rooms === undefined) {
    return answer(404, { error: "not found" });
  }
  const { db, rooms, smoke } = server;
  if (!(await smoke.allows(request.headers.get("authorization")))) {
    return answer(401, { error: "not the deploy workflow" });
  }
  const { docId } = smoke;
  try {
    if (!(await addSmokeDocument(db, docId))) {
      return answer(409, { error: "the test document belongs to a project" });
    }
  } catch (error) {
    logEvent("error", "the smoke test's document couldn't be made", error);
    return answer(500, { error: "something went wrong" });
  }
  // Nothing can end this access, so the grant only needs to be an ID no person has.
  const token = rooms.issue({ userId: "smoke-test", docId, role: "editor", grantId: docId });
  return answer(200, {
    token,
    docId,
    url: rooms.syncUrl,
    release: process.env.LOCKSTEP_RELEASE ?? null,
  });
}
