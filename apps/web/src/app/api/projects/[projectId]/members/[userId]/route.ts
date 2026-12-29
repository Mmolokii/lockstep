import { changeRole, removeMember } from "@lockstep/db/members";
import { changeProject } from "../../../../../../lib/change.ts";
import { MEMBERS_LIMIT, memberAnswer } from "../../../../../../lib/members.ts";
import { emptyInput, roleInput } from "../../../../../../lib/project-input.ts";
import { isUuid } from "../../../../../../lib/uuid.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Sets someone's role. */
export const PATCH = changeProject(
  "members.manage",
  { limit: MEMBERS_LIMIT, body: roleInput },
  async ({ server, user, project, params: { userId }, body: { role } }) =>
    memberAnswer(
      server,
      isUuid(userId)
        ? await changeRole(server.db, { projectId: project.id, by: user.id, userId, role })
        : "not-found",
    ),
);

/** Removes someone, and stops them from coming back by a link. */
export const DELETE = changeProject(
  "members.manage",
  { limit: MEMBERS_LIMIT, body: emptyInput },
  async ({ server, user, project, params: { userId } }) => {
    // They'd be stopped from coming back too, which nobody wants for themselves.
    if (userId === user.id) return Response.json({ error: "leave instead" }, { status: 400 });
    return memberAnswer(
      server,
      isUuid(userId)
        ? await removeMember(server.db, { projectId: project.id, by: user.id, userId })
        : "not-found",
    );
  },
);
