import { deleteProject, renameProject } from "@lockstep/db/projects";
import { changeProject } from "../../../../lib/change.ts";
import { MEMBERS_LIMIT, memberAnswer } from "../../../../lib/members.ts";
import { emptyInput, projectInput } from "../../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const PATCH = changeProject(
  "project.rename",
  { limit: { name: "rename", window: 60, max: 30 }, body: projectInput },
  async ({ server, user, project, body }) => {
    await renameProject(server.db, { projectId: project.id, by: user.id, name: body.name });
    return new Response(null, { status: 204 });
  },
);

/** Deletes a project with everything in it. */
export const DELETE = changeProject(
  "project.delete",
  { limit: MEMBERS_LIMIT, body: emptyInput },
  async ({ server, user, project }) =>
    memberAnswer(server, await deleteProject(server.db, { projectId: project.id, by: user.id })),
);
