import type { Role } from "@lockstep/db/schema";

/** What each action needs (RFC 0003). Someone who isn't a member can do nothing. */
const ALLOWED = {
  "project.read": ["owner", "editor", "viewer"],
  "project.leave": ["owner", "editor", "viewer"],
  "files.edit": ["owner", "editor"],
  "version.restore": ["owner", "editor"],
  "links.manage": ["owner"],
  "members.manage": ["owner"],
  "project.rename": ["owner"],
  "project.delete": ["owner"],
  "audit.read": ["owner"],
} as const satisfies Record<string, readonly Role[]>;

export type Action = keyof typeof ALLOWED;

/** May someone with this role do this? The only place that decides. */
export function can(role: Role, action: Action): boolean {
  return (ALLOWED[action] as readonly Role[]).includes(role);
}
