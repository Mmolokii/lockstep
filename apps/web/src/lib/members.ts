import type { EndedAccess } from "@lockstep/db/grants";
import type { MemberProblem } from "@lockstep/db/members";
import type { Server } from "./server.ts";

/** Changes to a project's members, per person. */
export const MEMBERS_LIMIT = { name: "members", window: 60, max: 30 } as const;

const PROBLEMS: Record<MemberProblem, [status: number, error: string]> = {
  "not-found": [404, "not found"],
  forbidden: [403, "your role doesn't allow this"],
  "last-owner": [409, "a project needs an owner"],
};

/** Ends the sessions this change ended, and answers. `closed`: whether that's sure to be done already. */
export async function memberAnswer(
  server: Server,
  result: EndedAccess | MemberProblem,
): Promise<Response> {
  if (typeof result === "string") {
    const [status, error] = PROBLEMS[result];
    return Response.json({ error }, { status });
  }
  return Response.json({ closed: await server.tellEnded(result) });
}
