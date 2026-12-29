import { findInvitation } from "@lockstep/db/links";
import { change } from "../../../../lib/change.ts";
import { joinInput } from "../../../../lib/project-input.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** What a share link would do. It changes nothing, but the secret has to travel in a body, so it's a POST. */
export const POST = change(
  { limit: { name: "join-preview", window: 60, max: 10 }, body: joinInput },
  async ({ server, user, body }) => {
    const invitation = await findInvitation(server.db, { secret: body.secret, userId: user.id });
    return invitation === undefined
      ? Response.json({ error: "not found" }, { status: 404 })
      : Response.json(invitation, { headers: { "cache-control": "no-store" } });
  },
);
