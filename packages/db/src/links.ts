import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, isNull, or, sql } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Database } from "./client.ts";
import { type EndedAccess, endGrants, lockProject, type Transaction } from "./grants.ts";
import {
  type LinkRole,
  projectBlocks,
  projectMembers,
  projects,
  type Role,
  shareLinks,
} from "./schema.ts";

// Everything that changes links or joins locks the project's row first, so
// nobody can join by a link while it's being revoked.

export interface ShareLink {
  readonly id: string;
  readonly role: LinkRole;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly expired: boolean;
  /** People whose access came from this link, and ends with it. */
  readonly members: number;
}

/** What a link would do for one person. `none`: they already have as much, or an owner chose their role. */
export type LinkEffect = "join" | "raise" | "none";

export interface Invitation {
  readonly name: string;
  readonly role: LinkRole;
  readonly effect: LinkEffect;
}

/** 128 random bits can't be guessed, so a fast hash is enough (RFC 0003). */
const hash = (secret: string) => createHash("sha256").update(secret).digest("base64url");

/** Creates a link. This is the only time its secret exists outside the person's hands. */
export function createLink(
  db: Database,
  {
    projectId,
    userId,
    role,
    expiresInDays,
    max,
  }: {
    projectId: string;
    userId: string;
    role: LinkRole;
    expiresInDays: number | null;
    max: number;
  },
): Promise<{ id: string; secret: string } | "full" | "no-project"> {
  return db.transaction(async (tx) => {
    if (!(await lockProject(tx, projectId))) return "no-project";
    const [existing] = await tx
      .select({ count: count() })
      .from(shareLinks)
      .where(eq(shareLinks.projectId, projectId));
    if ((existing?.count ?? 0) >= max) return "full";
    const secret = randomBytes(16).toString("base64url");
    const [link] = await tx
      .insert(shareLinks)
      .values({
        projectId,
        role,
        tokenHash: hash(secret),
        createdBy: userId,
        expiresAt:
          expiresInDays === null ? null : sql`now() + make_interval(days => ${expiresInDays})`,
      })
      .returning({ id: shareLinks.id });
    if (link === undefined) throw new Error("creating a link returned no row");
    await record(
      tx,
      { projectId, by: userId },
      { action: "link.created", target: link.id, details: { role } },
    );
    return { id: link.id, secret };
  });
}

/** A project's links, oldest first. Check that the person asking may manage them first. */
export function listLinks(db: Database, projectId: string): Promise<ShareLink[]> {
  return db
    .select({
      id: shareLinks.id,
      role: shareLinks.role,
      createdAt: shareLinks.createdAt,
      expiresAt: shareLinks.expiresAt,
      expired: sql<boolean>`coalesce(${shareLinks.expiresAt} <= now(), false)`,
      members: count(projectMembers.grantId),
    })
    .from(shareLinks)
    .leftJoin(projectMembers, eq(projectMembers.linkId, shareLinks.id))
    .where(eq(shareLinks.projectId, projectId))
    .groupBy(shareLinks.id)
    .orderBy(asc(shareLinks.createdAt), asc(shareLinks.id));
}

/** Deletes a link and the access it gave. Returns the access that ended; undefined if there's no such link. */
export function revokeLink(
  db: Database,
  { projectId, by, linkId }: { projectId: string; by: string; linkId: string },
): Promise<EndedAccess | undefined> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const removed = await tx
      .delete(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.linkId, linkId)))
      .returning({
        grantId: projectMembers.grantId,
        userId: projectMembers.userId,
        role: projectMembers.role,
      });
    const [link] = await tx
      .delete(shareLinks)
      .where(and(eq(shareLinks.projectId, projectId), eq(shareLinks.id, linkId)))
      .returning({ role: shareLinks.role });
    // Nobody can have joined by a link of another project, so nothing was removed either.
    if (link === undefined) return undefined;
    await record(
      tx,
      { projectId, by },
      { action: "link.revoked", target: linkId, details: { role: link.role } },
      ...removed.map(({ userId, role }) => ({
        action: "member.removed" as const,
        target: userId,
        details: { role, linkId },
      })),
    );
    return endGrants(
      tx,
      "removed",
      removed.map((member) => member.grantId),
    );
  });
}

/** An owner's choice wins: a link changes only access that came from a link, and never lowers it. */
function effectOn(
  current: { role: Role; linkId: string | null } | undefined,
  role: LinkRole,
): LinkEffect {
  if (current === undefined) return "join";
  return current.linkId !== null && current.role === "viewer" && role === "editor"
    ? "raise"
    : "none";
}

/** Undefined if the link is wrong, expired or revoked, or this person was removed: they can't tell which. */
async function readLink(
  db: Database | Transaction,
  { secret, userId }: { secret: string; userId: string },
) {
  const [link] = await db
    .select({
      id: shareLinks.id,
      projectId: shareLinks.projectId,
      role: shareLinks.role,
      name: projects.name,
    })
    .from(shareLinks)
    .innerJoin(projects, eq(projects.id, shareLinks.projectId))
    .leftJoin(
      projectBlocks,
      and(eq(projectBlocks.projectId, shareLinks.projectId), eq(projectBlocks.userId, userId)),
    )
    .where(
      and(
        eq(shareLinks.tokenHash, hash(secret)),
        or(isNull(shareLinks.expiresAt), gt(shareLinks.expiresAt, sql`now()`)),
        isNull(projectBlocks.userId),
      ),
    );
  if (link === undefined) return undefined;
  const [current] = await db
    .select({
      grantId: projectMembers.grantId,
      role: projectMembers.role,
      linkId: projectMembers.linkId,
    })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, link.projectId), eq(projectMembers.userId, userId)));
  return { ...link, grantId: current?.grantId, effect: effectOn(current, link.role) };
}

/** What following a link would do, without doing it. */
export async function findInvitation(
  db: Database,
  who: { secret: string; userId: string },
): Promise<Invitation | undefined> {
  const link = await readLink(db, who);
  return link && { name: link.name, role: link.role, effect: link.effect };
}

/** Follows a link. Undefined if it doesn't work for this person. `ended` is the access it replaced. */
export function joinByLink(
  db: Database,
  who: { secret: string; userId: string },
): Promise<{ projectId: string; ended: EndedAccess } | undefined> {
  return db.transaction(async (tx) => {
    const found = await readLink(tx, who);
    if (found === undefined) return undefined;
    await lockProject(tx, found.projectId);
    // Read again: it may have been revoked, or this person removed, while waiting for the lock.
    const link = await readLink(tx, who);
    if (link === undefined) return undefined;
    const { projectId, role, id: linkId } = link;
    const { userId } = who;
    if (link.effect === "join") {
      await tx.insert(projectMembers).values({ projectId, userId, role, linkId });
      await record(
        tx,
        { projectId, by: userId },
        { action: "member.joined", target: userId, details: { role, linkId } },
      );
    } else if (link.effect === "raise") {
      await tx
        .update(projectMembers)
        .set({ grantId: randomUUID(), role, linkId })
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)));
      await record(
        tx,
        { projectId, by: userId },
        {
          action: "member.role-changed",
          target: userId,
          // Only a viewer can get more from a link.
          details: { from: "viewer", role, linkId },
        },
      );
    }
    const replaced = link.effect === "raise" && link.grantId ? [link.grantId] : [];
    return { projectId, ended: await endGrants(tx, "changed", replaced) };
  });
}
