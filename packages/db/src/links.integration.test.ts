import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { createLink, findInvitation, joinByLink, listLinks, revokeLink } from "./links.ts";
import { migrateDatabase } from "./migrate.ts";
import { createProject, listMembers } from "./projects.ts";
import {
  endedGrants,
  type LinkRole,
  projectBlocks,
  projectMembers,
  projects,
  type Role,
  shareLinks,
  users,
} from "./schema.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
/** With only what the web role may do. */
let client: DatabaseClient;
/** Without its limits, to change what `web` can't. */
let admin: DatabaseClient;
let ana: string;
let ben: string;
let project: string;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(asRole(database.url, "lockstep_web"));
  admin = createDatabase(database.url);
});
afterAll(async () => {
  await Promise.all([client.close(), admin.close()]);
  await database.drop();
});
beforeEach(async () => {
  await client.db.delete(projects);
  await client.db.delete(users);
  [ana, ben] = [await person("ana"), await person("ben")];
  project = await create(ana);
});

async function person(name: string): Promise<string> {
  const [row] = await client.db
    .insert(users)
    .values({ name, githubLogin: name, email: `${randomUUID()}@github.invalid` })
    .returning();
  return row?.id as string;
}
const create = async (userId: string) =>
  (await createProject(client.db, { userId, name: "P", maxOwned: 9 })) as string;
async function link(role: LinkRole, expiresInDays: number | null = null, max = 99) {
  const made = await createLink(client.db, {
    projectId: project,
    userId: ana,
    role,
    expiresInDays,
    max,
  });
  if (typeof made === "string") throw new Error(made);
  return made;
}
const join = async (userId: string, { secret }: { secret: string }) =>
  (await joinByLink(client.db, { secret, userId }))?.projectId;
const invitation = (userId: string, { secret }: { secret: string }) =>
  findInvitation(client.db, { secret, userId });
const revoke = async (linkId: string, projectId = project) =>
  (await revokeLink(client.db, { projectId, by: ana, linkId }))?.grantIds.length;
async function membership(userId: string) {
  const [row] = await client.db
    .select()
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, project), eq(projectMembers.userId, userId)));
  return row;
}
const roleOf = async (userId: string) => (await membership(userId))?.role;
/** What an owner's own choice looks like: no link. */
const setRole = (userId: string, role: Role) =>
  client.db.insert(projectMembers).values({ projectId: project, userId, role });
const expire = (id: string) =>
  admin.db
    .update(shareLinks)
    .set({ expiresAt: sql`now() - interval '1 second'` })
    .where(eq(shareLinks.id, id));

/** What the sync server would read about one grant. */
const ended = async (grantId: string | undefined) =>
  (
    await client.db
      .select({ reason: endedGrants.reason })
      .from(endedGrants)
      .where(eq(endedGrants.grantId, grantId as string))
  ).map((row) => row.reason);

describe("a link", () => {
  it("has 128 random bits, and only its hash is stored", async () => {
    const [a, b] = [await link("editor"), await link("editor")];
    expect(Buffer.from(a.secret, "base64url")).toHaveLength(16);
    expect(a.secret).toMatch(/^[\w-]{22}$/);
    expect(a.secret).not.toBe(b.secret);
    const { rows } = await admin.db.execute(sql`SELECT * FROM share_links`);
    expect(JSON.stringify(rows)).not.toContain(a.secret);
    expect(rows.map((row) => row.token_hash)).toContain(
      createHash("sha256").update(a.secret).digest("base64url"),
    );
  });

  it("can't be stored unhashed, give ownership, or be changed", async () => {
    const values = { projectId: project, role: "viewer" as const };
    await expect(
      client.db.insert(shareLinks).values({ ...values, tokenHash: "x".repeat(22) }),
    ).rejects.toMatchObject({ cause: { constraint: "share_links_hashed" } });
    await expect(
      client.db
        .insert(shareLinks)
        .values({ ...values, role: "owner" as LinkRole, tokenHash: "x".repeat(43) }),
    ).rejects.toMatchObject({ cause: { constraint: "share_links_role" } });
    const { id } = await link("viewer");
    await expect(client.db.update(shareLinks).set({ role: "editor" })).rejects.toMatchObject({
      cause: { code: "42501" },
    });
    await expect(
      client.db
        .insert(projectMembers)
        .values({ projectId: project, userId: ben, role: "owner", linkId: id }),
    ).rejects.toMatchObject({ cause: { constraint: "project_members_link_role" } });
  });

  it("stops at the limit, even for requests at the same moment", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => link("viewer", null, 3)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(await listLinks(client.db, project)).toHaveLength(3);
  });

  it("is listed with who joined by it, and when it expires", async () => {
    const [a, b] = [await link("viewer", 7), await link("editor")];
    await join(ben, a);
    const list = await listLinks(client.db, project);
    expect(list).toMatchObject([
      { id: a.id, role: "viewer", expired: false, members: 1 },
      { id: b.id, role: "editor", expired: false, members: 0, expiresAt: null },
    ]);
    const [first] = list;
    const days = ((first?.expiresAt?.getTime() ?? 0) - (first?.createdAt.getTime() ?? 0)) / 864e5;
    expect(days).toBeCloseTo(7, 5);
    await expire(a.id);
    expect((await listLinks(client.db, project))[0]).toMatchObject({ expired: true, members: 1 });
    expect(await listLinks(client.db, await create(ben))).toEqual([]);
  });
});

