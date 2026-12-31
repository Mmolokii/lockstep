import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "./audit.ts";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { createLink, joinByLink, revokeLink } from "./links.ts";
import { changeRole, leaveProject, removeMember, unblock } from "./members.ts";
import { migrateDatabase } from "./migrate.ts";
import { createProject, deleteProject, renameProject } from "./projects.ts";
import { type LinkRole, projectMembers, projects, type Role, users } from "./schema.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
/** With only what the web role may do. */
let client: DatabaseClient;
/** Without limits, to look at everything. */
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
  await admin.db.execute(sql`DELETE FROM audit_log`);
  [ana, ben] = [await person("ana"), await person("ben")];
  project = await create("Secret plans");
});

async function person(name: string): Promise<string> {
  const [row] = await client.db
    .insert(users)
    .values({ name, githubLogin: `${name}-hub`, email: `${randomUUID()}@github.invalid` })
    .returning();
  return row?.id as string;
}
const create = async (name: string) =>
  (await createProject(client.db, { userId: ana, name, maxOwned: 9 })) as string;
async function link(role: LinkRole) {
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
const join = (userId: string, { secret }: { secret: string }) =>
  joinByLink(client.db, { secret, userId });
const add = (userId: string, role: Role) =>
  client.db.insert(projectMembers).values({ projectId: project, userId, role });
const target = (userId: string, by = ana) => ({ projectId: project, by, userId });
const setRole = (userId: string, role: Role, by = ana) =>
  changeRole(client.db, { ...target(userId, by), role });
const revoke = (linkId: string) => revokeLink(client.db, { projectId: project, by: ana, linkId });
const rename = (name: string) => renameProject(client.db, { projectId: project, by: ana, name });
const read = (projectId = project) => listAudit(client.db, { projectId, limit: 99 });
/** What `run` adds to the log, oldest first. */
async function added(run: () => Promise<unknown>) {
  const [last] = await read();
  await run();
  return (await read())
    .filter((entry) => entry.id > (last?.id ?? 0))
    .reverse()
    .map(({ actorId, action, targetId, details }) => [actorId, action, targetId, details]);
}

describe("the audit log", () => {
  it("records creating, renaming and deleting a project", async () => {
    expect((await read()).map((e) => [e.actorId, e.action, e.targetId, e.details])).toEqual([
      [ana, "project.created", project, {}],
    ]);
    expect(await added(() => rename("New"))).toEqual([[ana, "project.renamed", project, {}]]);
    expect(await added(() => deleteProject(client.db, { projectId: project, by: ana }))).toEqual([
      [ana, "project.deleted", project, {}],
    ]);
  });

  it("records links, and who joined by which", async () => {
    let made = { id: "", secret: "" };
    const creating = await added(async () => {
      made = await link("viewer");
    });
    expect(creating).toEqual([[ana, "link.created", made.id, { role: "viewer" }]]);
    expect(await added(() => join(ben, made))).toEqual([
      [ben, "member.joined", ben, { role: "viewer", linkId: made.id }],
    ]);
    const better = await link("editor");
    expect(await added(() => join(ben, better))).toEqual([
      [ben, "member.role-changed", ben, { from: "viewer", role: "editor", linkId: better.id }],
    ]);
  });

  it("names everyone a revoked link removes, and nobody else", async () => {
    const [cat, dan] = [await person("cat"), await person("dan")];
    const made = await link("editor");
    for (const id of [ben, cat, dan]) await join(id, made);
    // An owner's choice now, so the link no longer matters to them.
    await setRole(dan, "viewer");
    const [first, ...rest] = await added(() => revoke(made.id));
    expect(first).toEqual([ana, "link.revoked", made.id, { role: "editor" }]);
    const details = { role: "editor", linkId: made.id };
    expect(rest).toHaveLength(2);
    expect(rest).toEqual(
      expect.arrayContaining([
        [ana, "member.removed", ben, details],
        [ana, "member.removed", cat, details],
      ]),
    );
  });

  it("records new roles, removing, allowing back and leaving", async () => {
    await add(ben, "viewer");
    expect(await added(() => setRole(ben, "owner"))).toEqual([
      [ana, "member.role-changed", ben, { from: "viewer", role: "owner" }],
    ]);
    expect(await added(() => setRole(ana, "editor", ben))).toEqual([
      [ben, "member.role-changed", ana, { from: "owner", role: "editor" }],
    ]);
    expect(await added(() => removeMember(client.db, target(ana, ben)))).toEqual([
      [ben, "member.removed", ana, { role: "editor" }],
    ]);
    expect(await added(() => unblock(client.db, target(ana, ben)))).toEqual([
      [ben, "member.unblocked", ana, {}],
    ]);
    await add(ana, "viewer");
    expect(await added(() => leaveProject(client.db, { projectId: project, userId: ana }))).toEqual(
      [[ana, "member.left", ana, { role: "viewer" }]],
    );
  });

  it("records an owner keeping someone's role once, when it unties them from their link", async () => {
    await join(ben, await link("viewer"));
    const kept = () => added(() => setRole(ben, "viewer"));
    expect(await kept()).toEqual([
      [ana, "member.role-changed", ben, { from: "viewer", role: "viewer" }],
    ]);
    expect(await kept()).toEqual([]);
  });

  it("records nothing when nothing changed, or it was refused", async () => {
    const cat = await person("cat");
    const made = await link("viewer");
    await join(ben, made);
    const nothing = await added(async () => {
      await rename("Secret plans");
      await renameProject(client.db, { projectId: randomUUID(), by: ana, name: "X" });
      expect(await setRole(cat, "editor")).toBe("not-found");
      expect(await setRole(ana, "viewer")).toBe("last-owner");
      expect(await setRole(ana, "viewer", ben)).toBe("forbidden");
      expect(await removeMember(client.db, target(ana, ben))).toBe("forbidden");
      expect(await leaveProject(client.db, { projectId: project, userId: ana })).toBe("last-owner");
      expect(await unblock(client.db, target(ben))).toBe(false);
      expect(await revoke(randomUUID())).toBeUndefined();
      expect(await deleteProject(client.db, { projectId: project, by: ben })).toBe("forbidden");
      expect(await join(cat, { secret: "x".repeat(22) })).toBeUndefined();
      // They have it already.
      await join(ben, made);
    });
    expect(nothing).toEqual([]);
  });

  // An unrecorded change can't be explained later, so it must not happen.
  it("stops every change it can't record", async () => {
    const [cat, dan] = [await person("cat"), await person("dan")];
    const [viewer, editor] = [await link("viewer"), await link("editor")];
    await join(ben, viewer);
    await add(cat, "editor");
    await add(dan, "viewer");
    await removeMember(client.db, target(dan));
    const state = async () =>
      (
        await admin.db.execute(sql`
          SELECT t::text AS row FROM projects t UNION ALL
          SELECT t::text FROM project_members t UNION ALL
          SELECT t::text FROM project_blocks t UNION ALL
          SELECT t::text FROM share_links t UNION ALL
          SELECT t::text FROM ended_grants t UNION ALL
          SELECT t::text FROM audit_log t ORDER BY 1`)
      ).rows;
    const before = await state();
    const changes: Record<string, () => Promise<unknown>> = {
      "create a project": () => create("Another"),
      rename: () => rename("New"),
      "delete the project": () => deleteProject(client.db, { projectId: project, by: ana }),
      "create a link": () => link("viewer"),
      "revoke a link": () => revoke(viewer.id),
      join: async () => join(await person("eve"), viewer),
      "get more from a link": () => join(ben, editor),
      "change a role": () => setRole(cat, "viewer"),
      "keep a role": () => setRole(ben, "viewer"),
      remove: () => removeMember(client.db, target(cat)),
      leave: () => leaveProject(client.db, { projectId: project, userId: cat }),
      "allow back": () => unblock(client.db, target(dan)),
    };
    await admin.db.execute(sql`REVOKE INSERT ON audit_log FROM lockstep_web`);
    try {
      for (const [name, change] of Object.entries(changes)) {
        await expect(change(), name).rejects.toMatchObject({ cause: { code: "42501" } });
        expect(await state(), name).toEqual(before);
      }
    } finally {
      await admin.db.execute(sql`GRANT INSERT ON audit_log TO lockstep_web`);
    }
    // Each of them does work, one at a time, once it can be recorded.
    await rename("New");
    expect(await state()).not.toEqual(before);
  });

  it("holds no names or link secrets", async () => {
    const made = await link("editor");
    await join(ben, made);
    await rename("Hidden name");
    await removeMember(client.db, target(ben));
    const { rows } = await admin.db.execute<{ row: string }>(
      sql`SELECT t::text AS row FROM audit_log t`,
    );
    expect(rows).toHaveLength(5);
    const all = rows.map(({ row }) => row).join("\n");
    for (const kept of ["Secret plans", "Hidden name", "ana", "ben", "hub", made.secret]) {
      expect(all).not.toContain(kept);
    }
  });

  it("keeps the order things happened in, also at the same moment", async () => {
    await add(ben, "owner");
    const roles: Role[] = ["viewer", "editor"];
    await Promise.all(Array.from({ length: 40 }, (_, i) => setRole(ben, roles[i % 2] as Role)));
    const entries = (await read()).reverse();
    const changes = entries.filter((entry) => entry.action === "member.role-changed");
    expect(changes.length).toBeGreaterThan(1);
    // Each starts from the role the one before it gave.
    let role: Role | undefined = "owner";
    for (const { details } of changes) {
      expect(details.from).toBe(role);
      role = details.role;
    }
    const times = entries.map((entry) => entry.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("says when something happened, not when it was asked for", async () => {
    await add(ben, "viewer");
    let waiting: Promise<unknown> | undefined;
    const released = await admin.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${project} FOR UPDATE`);
      waiting = setRole(ben, "editor");
      const blocked = sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      await expect.poll(async () => (await admin.db.execute(blocked)).rowCount).toBe(1);
      const { rows } = await tx.execute<{ now: string }>(
        sql`SELECT clock_timestamp()::text AS now`,
      );
      return new Date(rows[0]?.now as string);
    });
    await waiting;
    const [entry] = await read();
    expect(entry?.action).toBe("member.role-changed");
    expect(entry?.createdAt.getTime()).toBeGreaterThanOrEqual(released.getTime());
  });

  it("is read newest first, a part at a time, for one project", async () => {
    await create("Other");
    for (const name of ["a", "b", "c"]) await rename(name);
    const all = await read();
    expect(all.map((entry) => entry.action)).toEqual([
      ...Array(3).fill("project.renamed"),
      "project.created",
    ]);
    const first = await listAudit(client.db, { projectId: project, limit: 3 });
    const rest = await listAudit(client.db, {
      projectId: project,
      before: first.at(-1)?.id,
      limit: 3,
    });
    expect([...first, ...rest]).toEqual(all);
    expect(rest).toHaveLength(1);
  });

  it("shows people as they're called now, and outlives their account", async () => {
    await add(ben, "viewer");
    await removeMember(client.db, target(ben));
    const [entry] = await read();
    expect(entry).toMatchObject({
      actor: { name: "ana", githubLogin: "ana-hub" },
      person: { name: "ben", githubLogin: "ben-hub" },
    });
    expect((await read()).at(-1)?.person).toBeNull();
    await client.db.execute(sql`DELETE FROM users WHERE id = ${ben}`);
    expect((await read())[0]).toEqual({ ...entry, person: null });
  });
});
