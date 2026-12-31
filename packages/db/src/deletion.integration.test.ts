import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "./audit.ts";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { addDocument } from "./documents.ts";
import { createLink, joinByLink } from "./links.ts";
import { changeRole, removeMember } from "./members.ts";
import { migrateDatabase } from "./migrate.ts";
import { createProject, deleteProject } from "./projects.ts";
import { endedGrants, projectMembers, projects, type Role, users } from "./schema.ts";
import { createPostgresStore, type PostgresStore } from "./store.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

/** Tables that outlive a project on purpose, and why. */
const KEPT: Record<string, string> = {
  audit_log: "it says who deleted the project (RFC 0003)",
  ended_grants: "the sync server reads there that the access ended (RFC 0003)",
};

let database: TestDatabase;
/** With only what the web role may do. */
let client: DatabaseClient;
/** Without limits, to look at everything. */
let admin: DatabaseClient;
let store: PostgresStore;
let ana: string;
let ben: string;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(asRole(database.url, "lockstep_web"));
  admin = createDatabase(database.url);
  store = createPostgresStore({ connectionString: asRole(database.url, "lockstep_sync") });
});
afterAll(async () => {
  await Promise.all([client.close(), admin.close(), store.close()]);
  await database.drop();
});
beforeEach(async () => {
  await client.db.delete(projects);
  await client.db.delete(users);
  await client.db.delete(endedGrants);
  [ana, ben] = [await person("ana"), await person("ben")];
});

async function person(name: string): Promise<string> {
  const [row] = await client.db
    .insert(users)
    .values({ name, githubLogin: name, email: `${randomUUID()}@github.invalid` })
    .returning();
  return row?.id as string;
}

const remove = (projectId: string, by = ana) => deleteProject(client.db, { projectId, by });
const add = (projectId: string, id: string = randomUUID()) =>
  addDocument(client.db, { id, projectId, kind: "file", max: 999 });
const names = async (query: ReturnType<typeof sql>) =>
  (await admin.db.execute<{ name: string }>(query)).rows.map((row) => row.name).sort();

/** The tables whose rows go when a project does, however many foreign keys away. */
const dependents = () =>
  names(sql`
    WITH RECURSIVE t AS (
      SELECT 'projects'::regclass::oid AS oid
      UNION
      SELECT c.conrelid FROM pg_constraint c JOIN t ON c.confrelid = t.oid
      WHERE c.contype = 'f' AND c.confdeltype = 'c'
    ) SELECT oid::regclass::text AS name FROM t`);

/** Every row of every table, except those kept. */
async function everything(): Promise<Record<string, string[]>> {
  const tables = await names(
    sql`SELECT relname AS name FROM pg_stat_user_tables WHERE schemaname = 'public'`,
  );
  const rows: Record<string, string[]> = {};
  for (const table of tables) {
    if (table in KEPT) continue;
    rows[table] = await names(sql`SELECT t::text AS name FROM ${sql.identifier(table)} t`);
  }
  return rows;
}

/** A project with something in every table that can hold any of it. */
async function fill(): Promise<{ projectId: string; docIds: string[] }> {
  const projectId = (await createProject(client.db, {
    userId: ana,
    name: "P",
    maxOwned: 9,
  })) as string;
  const link = await createLink(client.db, {
    projectId,
    userId: ana,
    role: "editor",
    expiresInDays: null,
    max: 9,
  });
  if (typeof link === "string") throw new Error(link);
  await joinByLink(client.db, { secret: link.secret, userId: ben });
  const cat = await person("cat");
  await joinByLink(client.db, { secret: link.secret, userId: cat });
  await removeMember(client.db, { projectId, by: ana, userId: cat });
  const docIds = [randomUUID(), randomUUID()];
  for (const docId of docIds) {
    expect(await add(projectId, docId)).toBe("added");
    const saved = await store.load(docId);
    if (saved === undefined) throw new Error("the document is missing");
    await store.append(docId, saved.epoch, Buffer.from("one"));
    await store.append(docId, saved.epoch, Buffer.from("two"));
    await store.saveSnapshot(docId, saved.epoch, 1, Buffer.from("snapshot"));
  }
  return { projectId, docIds };
}

