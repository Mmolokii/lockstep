import { listAudit } from "@lockstep/db/audit";
import { afterAll, beforeAll, expect, it } from "vitest";
import { POST as JOIN } from "../app/api/join/route.ts";
import { POST as LEAVE } from "../app/api/projects/[projectId]/leave/route.ts";
import { DELETE as REVOKE } from "../app/api/projects/[projectId]/links/[linkId]/route.ts";
import { POST as LINK } from "../app/api/projects/[projectId]/links/route.ts";
import {
  PATCH as CHANGE,
  DELETE as REMOVE,
} from "../app/api/projects/[projectId]/members/[userId]/route.ts";
import { DELETE as UNBLOCK } from "../app/api/projects/[projectId]/removed/[userId]/route.ts";
import { DELETE, PATCH as RENAME } from "../app/api/projects/[projectId]/route.ts";
import { POST as PROJECT } from "../app/api/projects/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";

let app: Awaited<ReturnType<typeof startApp>>;
let ana: Person;
let ben: Person;
let cat: Person;
beforeAll(async () => {
  app = await startApp();
  ana = await app.person(1, "ana");
  ben = await app.person(2, "ben");
  cat = await app.person(3, "cat");
});
afterAll(() => app.close());

it("names the person who asked, whichever route they used", async () => {
  const ok = async (answer: Promise<Response>) => {
    const response = await answer;
    expect(response.ok).toBe(true);
    return response.status === 204 ? {} : ((await response.json()) as Record<string, string>);
  };
  const { id: projectId = "" } = await ok(PROJECT(request("POST", ana.cookie, '{"name":"P"}')));
  const at = (more = {}) => ({ params: Promise.resolve({ projectId, ...more }) });
  const link = (by: Person) =>
    ok(LINK(request("POST", by.cookie, '{"role":"editor","expiresInDays":null}'), at()));
  const join = (person: Person, secret = "") =>
    ok(JOIN(request("POST", person.cookie, JSON.stringify({ secret }))));

  const first = await link(ana);
  await join(ben, first.secret);
  await ok(CHANGE(request("PATCH", ana.cookie, '{"role":"owner"}'), at({ userId: ben.id })));
  // From here ben does it, who didn't create the project.
  await ok(RENAME(request("PATCH", ben.cookie, '{"name":"Q"}'), at()));
  const second = await link(ben);
  await join(cat, second.secret);
  await ok(REMOVE(request("DELETE", ben.cookie, "{}"), at({ userId: cat.id })));
  await ok(UNBLOCK(request("DELETE", ben.cookie, "{}"), at({ userId: cat.id })));
  await ok(REVOKE(request("DELETE", ben.cookie, "{}"), at({ linkId: second.id })));
  await ok(LEAVE(request("POST", ana.cookie, "{}"), at()));
  await ok(DELETE(request("DELETE", ben.cookie, "{}"), at()));

  const entries = await listAudit(app.server.db, { projectId, limit: 99 });
  expect(entries.reverse().map((e) => [e.actor?.name, e.action, e.targetId])).toEqual([
    ["ana", "project.created", projectId],
    ["ana", "link.created", first.id],
    ["ben", "member.joined", ben.id],
    ["ana", "member.role-changed", ben.id],
    ["ben", "project.renamed", projectId],
    ["ben", "link.created", second.id],
    ["cat", "member.joined", cat.id],
    ["ben", "member.removed", cat.id],
    ["ben", "member.unblocked", cat.id],
    ["ben", "link.revoked", second.id],
    ["ana", "member.left", ana.id],
    ["ben", "project.deleted", projectId],
  ]);
});
