import { and, asc, count, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import type { ProjectSummary } from "./projects.ts";
import { type DocumentKind, documents, projectMembers, projects } from "./schema.ts";

/** A person's way into a document: its project, their role there, and the grant that gives it. */
export interface DocumentAccess extends ProjectSummary {
  readonly grantId: string;
}

/**
 * What this person may do with a document, decided by the document's own
 * project. Undefined if they aren't in it, or there's no such document.
 */
export async function findDocumentAccess(
  db: Database,
  { docId, userId }: { docId: string; userId: string },
): Promise<DocumentAccess | undefined> {
  const [access] = await db
    .select({
      id: projects.id,
      name: projects.name,
      role: projectMembers.role,
      grantId: projectMembers.grantId,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(projectMembers, eq(projectMembers.projectId, projects.id))
    .where(and(eq(documents.id, docId), eq(projectMembers.userId, userId)));
  return access;
}

/** `taken`: the ID is another project's, or another kind's. `full`: the project has `max` already. */
export type AddDocumentResult = "added" | "taken" | "full" | "no-project";

/** Adds an empty document to a project. The ID comes from the browser, and repeating this is harmless. */
export function addDocument(
  db: Database,
  { id, projectId, kind, max }: { id: string; projectId: string; kind: DocumentKind; max: number },
): Promise<AddDocumentResult> {
  return db.transaction(async (tx) => {
    // Locks the project's row, so requests at the same moment can't all pass the count.
    const project = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    if (project.length === 0) return "no-project";
    const [found] = await tx
      .select({ projectId: documents.projectId, kind: documents.kind })
      .from(documents)
      .where(eq(documents.id, id));
    if (found !== undefined) {
      return found.projectId === projectId && found.kind === kind ? "added" : "taken";
    }
    const [stored] = await tx
      .select({ count: count() })
      .from(documents)
      .where(eq(documents.projectId, projectId));
    if ((stored?.count ?? 0) >= max) return "full";
    const added = await tx
      .insert(documents)
      .values({ id, projectId, kind })
      .onConflictDoNothing()
      .returning({ id: documents.id });
    // Another project may have taken the ID since the first look.
    return added.length > 0 ? "added" : "taken";
  });
}

/**
 * Makes sure the smoke test's document exists (ADR 0021). It's in no project, so
 * nobody can open it by being in one. False if the ID is a project's document.
 */
export async function addSmokeDocument(db: Database, id: string): Promise<boolean> {
  await db.insert(documents).values({ id }).onConflictDoNothing();
  const [found] = await db
    .select({ projectId: documents.projectId })
    .from(documents)
    .where(eq(documents.id, id));
  return found !== undefined && found.projectId === null;
}

/** The IDs of a project's files, oldest first. Check that the person asking is in it first. */
export async function listFiles(db: Database, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.projectId, projectId), eq(documents.kind, "file")))
    .orderBy(asc(documents.createdAt), asc(documents.id));
  return rows.map((row) => row.id);
}
