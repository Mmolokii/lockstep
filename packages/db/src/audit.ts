import { and, desc, eq, lt } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "./client.ts";
import type { Transaction } from "./grants.ts";
import { type AuditAction, type AuditDetails, auditLog, users } from "./schema.ts";

/** One thing that happened. The start of `action` says what `target` is the ID of. */
export interface AuditEvent {
  readonly action: AuditAction;
  readonly target: string;
  readonly details?: AuditDetails;
}

/**
 * Adds to the audit log, in the transaction that makes the change: either both
 * happen or neither does. Lock the project first, so entries are in the order
 * things happened.
 */
export async function record(
  tx: Transaction,
  { projectId, by }: { projectId: string; by: string },
  ...events: readonly AuditEvent[]
): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(auditLog).values(
    events.map(({ action, target, details = {} }) => ({
      projectId,
      actorId: by,
      action,
      targetType: action.slice(0, action.indexOf(".")),
      targetId: target,
      details,
    })),
  );
}

export interface AuditPerson {
  readonly name: string;
  readonly githubLogin: string;
}

export interface AuditEntry {
  readonly id: number;
  readonly action: AuditAction;
  readonly actorId: string;
  /** As they're called now. Null if their account is gone. */
  readonly actor: AuditPerson | null;
  readonly targetId: string;
  /** The person this was done to. Null for a project or a link, or if their account is gone. */
  readonly person: AuditPerson | null;
  readonly details: AuditDetails;
  readonly createdAt: Date;
}

/** A project's entries, newest first, older than `before`. Check that the person asking may read them first. */
export function listAudit(
  db: Database,
  { projectId, before, limit }: { projectId: string; before?: number | undefined; limit: number },
): Promise<AuditEntry[]> {
  const actor = alias(users, "actor");
  const person = alias(users, "person");
  return db
    .select({
      id: auditLog.id,
      action: auditLog.action,
      actorId: auditLog.actorId,
      actor: { name: actor.name, githubLogin: actor.githubLogin },
      targetId: auditLog.targetId,
      person: { name: person.name, githubLogin: person.githubLogin },
      details: auditLog.details,
      createdAt: auditLog.createdAt,
    })
    .from(auditLog)
    .leftJoin(actor, eq(actor.id, auditLog.actorId))
    .leftJoin(person, and(eq(auditLog.targetType, "member"), eq(person.id, auditLog.targetId)))
    .where(
      and(
        eq(auditLog.projectId, projectId),
        before === undefined ? undefined : lt(auditLog.id, before),
      ),
    )
    .orderBy(desc(auditLog.id))
    .limit(limit);
}
