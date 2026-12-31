import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { createLink, joinByLink, revokeLink } from "./links.ts";
import { changeRole, leaveProject, listRemoved, removeMember, unblock } from "./members.ts";
import { migrateDatabase } from "./migrate.ts";
import { createProject, listMembers } from "./projects.ts";
import { endedGrants, projectMembers, projects, type Role, users } from "./schema.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
/** With only what the web role may do. */
let client: DatabaseClient;
let ana: string;
let ben: string;
let project: string;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(asRole(database.url, "lockstep_web"));
});
afterAll(async () => {
  await client.close();
  await database.drop();
});
beforeEach(async () => {
  await client.db.delete(projects);
  await client.db.delete(users);
  await client.db.delete(endedGrants);
  [ana, ben] = [await person("ana"), await person("ben")];
  project = (await createProject(client.db, { userId: ana, name: "P", maxOwned: 9 })) as string;
});

async function person(name: string): Promise<string> {
  const [row] = await client.db
    .insert(users)
    .values({ name, githubLogin: name, email: `${randomUUID()}@github.invalid` })
    .returning();
  return row?.id as string;
}
/** Adds someone as an owner would have, and returns their grant. */
async function add(userId: string, role: Role): Promise<string> {
  const [row] = await client.db
    .insert(projectMembers)
    .values({ projectId: project, userId, role })
    .returning();
  return row?.grantId as string;
}
async function link(role: "editor" | "viewer") {
  const made = await createLink(client.db, {
    projectId: project,
    userId: ana,
    role,
    expiresInDays: null,
    max: 9,
  });
  if (typeof made === "string") throw new Error(made);
  return made;
}
const join = (userId: string, secret: string) => joinByLink(client.db, { secret, userId });
async function membership(userId: string) {
  const [row] = await client.db
    .select()
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, project), eq(projectMembers.userId, userId)));
  return row;
}
const roleOf = async (userId: string) => (await membership(userId))?.role;
const remove = (userId: string, by = ana) =>
  removeMember(client.db, { projectId: project, by, userId });
const leave = (userId: string) => leaveProject(client.db, { projectId: project, userId });
const setRole = (userId: string, role: Role, by = ana) =>
  changeRole(client.db, { projectId: project, by, userId, role });
const ended = async () =>
  (await client.db.select().from(endedGrants)).map(({ grantId, reason }) => ({ grantId, reason }));

describe("removing someone", () => {
  it("ends their access, and no link lets them back in until that's lifted", async () => {
    const { secret } = await link("editor");
    await join(ben, secret);
    const grantId = (await membership(ben))?.grantId as string;
    expect(await remove(ben)).toEqual({ reason: "removed", grantIds: [grantId] });
    expect(await ended()).toEqual([{ grantId, reason: "removed" }]);
    expect(await roleOf(ben)).toBeUndefined();
    expect(await join(ben, secret)).toBeUndefined();
    expect(await listRemoved(client.db, project)).toEqual([
      { userId: ben, name: "ben", githubLogin: "ben" },
    ]);

    expect(await unblock(client.db, { projectId: project, by: ana, userId: ben })).toBe(true);
    expect(await unblock(client.db, { projectId: project, by: ana, userId: ben })).toBe(false);
    // Lifting it doesn't add them. Joining gives them a new grant: the old one stays ended.
    expect(await roleOf(ben)).toBeUndefined();
    await join(ben, secret);
    expect((await membership(ben))?.grantId).not.toBe(grantId);
  });

  it("needs an owner, and a member", async () => {
    const cat = await person("cat");
    await add(ben, "editor");
    expect(await remove(ana, ben)).toBe("forbidden");
    expect(await remove(ana, cat)).toBe("forbidden");
    expect(await remove(cat)).toBe("not-found");
    expect(await listRemoved(client.db, project)).toEqual([]);
    expect(await ended()).toEqual([]);
    expect(await listMembers(client.db, project)).toHaveLength(2);
  });

  it("leaves one owner when two remove each other at the same moment", async () => {
    for (let i = 0; i < 10; i++) {
      await add(ben, "owner");
      const results = await Promise.all([remove(ben, ana), remove(ana, ben)]);
      expect(results.filter((r) => r === "forbidden")).toHaveLength(1);
      const left = await listMembers(client.db, project);
      expect(left).toHaveLength(1);
      // Start again with ana as the owner.
      await client.db.delete(projectMembers);
      await add(ana, "owner");
    }
  });
});

