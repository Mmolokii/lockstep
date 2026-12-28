import { ROLES } from "@lockstep/db/schema";
import { expect, it } from "vitest";
import { can } from "./roles.ts";

// RFC 0003's table, written out again so that changing one side alone fails.
it.each([
  ["project.read", "owner editor viewer"],
  ["project.leave", "owner editor viewer"],
  ["files.edit", "owner editor"],
  ["version.restore", "owner editor"],
  ["links.manage", "owner"],
  ["members.manage", "owner"],
  ["project.rename", "owner"],
  ["project.delete", "owner"],
  ["audit.read", "owner"],
] as const)("%s: %s", (action, allowed) => {
  expect(ROLES.filter((role) => can(role, action)).join(" ")).toBe(allowed);
});
