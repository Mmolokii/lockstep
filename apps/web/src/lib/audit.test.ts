import type { AuditEntry } from "@lockstep/db/audit";
import { expect, it } from "vitest";
import { auditPosition, auditTime, describeEntry } from "./audit.ts";

const LINK = "3f9a2c1b-0000-4000-8000-000000000000";
const ana = { name: "Ana", githubLogin: "ana1" };
const ben = { name: "Ben", githubLogin: "ben2" };
const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  id: 1,
  action: "project.created",
  actorId: "a",
  actor: ana,
  targetId: "b",
  person: null,
  details: {},
  createdAt: new Date(0),
  ...over,
});

it.each<[Partial<AuditEntry>, string]>([
  [{ action: "project.created" }, "Ana (ana1) created the project"],
  [{ action: "project.renamed" }, "Ana (ana1) renamed the project"],
  [{ action: "project.deleted" }, "Ana (ana1) deleted the project"],
  [
    { action: "member.joined", details: { role: "editor", linkId: LINK } },
    "Ana (ana1) joined as editor by link 3f9a2c1b",
  ],
  [{ action: "member.left", details: { role: "viewer" } }, "Ana (ana1) left, and was viewer"],
  [
    { action: "member.removed", person: ben, details: { role: "editor" } },
    "Ana (ana1) removed Ben (ben2), who was editor",
  ],
  [
    { action: "member.removed", person: ben, details: { role: "editor", linkId: LINK } },
    "Ana (ana1) removed Ben (ben2), who was editor, by revoking link 3f9a2c1b",
  ],
  [
    { action: "member.role-changed", person: ben, details: { from: "viewer", role: "owner" } },
    "Ana (ana1) changed Ben (ben2)'s role from viewer to owner",
  ],
  [
    { action: "member.role-changed", targetId: "a", details: { from: "owner", role: "editor" } },
    "Ana (ana1) changed their own role from owner to editor",
  ],
  [
    { action: "member.role-changed", person: ben, details: { from: "viewer", role: "viewer" } },
    "Ana (ana1) kept Ben (ben2) as viewer, whatever happens to their link",
  ],
  [
    {
      action: "member.role-changed",
      targetId: "a",
      details: { from: "viewer", role: "editor", linkId: LINK },
    },
    "Ana (ana1) went from viewer to editor by link 3f9a2c1b",
  ],
  [{ action: "member.unblocked", person: ben }, "Ana (ana1) let Ben (ben2) join by a link again"],
  [
    { action: "link.created", targetId: LINK, details: { role: "viewer" } },
    "Ana (ana1) created link 3f9a2c1b, for viewers",
  ],
  [
    { action: "link.revoked", targetId: LINK, details: { role: "editor" } },
    "Ana (ana1) revoked link 3f9a2c1b, for editors",
  ],
  [
    { action: "member.removed", actor: null, details: { role: "viewer" } },
    "someone whose account is gone removed someone whose account is gone, who was viewer",
  ],
])("says what happened: %#", (over, text) => {
  expect(describeEntry(entry(over))).toBe(text);
});

it("shows the time in UTC", () => {
  expect(auditTime(new Date("2026-12-31T09:05:59.999Z"))).toBe("2026-12-31 09:05 UTC");
});

it("only takes a position from the address", () => {
  expect(auditPosition("42")).toBe(42);
  for (const bad of [undefined, "", "0", "-1", "1.5", "1e3", " 1", "x", "9".repeat(16), ["1"]]) {
    expect(auditPosition(bad)).toBeUndefined();
  }
});
