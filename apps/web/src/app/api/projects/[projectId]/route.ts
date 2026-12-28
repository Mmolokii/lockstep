import { renameProject } from "@lockstep/db/projects";
import { changeProject } from "../../../../lib/change.ts";
import { projectInput } from "../../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const PATCH = changeProject(
  "project.rename",
  { limit: { name: "rename", window: 60, max: 30 }, body: projectInput },
  async ({ server, project, body }) => {
    await renameProject(server.db, project.id, body.name);
    return new Response(null, { status: 204 });
  },
);