describe("deleting a project", () => {
  it("leaves no rows of it in any table, and touches no other project", async () => {
    const other = await fill();
    const before = await everything();
    const { projectId, docIds } = await fill();
    const full = await everything();
    const tables = await dependents();
    // So a new table fails here until `fill` puts something in it.
    for (const table of tables) {
      expect([table, full[table]?.length]).not.toEqual([table, before[table]?.length]);
    }

    const ended = await remove(projectId);
    expect(ended).toMatchObject({ reason: "deleted", grantIds: { length: 2 } });

    // The person `fill` added isn't part of the project.
    const { users: people, ...after } = await everything();
    const { users: peopleBefore, ...expected } = before;
    expect(after).toEqual(expected);
    expect(people).toEqual(full.users);
    expect(peopleBefore).not.toEqual(people);
    for (const docId of docIds) expect(await store.load(docId)).toBeUndefined();
    expect(await store.load(other.docIds[0] as string)).toMatchObject({ lastSeq: 2 });
  });

  it("covers every table that names a project or a document", async () => {
    const naming = await names(sql`
      SELECT DISTINCT table_name::text AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('project_id', 'doc_id', 'document_id')`);
    const covered = await dependents();
    expect(covered).toEqual(expect.arrayContaining(["doc_snapshots", "doc_updates", "documents"]));
    expect(naming.filter((table) => !covered.includes(table) && !(table in KEPT))).toEqual([]);
  });

  it("records that everyone's access ended", async () => {
    const { projectId } = await fill();
    const members = await client.db
      .select({ grantId: projectMembers.grantId })
      .from(projectMembers)
      .where(eq(projectMembers.projectId, projectId));
    await remove(projectId);
    const { grants } = await store.endedGrants();
    expect(
      grants
        .filter(({ reason }) => reason === "deleted")
        .map((g) => g.grantId)
        .sort(),
    ).toEqual(members.map((m) => m.grantId).sort());
  });

  it("keeps the audit log, which ends with who deleted it", async () => {
    const { projectId } = await fill();
    const read = () => listAudit(client.db, { projectId, limit: 99 });
    const before = await read();
    expect(before.length).toBeGreaterThan(4);
    await remove(projectId);
    const [last, ...rest] = await read();
    expect(last).toMatchObject({ action: "project.deleted", actorId: ana, targetId: projectId });
    expect(rest).toEqual(before);
  });

  // The route checked the role already, but this may have waited for a change to it.
  it.each<Role | "nobody">(["editor", "viewer", "nobody"])("refuses %s", async (role) => {
    const { projectId } = await fill();
    const by = role === "nobody" ? await person("dan") : ben;
    if (role !== "nobody") await changeRole(client.db, { projectId, by: ana, userId: ben, role });
    const before = await everything();
    expect(await remove(projectId, by)).toBe("forbidden");
    expect(await everything()).toEqual(before);
  });

  it("happens once, when two owners ask at the same moment", async () => {
    const { projectId } = await fill();
    await changeRole(client.db, { projectId, by: ana, userId: ben, role: "owner" });
    const answers = await Promise.all([remove(projectId), remove(projectId, ben)]);
    expect(answers.filter((answer) => answer === "not-found")).toHaveLength(1);
    expect(answers.filter((answer) => typeof answer === "object")).toHaveLength(1);
    expect(await remove(randomUUID())).toBe("not-found");
  });

  it("wins over everything going on in it", async () => {
    for (let round = 0; round < 10; round++) {
      const before = await everything();
      const { projectId, docIds } = await fill();
      const people = (await everything()).users;
      const [docId] = docIds as [string];
      const epoch = (await store.load(docId))?.epoch as number;
      let deleted = false;
      let written = 0;
      /** Repeats until the project has been gone for a whole try. */
      const during = async (work: () => Promise<unknown>) => {
        for (let last = false; !last; ) {
          last = deleted;
          // What fails is up to each of these. What's left behind is what counts.
          await work().catch(() => undefined);
        }
      };
      const working = [
        during(async () => {
          const { kind } = await store.append(docId, epoch, Buffer.from("more"));
          if (kind === "stored") written += 1;
        }),
        during(() => store.saveSnapshot(docId, epoch, written + 2, Buffer.from("all"))),
        during(() => store.load(docIds[1] as string)),
        during(() => add(projectId)),
        during(() =>
          createLink(client.db, {
            projectId,
            userId: ana,
            role: "viewer",
            expiresInDays: null,
            max: 999,
          }),
        ),
      ];
      try {
        await expect.poll(() => written).toBeGreaterThan(3);
        expect(await remove(projectId)).toMatchObject({ reason: "deleted" });
      } finally {
        // Also when it fails, or these would never stop.
        deleted = true;
        await Promise.all(working);
      }
      expect(await everything()).toEqual({ ...before, users: people });
    }
  });
});
