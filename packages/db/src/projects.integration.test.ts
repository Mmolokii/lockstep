import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { migrateDatabase } from "./migrate.ts";
import {
  createProject,
  findProject,
  listMembers,
  listProjects,
  renameProject,
} from "./projects.ts";
import { projectMembers, projects, type Role, users } from "./schema.ts";
import { createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
let client: DatabaseClient;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(database.url);
});
afterAll(async () => {
  await client.close();
  await database.drop();
});
beforeEach(async () => {
  await client.db.delete(projects);
  await client.db.delete(users);
});

async function person(name: string): Promise<string> {
  const [row] = await client.db
    .insert(users)
    .values({ name, githubLogin: name.toLowerCase(), email: `${randomUUID()}@github.invalid` })
    .returning({ id: users.id });
  return row?.id as string;
}

const create = async (userId: string, name: string, maxOwned = 20) =>
  (await createProject(client.db, { userId, name, maxOwned })) as string;
const join = (projectId: string, userId: string, role: Role) =>
  client.db.insert(projectMembers).values({ projectId, userId, role });

describe("projects", () => {
  it("belong to whoever creates them, and only show to their members", async () => {
    const [ana, ben] = [await person("Ana"), await person("Ben")];
    const first = await create(ana, "First");
    const second = await create(ana, "Second");
    const other = await create(ben, "Ben's");
    expect(await listProjects(client.db, ana)).toEqual([
      { id: second, name: "Second", role: "owner" },
      { id: first, name: "First", role: "owner" },
    ]);
    expect(await findProject(client.db, { projectId: first, userId: ben })).toBeUndefined();
    expect(await findProject(client.db, { projectId: randomUUID(), userId: ben })).toBeUndefined();

    await join(first, ben, "viewer");
    const seen = { id: first, name: "First", role: "viewer" };
    expect(await findProject(client.db, { projectId: first, userId: ben })).toEqual(seen);
    expect((await listProjects(client.db, ben)).map((p) => p.id)).toEqual([other, first]);
    expect(await listMembers(client.db, first)).toEqual([
      { userId: ana, name: "Ana", githubLogin: "ana", role: "owner", linkId: null },
      { userId: ben, name: "Ben", githubLogin: "ben", role: "viewer", linkId: null },
    ]);
  });

  it("renames one project and no other", async () => {
    const ana = await person("Ana");
    const [a, b] = [await create(ana, "A"), await create(ana, "B")];
    await renameProject(client.db, { projectId: a, by: ana, name: "New" });
    expect((await listProjects(client.db, ana)).map((p) => [p.id, p.name])).toEqual([
      [b, "B"],
      [a, "New"],
    ]);
  });

  it("stops at the limit, even for requests at the same moment", async () => {
    const [ana, ben] = [await person("Ana"), await person("Ben")];
    // Being a member of someone else's doesn't count.
    await join(await create(ben, "Ben's"), ana, "editor");
    const ids = await Promise.all(Array.from({ length: 5 }, (_, i) => create(ana, `P${i}`, 3)));
    expect(ids.filter((id) => id !== undefined)).toHaveLength(3);
    expect(await listProjects(client.db, ana)).toHaveLength(4);
    expect(await client.db.select().from(projects)).toHaveLength(4);
  });

  it("gives one person one role in a project, from the list", async () => {
    const ana = await person("Ana");
    const project = await create(ana, "A");
    await expect(join(project, ana, "viewer")).rejects.toMatchObject({ cause: { code: "23505" } });
    const ben = await person("Ben");
    await expect(join(project, ben, "admin" as Role)).rejects.toMatchObject({
      cause: { code: "23514" },
    });
  });
});