describe("leaving", () => {
  it("ends that person's access, and a link still lets them back in", async () => {
    const { secret } = await link("viewer");
    const grantId = await add(ben, "editor");
    expect(await leave(ben)).toEqual({ reason: "removed", grantIds: [grantId] });
    expect(await ended()).toEqual([{ grantId, reason: "removed" }]);
    expect(await leave(ben)).toBe("not-found");
    await join(ben, secret);
    expect(await roleOf(ben)).toBe("viewer");
  });

  it("isn't possible for the last owner, even when two leave at the same moment", async () => {
    await add(ben, "editor");
    expect(await leave(ana)).toBe("last-owner");
    for (let i = 0; i < 10; i++) {
      await client.db.delete(projectMembers);
      await add(ana, "owner");
      await add(ben, "owner");
      const results = await Promise.all([leave(ana), leave(ben)]);
      expect(results.filter((r) => r === "last-owner")).toHaveLength(1);
      expect(await listMembers(client.db, project)).toHaveLength(1);
    }
  });
});

describe("changing a role", () => {
  it("replaces the grant, and unties the person from their link", async () => {
    const [viewer, editor] = [await link("viewer"), await link("editor")];
    await join(ben, viewer.secret);
    const old = (await membership(ben))?.grantId as string;
    expect(await setRole(ben, "editor")).toEqual({ reason: "changed", grantIds: [old] });
    expect(await ended()).toEqual([{ grantId: old, reason: "changed" }]);
    const now = await membership(ben);
    expect(now).toMatchObject({ role: "editor", linkId: null });
    expect(now?.grantId).not.toBe(old);

    await setRole(ben, "viewer");
    await join(ben, editor.secret);
    expect(await roleOf(ben)).toBe("viewer");
    await revokeLink(client.db, { projectId: project, by: ana, linkId: viewer.id });
    expect(await roleOf(ben)).toBe("viewer");
  });

  it("keeps the grant when the role is the same, but makes it the owner's choice", async () => {
    const { id, secret } = await link("viewer");
    await join(ben, secret);
    const before = await membership(ben);
    expect(await setRole(ben, "viewer")).toEqual({ reason: "changed", grantIds: [] });
    expect(await membership(ben)).toEqual({ ...before, linkId: null });
    expect(await ended()).toEqual([]);
    await revokeLink(client.db, { projectId: project, by: ana, linkId: id });
    expect(await roleOf(ben)).toBe("viewer");
  });

  it("needs an owner, a member, and another owner before the last one steps down", async () => {
    await add(ben, "editor");
    expect(await setRole(ana, "viewer", ben)).toBe("forbidden");
    expect(await setRole(ben, "owner", ben)).toBe("forbidden");
    expect(await setRole(await person("cat"), "editor")).toBe("not-found");
    expect(await setRole(ana, "editor")).toBe("last-owner");
    expect([await roleOf(ana), await roleOf(ben)]).toEqual(["owner", "editor"]);
    await setRole(ben, "owner");
    expect(await setRole(ana, "editor")).toMatchObject({ reason: "changed" });
    expect([await roleOf(ana), await roleOf(ben)]).toEqual(["editor", "owner"]);
  });
});

it("forgets ended access after a day, and keeps it when the project is deleted", async () => {
  await client.db.insert(endedGrants).values([
    { grantId: randomUUID(), reason: "removed", endedAt: sql`now() - interval '25 hours'` },
    { grantId: randomUUID(), reason: "removed", endedAt: sql`now() - interval '23 hours'` },
  ]);
  const grantId = await add(ben, "viewer");
  await remove(ben);
  await client.db.delete(projects);
  const left = await ended();
  expect(left).toHaveLength(2);
  expect(left).toContainEqual({ grantId, reason: "removed" });
});
