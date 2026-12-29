import { createLink } from "@lockstep/db/links";
import { changeProject } from "../../../../../lib/change.ts";
import { linkInput, MAX_LINKS } from "../../../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Creates a share link. Its secret is in this answer and nowhere else, so an owner who loses it makes a new one. */
export const POST = changeProject(
  "links.manage",
  { limit: { name: "create", window: 3600, max: 60 }, body: linkInput },
  async ({ server, user, project, body }) => {
    const link = await createLink(server.db, {
      projectId: project.id,
      userId: user.id,
      ...body,
      max: MAX_LINKS,
    });
    switch (link) {
      case "full":
        return Response.json({ error: `a project can have ${MAX_LINKS} links` }, { status: 409 });
      case "no-project":
        return Response.json({ error: "not found" }, { status: 404 });
      default:
        return Response.json(link, { status: 201, headers: { "cache-control": "no-store" } });
    }
  },
);
