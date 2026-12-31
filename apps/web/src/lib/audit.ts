import type { AuditEntry, AuditPerson } from "@lockstep/db/audit";

export const AUDIT_PAGE = 50;

/** Names can be copied, and usernames belong to one account at a time, so both are shown. */
const who = (person: AuditPerson | null) =>
  person ? `${person.name} (${person.githubLogin})` : "someone whose account is gone";

/** Links have no name. The start of its ID is enough to find the other entries about one. */
const link = (id: string | undefined) => `link ${id?.slice(0, 8)}`;

/** An entry as a sentence. */
export function describeEntry(entry: AuditEntry): string {
  const { action, targetId, details } = entry;
  const { role, from, linkId } = details;
  const actor = who(entry.actor);
  const person = who(entry.person);
  const own = entry.actorId === targetId;
  switch (action) {
    case "project.created":
      return `${actor} created the project`;
    case "project.renamed":
      return `${actor} renamed the project`;
    case "project.deleted":
      return `${actor} deleted the project`;
    case "member.joined":
      return `${actor} joined as ${role} by ${link(linkId)}`;
    case "member.left":
      return `${actor} left, and was ${role}`;
    case "member.removed":
      return linkId === undefined
        ? `${actor} removed ${person}, who was ${role}`
        : `${actor} removed ${person}, who was ${role}, by revoking ${link(linkId)}`;
    case "member.role-changed":
      if (linkId !== undefined) return `${actor} went from ${from} to ${role} by ${link(linkId)}`;
      if (from === role)
        return `${actor} kept ${person} as ${role}, whatever happens to their link`;
      return `${actor} changed ${own ? "their own" : `${person}'s`} role from ${from} to ${role}`;
    case "member.unblocked":
      return `${actor} let ${person} join by a link again`;
    case "link.created":
      return `${actor} created ${link(targetId)}, for ${role}s`;
    case "link.revoked":
      return `${actor} revoked ${link(targetId)}, for ${role}s`;
  }
}

/** The same for everyone, whatever their language or time zone. */
export const auditTime = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Where a page of entries starts, from the address. Undefined for anything but a position. */
export function auditPosition(value: unknown): number | undefined {
  return typeof value === "string" && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : undefined;
}
