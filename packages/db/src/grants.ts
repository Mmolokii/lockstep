import { eq, lt, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { type EndReason, endedGrants, projects } from "./schema.ts";

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Access that has just ended. Tell the sync server once the change is committed. */
export interface EndedAccess {
  readonly reason: EndReason;
  readonly grantIds: readonly string[];
}

/** Everything that changes who's in a project does this first, so those changes happen one at a time. */
export async function lockProject(tx: Transaction, projectId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  return rows.length > 0;
}

/**
 * Records that these grants ended, in the transaction that ends them. The sync
 * server reads this if the notice about it is lost.
 */
export async function endGrants(
  tx: Transaction,
  reason: EndReason,
  grantIds: readonly string[],
): Promise<EndedAccess> {
  if (grantIds.length > 0) {
    await tx.insert(endedGrants).values(grantIds.map((grantId) => ({ grantId, reason })));
    // Every token that names them expired long ago.
    await tx.delete(endedGrants).where(lt(endedGrants.endedAt, sql`now() - interval '1 day'`));
  }
  return { reason, grantIds };
}
