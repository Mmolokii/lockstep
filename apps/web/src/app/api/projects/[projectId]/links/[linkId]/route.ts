import { revokeLink } from "@lockstep/db/links";
import { z } from "zod";
import { changeProject } from "../../../../../../lib/change.ts";
import { isUuid } from "../../../../../../lib/uuid.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Revokes a share link, and removes everyone whose access came from it. */
export const DELETE = changeProject(
  "links.manage",
  { limit: { name: "revoke", window: 60, max: 30 }, body: z.strictObject({}) },
  async ({ server, project, params: { linkId } }) => {
    const removed = isUuid(linkId)
      ? await revokeLink(server.db, { projectId: project.id, linkId })
      : undefined;
    return removed === undefined
      ? Response.json({ error: "not found" }, { status: 404 })
      : Response.json({ removed });
  },
);
