import { and, asc, count, desc, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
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

export async function renameProject(db: Database, projectId: string, name: string): Promise<void> {
  await db.update(projects).set({ name }).where(eq(projects.id, projectId));
}
