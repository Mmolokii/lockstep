import { joinByLink } from "@lockstep/db/links";
import { change } from "../../../lib/change.ts";
import { joinInput } from "../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Joins a project by its share link. The answer is the same whether the link is wrong, over or not for this person. */
export const POST = change(
  { limit: { name: "join", window: 60, max: 10 }, body: joinInput },
  async ({ server, user, body }) => {
    const joined = await joinByLink(server.db, { secret: body.secret, userId: user.id });
    if (joined === undefined) return Response.json({ error: "not found" }, { status: 404 });
    // A viewer who became an editor can write in the documents they have open.
    await server.tellEnded(joined.ended);
    return Response.json({ projectId: joined.projectId });
  },
);