describe("joining by a link", () => {
  it.each<LinkRole>(["editor", "viewer"])("makes someone a %s, once", async (role) => {
    const made = await link(role);
    expect(await invitation(ben, made)).toEqual({ name: "P", role, effect: "join" });
    // Looking changes nothing.
    expect(await roleOf(ben)).toBeUndefined();
    expect(await join(ben, made)).toBe(project);
    const joined = await membership(ben);
    expect(joined).toMatchObject({ role, linkId: made.id });
    expect(await invitation(ben, made)).toMatchObject({ effect: "none" });
    expect(await join(ben, made)).toBe(project);
    expect(await membership(ben)).toEqual(joined);
  });

  it("works once for the same person at the same moment", async () => {
    const made = await link("editor");
    const results = await Promise.all(Array.from({ length: 5 }, () => join(ben, made)));
    expect(new Set(results)).toEqual(new Set([project]));
    expect(await listMembers(client.db, project)).toHaveLength(2);
  });

  it("fails the same way for a wrong, expired, revoked or blocked one", async () => {
    const [expired, revoked, blocked] = [
      await link("editor", 1),
      await link("editor"),
      await link("editor"),
    ];
    await expire(expired.id);
    await revoke(revoked.id);
    const cat = await person("cat");
    await client.db.insert(projectBlocks).values({ projectId: project, userId: cat });
    const wrong = { secret: "A".repeat(22) };
    for (const [who, what] of [
      [ben, wrong],
      [ben, expired],
      [ben, revoked],
      [cat, blocked],
    ] as const) {
      expect(await invitation(who, what)).toBeUndefined();
      expect(await join(who, what)).toBeUndefined();
      expect(await roleOf(who)).toBeUndefined();
    }
    // The block is for one person in one project.
    expect(await join(ben, blocked)).toBe(project);
  });

  it("can raise a role that came from a link, with a new grant, but not lower it", async () => {
    const [viewer, editor] = [await link("viewer"), await link("editor")];
    await join(ben, viewer);
    const before = await membership(ben);
    expect(await invitation(ben, editor)).toMatchObject({ effect: "raise" });
    expect(await joinByLink(client.db, { secret: editor.secret, userId: ben })).toEqual({
      projectId: project,
      ended: { reason: "changed", grantIds: [before?.grantId] },
    });
    expect(await ended(before?.grantId)).toEqual(["changed"]);
    const after = await membership(ben);
    expect(after).toMatchObject({ role: "editor", linkId: editor.id });
    expect(after?.grantId).not.toBe(before?.grantId);
    expect(await invitation(ben, viewer)).toMatchObject({ effect: "none" });
    await join(ben, viewer);
    expect(await membership(ben)).toEqual(after);
  });

  it("never changes a role an owner chose, or an owner", async () => {
    await setRole(ben, "viewer");
    const editor = await link("editor");
    expect(await invitation(ben, editor)).toMatchObject({ effect: "none" });
    for (const who of [ben, ana]) expect(await join(who, editor)).toBe(project);
    expect([await roleOf(ana), await roleOf(ben)]).toEqual(["owner", "viewer"]);
    expect(await revoke(editor.id)).toBe(0);
    expect([await roleOf(ana), await roleOf(ben)]).toEqual(["owner", "viewer"]);
  });
});

describe("revoking a link", () => {
  it("removes the people who joined by it, and nobody else", async () => {
    const [cat, dan] = [await person("cat"), await person("dan")];
    const [a, b] = [await link("editor"), await link("viewer")];
    await join(ben, a);
    await join(cat, b);
    await setRole(dan, "editor");
    const [bens, cats] = [await membership(ben), await membership(cat)];
    expect(await revokeLink(client.db, { projectId: project, by: ana, linkId: a.id })).toEqual({
      reason: "removed",
      grantIds: [bens?.grantId],
    });
    expect(await ended(bens?.grantId)).toEqual(["removed"]);
    expect(await ended(cats?.grantId)).toEqual([]);
    expect((await listMembers(client.db, project)).map((m) => m.githubLogin)).toEqual([
      "ana",
      "cat",
      "dan",
    ]);
    expect((await listLinks(client.db, project)).map(({ id }) => id)).toEqual([b.id]);
    expect(await revoke(a.id)).toBeUndefined();
  });

  it("only works from the link's own project", async () => {
    const made = await link("editor");
    await join(ben, made);
    expect(await revoke(made.id, await create(ben))).toBeUndefined();
    expect(await roleOf(ben)).toBe("editor");
  });

  it("leaves nobody behind who was joining at the same moment", async () => {
    for (let i = 0; i < 20; i++) {
      const made = await link("editor");
      await Promise.all([join(ben, made), revoke(made.id)]);
      // Either may win, but access never outlives the link.
      expect(await roleOf(ben)).toBeUndefined();
    }
  });
});
