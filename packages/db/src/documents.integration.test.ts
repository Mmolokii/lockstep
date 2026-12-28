import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { addDocument, findDocumentAccess, listFiles } from "./documents.ts";
import { migrateDatabase } from "./migrate.ts";
import { createProject } from "./projects.ts";
import { documents, projectMembers, projects, type Role, users } from "./schema.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
let client: DatabaseClient;
let ana: string;
let ben: string;
let project: string;
let other: string;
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
  await client.db.delete(documents);
  await client.db.delete(projects);
  await client.db.delete(users);
  const person = async (name: string) => {
    const [row] = await client.db
      .insert(users)
      .values({ name, githubLogin: name, email: `${randomUUID()}@github.invalid` })
      .returning();
    return row?.id as string;
  };
  [ana, ben] = [await person("ana"), await person("ben")];
  const create = async (userId: string) =>
    (await createProject(client.db, { userId, name: "P", maxOwned: 9 })) as string;
  [project, other] = [await create(ana), await create(ben)];
});

const add = (
  projectId: string,
  id: string = randomUUID(),
  kind: "tree" | "file" = "file",
  max = 9,
) => addDocument(client.db, { id, projectId, kind, max });
const access = (userId: string, docId: string) => findDocumentAccess(client.db, { docId, userId });

describe("documents", () => {
  it.each<Role>(["owner", "editor", "viewer"])(
    "gives the %s of its project their own grant",
    async (role) => {
      const id = randomUUID();
      await add(other, id);
      expect(await access(ana, id)).toBeUndefined();
      const [member] = await client.db
        .insert(projectMembers)
        .values({ projectId: other, userId: ana, role })
        .returning();
      expect(await access(ana, id)).toEqual({
        id: other,
        name: "P",
        role,
        grantId: member?.grantId,
      });
    },
  );

  it("belong to nobody without a project, and to nobody who left", async () => {
    const [loose, id] = [randomUUID(), randomUUID()];
    await client.db.insert(documents).values({ id: loose });
    expect(await access(ana, loose)).toBeUndefined();
    expect(await access(ana, randomUUID())).toBeUndefined();
    await add(project, id);
    await client.db.delete(projectMembers);
    expect(await access(ana, id)).toBeUndefined();
  });

  it("can be added twice, but never taken from another project", async () => {
    const id = randomUUID();
    expect(await add(project, id)).toBe("added");
    expect(await add(project, id)).toBe("added");
    expect(await add(project, id, "tree")).toBe("taken");
    expect(await add(other, id)).toBe("taken");
    const loose = randomUUID();
    await client.db.insert(documents).values({ id: loose });
    expect(await add(project, loose)).toBe("taken");
    expect(await add(randomUUID())).toBe("no-project");
    expect((await access(ana, id))?.id).toBe(project);
    expect(await listFiles(client.db, project)).toEqual([id]);
    expect(await listFiles(client.db, other)).toEqual([]);
  });

  it("go to exactly one project when two ask at the same moment", async () => {
    for (let i = 0; i < 10; i++) {
      const id = randomUUID();
      const results = await Promise.all([add(project, id, "file", 99), add(other, id, "file", 99)]);
      expect(results.sort()).toEqual(["added", "taken"]);
    }
  });

  it("stop at the limit, even for requests at the same moment, and repeats still work", async () => {
    const ids = Array.from({ length: 5 }, () => randomUUID());
    const results = await Promise.all(ids.map((id) => add(project, id, "file", 3)));
    expect(results.filter((r) => r === "added")).toHaveLength(3);
    expect(results.filter((r) => r === "full")).toHaveLength(2);
    expect(await add(project, ids[results.indexOf("added")], "file", 3)).toBe("added");
  });
});
