import { randomUUID } from "node:crypto";
import { createDatabase } from "@lockstep/db/client";
import { listLinks } from "@lockstep/db/links";
import { findProject } from "@lockstep/db/projects";
import {
  type LinkRole,
  projectBlocks,
  projectMembers,
  projects,
  type Role,
  rateLimits,
} from "@lockstep/db/schema";
import { connectClient } from "@lockstep/sync/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as PREVIEW } from "../app/api/join/preview/route.ts";
import { POST as JOIN } from "../app/api/join/route.ts";
import { PUT as DOCUMENT } from "../app/api/projects/[projectId]/documents/[docId]/route.ts";
import { DELETE as REVOKE } from "../app/api/projects/[projectId]/links/[linkId]/route.ts";
import { POST as CREATE } from "../app/api/projects/[projectId]/links/route.ts";
import { POST as PROJECT } from "../app/api/projects/route.ts";
import { POST as TOKEN } from "../app/api/rooms/[docId]/token/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";
import type { Server } from "./server.ts";

let app: Awaited<ReturnType<typeof startApp>>;
let server: Server;
let ana: Person;
let ben: Person;
let project: string;

beforeAll(async () => {
  app = await startApp();
  server = app.server;
  ana = await app.person(1, "ana");
  ben = await app.person(2, "ben");
});
afterAll(() => app.close());
beforeEach(async () => {
  await server.db.delete(projects);
  await server.db.delete(rateLimits);
  const response = await PROJECT(request("POST", ana.cookie, '{"name":"Notes"}'));
  project = ((await response.json()) as { id: string }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
});

type Cookie = { cookie: string };
interface Link {
  id: string;
  secret: string;
}
const create = (person: Cookie, body: unknown = { role: "editor", expiresInDays: null }) =>
  CREATE(request("POST", person.cookie, JSON.stringify(body)), {
    params: Promise.resolve({ projectId: project }),
  });
const revoke = (person: Cookie, linkId: string, projectId = project) =>
  REVOKE(request("DELETE", person.cookie, "{}"), {
    params: Promise.resolve({ projectId, linkId }),
  });
const preview = (person: Cookie, secret: unknown, headers = {}) =>
  PREVIEW(request("POST", person.cookie, JSON.stringify({ secret }), headers));
const join = (person: Cookie, secret: unknown, headers = {}) =>
  JOIN(request("POST", person.cookie, JSON.stringify({ secret }), headers));
const roleOf = async (person: Person) =>
  (await findProject(server.db, { projectId: project, userId: person.id }))?.role;
const setRole = (person: Person, role: Role) =>
  server.db.insert(projectMembers).values({ projectId: project, userId: person.id, role });
async function link(role: LinkRole = "editor"): Promise<Link> {
  const response = await create(ana, { role, expiresInDays: 7 });
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json()) as Link;
}
const WRONG = "A".repeat(22);

