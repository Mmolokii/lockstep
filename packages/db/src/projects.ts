import { and, asc, count, desc, eq, ne } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Database } from "./client.ts";
import { type EndedAccess, endGrants, lockProject } from "./grants.ts";
import { projectMembers, projects, type Role, users } from "./schema.ts";

// Every read here starts from the membership row of the person asking, so a
// project they aren't in comes back exactly like one that doesn't exist.

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
}

export interface Member {
  readonly userId: string;
  readonly name: string;
  readonly githubLogin: string;
  readonly role: Role;
  /** The link their access came from, if an owner didn't decide it. */
  readonly linkId: string | null;
}

/** Creates a project owned by this person. Undefined if they already own `maxOwned`. */
export async function createProject(
  db: Database,
  { userId, name, maxOwned }: { userId: string; name: string; maxOwned: number },
): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    // Locks the person's row, so requests at the same moment can't all pass the count.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const [owned] = await tx
      .select({ count: count() })
      .from(projectMembers)
      .where(and(eq(projectMembers.userId, userId), eq(projectMembers.role, "owner")));
    if ((owned?.count ?? 0) >= maxOwned) return undefined;
    const [project] = await tx.insert(projects).values({ name }).returning({ id: projects.id });
    if (project === undefined) throw new Error("creating a project returned no row");
    await tx.insert(projectMembers).values({ projectId: project.id, userId, role: "owner" });
    await record(
      tx,
      { projectId: project.id, by: userId },
      { action: "project.created", target: project.id },
    );
    return project.id;
  });
}

/** The projects this person is in, newest first. */
export function listProjects(db: Database, userId: string): Promise<ProjectSummary[]> {
  return db
    .select({ id: projects.id, name: projects.name, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(eq(projectMembers.userId, userId))
    .orderBy(desc(projects.createdAt), asc(projects.id));
}

/** The project as this person sees it. Undefined if they aren't in it, or it doesn't exist. */
export async function findProject(
  db: Database,
  { projectId, userId }: { projectId: string; userId: string },
): Promise<ProjectSummary | undefined> {
  const [project] = await db
    .select({ id: projects.id, name: projects.name, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)));
  return project;
}

/** Everyone in a project, in the order they joined. Check that the person asking is in it first. */
export function listMembers(db: Database, projectId: string): Promise<Member[]> {
  return db
    .select({
      userId: users.id,
      name: users.name,
      githubLogin: users.githubLogin,
      role: projectMembers.role,
      linkId: projectMembers.linkId,
    })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(asc(projectMembers.createdAt), asc(users.id));
}

/** Renames a project. The log says that it was, not what it was called. */
export function renameProject(
  db: Database,
  { projectId, by, name }: { projectId: string; by: string; name: string },
): Promise<void> {
  return db.transaction(async (tx) => {
    // This locks the row too. The same name again isn't a change.
    const renamed = await tx
      .update(projects)
      .set({ name })
      .where(and(eq(projects.id, projectId), ne(projects.name, name)))
      .returning({ id: projects.id });
    if (renamed.length === 0) return;
    await record(tx, { projectId, by }, { action: "project.renamed", target: projectId });
  });
}

/**
 * Deletes a project and everything in it, for good. The foreign keys do the
 * rest: documents, their updates and snapshots, links and blocks. Someone
 * writing at that moment finds no document, so nothing comes back (RFC 0002).
 */
export function deleteProject(
  db: Database,
  { projectId, by }: { projectId: string; by: string },
): Promise<EndedAccess | "not-found" | "forbidden"> {
  return db.transaction(async (tx) => {
    if (!(await lockProject(tx, projectId))) return "not-found";
    const [asking] = await tx
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, by)));
    if (asking?.role !== "owner") return "forbidden";
    const members = await tx
      .delete(projectMembers)
      .where(eq(projectMembers.projectId, projectId))
      .returning({ grantId: projectMembers.grantId });
    await tx.delete(projects).where(eq(projects.id, projectId));
    await record(tx, { projectId, by }, { action: "project.deleted", target: projectId });
    // Last, because a big project takes a while, and the sync server looks for
    // access that ended in the past minute.
    return endGrants(
      tx,
      "deleted",
      members.map((member) => member.grantId),
    );
  });
}
