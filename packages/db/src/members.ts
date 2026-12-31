import { randomUUID } from "node:crypto";
import { and, asc, count, eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Database } from "./client.ts";
import { type EndedAccess, endGrants, lockProject, type Transaction } from "./grants.ts";
import { projectBlocks, projectMembers, type Role, users } from "./schema.ts";

// Each change locks the project's row and only then looks at who's in it. So
// two owners can't leave, or remove each other, at the same moment, and leave
// a project with none.

/** `forbidden`: whoever asked isn't an owner any more. */
export type MemberProblem = "not-found" | "forbidden" | "last-owner";

interface Target {
  readonly projectId: string;
  /** The owner who's asking. */
  readonly by: string;
  readonly userId: string;
}

const row = (projectId: string, userId: string) =>
  and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId));

async function findMember(tx: Transaction, projectId: string, userId: string) {
  const [member] = await tx
    .select({
      grantId: projectMembers.grantId,
      role: projectMembers.role,
      linkId: projectMembers.linkId,
    })
    .from(projectMembers)
    .where(row(projectId, userId));
  return member;
}

async function isLastOwner(tx: Transaction, projectId: string, role: Role): Promise<boolean> {
  if (role !== "owner") return false;
  const [owners] = await tx
    .select({ count: count() })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.role, "owner")));
  return (owners?.count ?? 0) <= 1;
}

/** Locks the project, then returns the member an owner wants to change. */
async function lockAndFind(tx: Transaction, { projectId, by, userId }: Target) {
  await lockProject(tx, projectId);
  if ((await findMember(tx, projectId, by))?.role !== "owner") return "forbidden";
  return (await findMember(tx, projectId, userId)) ?? "not-found";
}

/** Removes someone, and stops them from coming back by a link. */
export function removeMember(db: Database, target: Target): Promise<EndedAccess | MemberProblem> {
  const { projectId, userId } = target;
  return db.transaction(async (tx) => {
    const member = await lockAndFind(tx, target);
    if (typeof member === "string") return member;
    if (await isLastOwner(tx, projectId, member.role)) return "last-owner";
    await tx.delete(projectMembers).where(row(projectId, userId));
    await tx.insert(projectBlocks).values({ projectId, userId }).onConflictDoNothing();
    const details = { role: member.role };
    await record(tx, target, { action: "member.removed", target: userId, details });
    return endGrants(tx, "removed", [member.grantId]);
  });
}

/** Leaves a project. A link still lets them back in. */
export function leaveProject(
  db: Database,
  { projectId, userId }: { projectId: string; userId: string },
): Promise<EndedAccess | MemberProblem> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const member = await findMember(tx, projectId, userId);
    if (member === undefined) return "not-found";
    if (await isLastOwner(tx, projectId, member.role)) return "last-owner";
    await tx.delete(projectMembers).where(row(projectId, userId));
    const details = { role: member.role };
    await record(tx, { projectId, by: userId }, { action: "member.left", target: userId, details });
    return endGrants(tx, "removed", [member.grantId]);
  });
}

/**
 * Sets someone's role. From then on it's the owner's choice: no link changes
 * it, and revoking the one they joined by doesn't remove them.
 */
export function changeRole(
  db: Database,
  { role, ...target }: Target & { role: Role },
): Promise<EndedAccess | MemberProblem> {
  const { projectId, userId } = target;
  return db.transaction(async (tx) => {
    const member = await lockAndFind(tx, target);
    if (typeof member === "string") return member;
    const changed = {
      action: "member.role-changed",
      target: userId,
      details: { from: member.role, role },
    } as const;
    if (role === member.role) {
      // Already the owner's choice: nothing changes.
      if (member.linkId === null) return endGrants(tx, "changed", []);
      await record(tx, target, changed);
      // The same access as before, so nobody has to reconnect.
      await tx.update(projectMembers).set({ linkId: null }).where(row(projectId, userId));
      return endGrants(tx, "changed", []);
    }
    if (await isLastOwner(tx, projectId, member.role)) return "last-owner";
    await tx
      .update(projectMembers)
      .set({ grantId: randomUUID(), role, linkId: null })
      .where(row(projectId, userId));
    await record(tx, target, changed);
    return endGrants(tx, "changed", [member.grantId]);
  });
}

export interface RemovedPerson {
  readonly userId: string;
  readonly name: string;
  readonly githubLogin: string;
}

/** People an owner removed, oldest first. Check that the person asking may manage members first. */
export function listRemoved(db: Database, projectId: string): Promise<RemovedPerson[]> {
  return db
    .select({ userId: users.id, name: users.name, githubLogin: users.githubLogin })
    .from(projectBlocks)
    .innerJoin(users, eq(users.id, projectBlocks.userId))
    .where(eq(projectBlocks.projectId, projectId))
    .orderBy(asc(projectBlocks.createdAt), asc(users.id));
}

/** Lets a removed person join by a link again. Doesn't add them. False if they weren't blocked. */
export function unblock(db: Database, { projectId, by, userId }: Target): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const lifted = await tx
      .delete(projectBlocks)
      .where(and(eq(projectBlocks.projectId, projectId), eq(projectBlocks.userId, userId)))
      .returning({ userId: projectBlocks.userId });
    if (lifted.length === 0) return false;
    await record(tx, { projectId, by }, { action: "member.unblocked", target: userId });
    return true;
  });
}