describe("share links", () => {
  it.each<LinkRole>(["editor", "viewer"])("let someone join as %s", async (role) => {
    const { secret } = await link(role);
    const offer = await preview(ben, secret);
    expect(offer.status).toBe(200);
    expect(await offer.json()).toEqual({ name: "Notes", role, effect: "join" });
    expect(await roleOf(ben)).toBeUndefined();
    const joined = await join(ben, secret);
    expect(await joined.json()).toEqual({ projectId: project });
    expect(await roleOf(ben)).toBe(role);
  });

  it.each<[Role | "nobody", number, number]>([
    ["owner", 201, 200],
    ["editor", 403, 403],
    ["viewer", 403, 403],
    ["nobody", 404, 404],
  ])("answer %s with %i for creating and %i for revoking", async (role, created, revoked) => {
    const { id } = await link();
    if (role !== "nobody") await setRole(ben, role);
    expect((await create(ben)).status).toBe(created);
    expect((await revoke(ben, id)).status).toBe(revoked);
    const left = (await listLinks(server.db, project)).map((l) => l.id);
    expect(left.includes(id)).toBe(role !== "owner");
  });

  it("answer the same for a wrong, revoked and blocked one, and for a revoked project", async () => {
    const [revoked, blocked] = [await link(), await link()];
    expect(await (await revoke(ana, revoked.id)).json()).toEqual({ removed: 0, closed: true });
    await server.db.insert(projectBlocks).values({ projectId: project, userId: ben.id });
    const answers = new Set<string>();
    for (const secret of [WRONG, revoked.secret, blocked.secret]) {
      for (const response of [await preview(ben, secret), await join(ben, secret)]) {
        answers.add(`${response.status} ${await response.text()}`);
      }
    }
    expect(answers).toEqual(new Set(['404 {"error":"not found"}']));
    expect(await roleOf(ben)).toBeUndefined();
  });

  it("can't be revoked through another project, or with a bad ID", async () => {
    const { id } = await link();
    const response = await PROJECT(request("POST", ben.cookie, '{"name":"Mine"}'));
    const mine = ((await response.json()) as { id: string }).id;
    expect((await revoke(ben, id, mine)).status).toBe(404);
    expect((await revoke(ana, randomUUID())).status).toBe(404);
    expect((await revoke(ana, "' OR 1=1")).status).toBe(404);
    expect(await listLinks(server.db, project)).toHaveLength(1);
  });

  it.each([
    ["owner as the role", { role: "owner", expiresInDays: null }],
    ["no expiry given", { role: "editor" }],
    ["no days", { role: "editor", expiresInDays: 0 }],
    ["part of a day", { role: "editor", expiresInDays: 1.5 }],
    ["too many days", { role: "editor", expiresInDays: 366 }],
    ["a secret of one's own", { role: "editor", expiresInDays: null, secret: WRONG }],
  ])("refuse %s", async (_, body) => {
    expect((await create(ana, body)).status).toBe(400);
    expect(await listLinks(server.db, project)).toEqual([]);
  });

  it("stop at 20 in a project", async () => {
    for (let i = 0; i < 20; i++) await link();
    expect((await create(ana)).status).toBe(409);
  });

  it.each([
    ["someone signed out", 401, { cookie: "" }, {}],
    ["another site", 403, undefined, { origin: "https://evil.example" }],
    ["a plain form", 415, undefined, { "content-type": "text/plain" }],
  ])("can't be used by %s (%i)", async (_, status, who, headers) => {
    const { secret } = await link();
    for (const use of [preview, join]) {
      const response = await use(who ?? ben, secret, headers);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain("Notes");
    }
    expect(await roleOf(ben)).toBeUndefined();
  });

  it("can be tried 10 times a minute, for that person only", async () => {
    const { secret } = await link();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await join(ben, WRONG)).status);
    expect(new Set(statuses.slice(0, 10))).toEqual(new Set([404]));
    expect(statuses[10]).toBe(429);
    expect((await join(ben, secret)).status).toBe(429);
    expect((await join(ana, secret)).status).toBe(200);
  });

  it("refuse a malformed secret, and keep secrets out of the log when the database fails", async () => {
    for (const bad of [undefined, 1, "", WRONG.slice(1), `${WRONG}\n`]) {
      expect((await join(ben, bad)).status).toBe(400);
    }
    const { secret } = await link();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Only the owner of a table may rename it.
    const owner = createDatabase(app.databaseUrl);
    await owner.db.execute("ALTER TABLE share_links RENAME TO gone");
    try {
      const response = await join(ben, secret);
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(secret);
    } finally {
      await owner.db.execute("ALTER TABLE gone RENAME TO share_links");
      await owner.close();
    }
    expect(log).toHaveBeenCalled();
    expect(log.mock.calls.join("\n")).not.toContain(secret);
  });
});

describe("in a document", () => {
  const token = (person: Person, docId: string) =>
    TOKEN(request("POST", person.cookie, "{}"), { params: Promise.resolve({ docId }) });
  async function open(person: Person, docId: string) {
    const response = await token(person, docId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { token: string };
    return connectClient({ port: app.sync.port, docId, token: body.token });
  }

  it("an editor link lets a viewer write in what they have open", async () => {
    const docId = randomUUID();
    await DOCUMENT(request("PUT", ana.cookie, '{"kind":"file"}'), {
      params: Promise.resolve({ projectId: project, docId }),
    });
    const [viewer, editor] = [await link("viewer"), await link("editor")];
    await join(ben, viewer.secret);
    const reading = await open(ben, docId);
    await reading.handshake;
    await join(ben, editor.secret);
    // The client fetches a new token when it's closed with this.
    expect(await reading.closed).toEqual({ code: 4401, reason: "access changed" });
  });

  it("a viewer link only reads, an editor link writes, and revoking stops both", async () => {
    const docId = randomUUID();
    await DOCUMENT(request("PUT", ana.cookie, '{"kind":"file"}'), {
      params: Promise.resolve({ projectId: project, docId }),
    });
    const [viewer, editor] = [await link("viewer"), await link("editor")];
    const text = (client: Awaited<ReturnType<typeof open>>) => client.doc.getText("content");
    const owner = await open(ana, docId);
    await owner.handshake;

    await join(ben, viewer.secret);
    const reading = await open(ben, docId);
    await reading.handshake;
    text(reading).insert(0, "not allowed ");
    expect((await reading.closed).code).toBe(4403);

    await join(ben, editor.secret);
    const writing = await open(ben, docId);
    await writing.handshake;
    text(writing).insert(0, "allowed");
    await writing.waitUntilSynced();
    await expect.poll(() => text(owner).toString()).toBe("allowed");

    expect(await (await revoke(ana, editor.id)).json()).toEqual({ removed: 1, closed: true });
    expect(await writing.closed).toEqual({ code: 4403, reason: "access removed" });
    expect((await token(ben, docId)).status).toBe(404);
    expect((await join(ben, editor.secret)).status).toBe(404);
    // Their access had moved to the editor link, but the viewer link still lets them back in.
    expect((await join(ben, viewer.secret)).status).toBe(200);
    expect(await roleOf(ben)).toBe("viewer");
    owner.close();
  });
});
