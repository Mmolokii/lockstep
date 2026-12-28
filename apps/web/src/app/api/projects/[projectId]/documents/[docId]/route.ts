import { addDocument } from "@lockstep/db/documents";
import { changeProject } from "../../../../../../lib/change.ts";
import { documentInput, MAX_DOCUMENTS } from "../../../../../../lib/project-input.ts";
import { isUuid } from "../../../../../../lib/uuid.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const refuse = (status: number, error: string) => Response.json({ error }, { status });

/** Creates a document. The browser picks the ID, so it can start one offline and repeat this safely. */
export const PUT = changeProject(
  "files.edit",
  { limit: { name: "create", window: 3600, max: 60 }, body: documentInput },
  async ({ server, project, params, body }) => {
    const id = params.docId;
    if (!isUuid(id)) return refuse(400, "the ID must be a lowercase UUID");
    const result = await addDocument(server.db, {
      id,
      projectId: project.id,
      kind: body.kind,
      max: MAX_DOCUMENTS,
    });
    switch (result) {
      case "added":
        return new Response(null, { status: 204 });
      case "taken":
        return refuse(409, "that ID is already used");
      case "full":
        return refuse(409, `a project can have ${MAX_DOCUMENTS} documents`);
      case "no-project":
        return refuse(404, "not found");
    }
  },
);
