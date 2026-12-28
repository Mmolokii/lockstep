import { z } from "zod";
import { changeDocument } from "../../../../../lib/change.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** A token for the sync server. In the body and never cached; a URL would end up in logs. */
export const POST = changeDocument(
  "project.read",
  { limit: { name: "token", window: 60, max: 120 }, body: z.strictObject({}) },
  async ({ rooms, user, docId, access }) => {
    const token = rooms.issue({
      userId: user.id,
      docId,
      role: access.role,
      grantId: access.grantId,
    });
    return Response.json(
      { token, url: rooms.syncUrl },
      { headers: { "cache-control": "no-store" } },
    );
  },
);
