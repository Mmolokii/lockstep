import { revokeLink } from "@lockstep/db/links";
import { changeProject } from "../../../../../../lib/change.ts";
import { emptyInput } from "../../../../../../lib/project-input.ts";
import { isUuid } from "../../../../../../lib/uuid.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Revokes a share link, and removes everyone whose access came from it. */
export const DELETE = changeProject(
  "links.manage",
  { limit: { name: "revoke", window: 60, max: 30 }, body: emptyInput },
  async ({ server, user, project, params: { linkId } }) => {
    const ended = isUuid(linkId)
      ? await revokeLink(server.db, { projectId: project.id, by: user.id, linkId })
      : undefined;
    if (ended === undefined) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({
      removed: ended.grantIds.length,
      closed: await server.tellEnded(ended),
    });
  },
);
