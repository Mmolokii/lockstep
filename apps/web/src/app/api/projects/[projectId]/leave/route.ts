import { leaveProject } from "@lockstep/db/members";
import { changeProject } from "../../../../../lib/change.ts";
import { MEMBERS_LIMIT, memberAnswer } from "../../../../../lib/members.ts";
import { emptyInput } from "../../../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Leaves a project. The last owner can't. */
export const POST = changeProject(
  "project.leave",
  { limit: MEMBERS_LIMIT, body: emptyInput },
  async ({ server, user, project }) =>
    memberAnswer(server, await leaveProject(server.db, { projectId: project.id, userId: user.id })),
);
