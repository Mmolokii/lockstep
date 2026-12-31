import { unblock } from "@lockstep/db/members";
import { changeProject } from "../../../../../../lib/change.ts";
import { MEMBERS_LIMIT } from "../../../../../../lib/members.ts";
import { emptyInput } from "../../../../../../lib/project-input.ts";
import { isUuid } from "../../../../../../lib/uuid.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Lets someone who was removed join by a link again. Doesn't add them. */
export const DELETE = changeProject(
  "members.manage",
  { limit: MEMBERS_LIMIT, body: emptyInput },
  async ({ server, user, project, params: { userId } }) => {
    const lifted =
      isUuid(userId) && (await unblock(server.db, { projectId: project.id, by: user.id, userId }));
    return lifted
      ? Response.json({ ok: true })
      : Response.json({ error: "not found" }, { status: 404 });
  },
);
