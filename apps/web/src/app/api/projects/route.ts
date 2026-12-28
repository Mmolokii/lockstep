import { createProject } from "@lockstep/db/projects";
import { change } from "../../../lib/change.ts";
import { MAX_OWNED_PROJECTS, projectInput } from "../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = change(
  { limit: { name: "create", window: 3600, max: 60 }, body: projectInput },
  async ({ server, user, body }) => {
    const id = await createProject(server.db, {
      userId: user.id,
      name: body.name,
      maxOwned: MAX_OWNED_PROJECTS,
    });
    return id === undefined
      ? Response.json({ error: `you already own ${MAX_OWNED_PROJECTS} projects` }, { status: 409 })
      : Response.json({ id }, { status: 201 });
  },
);
