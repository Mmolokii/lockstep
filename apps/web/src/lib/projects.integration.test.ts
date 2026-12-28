import { randomUUID } from "node:crypto";
import { createDatabase } from "@lockstep/db/client";
import { listProjects } from "@lockstep/db/projects";
import { projectMembers, projects, type Role, rateLimits } from "@lockstep/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "../app/api/projects/[projectId]/route.ts";
import { POST } from "../app/api/projects/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";
import type { Server } from "./server.ts";

let app: Awaited<ReturnType<typeof startApp>>;
let server: Server;
let ana: Person;
let ben: Person;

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
});
afterEach(() => {
  vi.restoreAllMocks();
});

const create = (cookie: string, body: unknown = { name: "Notes" }, headers = {}) =>
  POST(request("POST", cookie, JSON.stringify(body), headers));
const rename = (cookie: string, projectId: string, body: unknown = { name: "New" }) =>
  PATCH(request("PATCH", cookie, JSON.stringify(body)), {
    params: Promise.resolve({ projectId }),
  });
const names = async (userId: string) =>
  (await listProjects(server.db, userId)).map((project) => project.name);
async function created(): Promise<string> {
  const response = await create(ana.cookie);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

describe("creating a project", () => {
  it("makes the person asking its owner", async () => {
    const id = await created();
    expect(await listProjects(server.db, ana.id)).toEqual([{ id, name: "Notes", role: "owner" }]);
    expect(await names(ben.id)).toEqual([]);
  });

  it.each([
    ["someone signed out", 401, () => create("")],
    ["another site", 403, () => create(ana.cookie, {}, { origin: "https://evil.example" })],
    ["no origin", 403, () => create(ana.cookie, {}, { origin: "" })],
    ["a plain form", 415, () => create(ana.cookie, {}, { "content-type": "text/plain" })],
    ["no name", 400, () => create(ana.cookie, {})],
    ["broken JSON", 400, () => POST(request("POST", ana.cookie, "{"))],
    ["a huge body", 413, () => create(ana.cookie, { name: "x".repeat(20_000) })],
  ])("refuses %s with %i", async (_, status, send) => {
    expect((await send()).status).toBe(status);
    expect(await server.db.select().from(projects)).toEqual([]);
  });

  it("stops at 20 owned projects", async () => {
    await server.db.transaction(async (tx) => {
      for (let i = 0; i < 20; i++) {
        const [project] = await tx.insert(projects).values({ name: "x" }).returning();
        await tx
          .insert(projectMembers)
          .values({ projectId: project?.id as string, userId: ana.id, role: "owner" });
      }
    });
    expect((await create(ana.cookie)).status).toBe(409);
    expect((await create(ben.cookie)).status).toBe(201);
  });

  it("stops after 60 requests an hour, for that person only", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await create(ana.cookie, {})).status);
    expect(new Set(statuses.slice(0, 60))).toEqual(new Set([400]));
    expect(statuses[60]).toBe(429);
    expect(Number((await create(ana.cookie)).headers.get("retry-after"))).toBeGreaterThan(3000);
    expect((await create(ben.cookie)).status).toBe(201);
  });
});

describe("renaming a project", () => {
  it.each<[Role | "nobody", number]>([
    ["owner", 204],
    ["editor", 403],
    ["viewer", 403],
    ["nobody", 404],
  ])("answers %s with %i", async (role, status) => {
    const id = await created();
    if (role !== "nobody") {
      await server.db.insert(projectMembers).values({ projectId: id, userId: ben.id, role });
    }
    expect((await rename(ben.cookie, id)).status).toBe(status);
    expect(await names(ana.id)).toEqual([status === 204 ? "New" : "Notes"]);
  });

  it("answers the same for someone else's project, a missing one and a bad ID", async () => {
    const answers = [];
    for (const id of [await created(), randomUUID(), "' OR 1=1"]) {
      const response = await rename(ben.cookie, id);
      answers.push([response.status, await response.text()]);
    }
    expect(new Set(answers.map(String)).size).toBe(1);
  });

  it("stops as soon as someone loses their role", async () => {
    const id = await created();
    await server.db.delete(projectMembers).where(eq(projectMembers.projectId, id));
    expect((await rename(ana.cookie, id)).status).toBe(404);
  });
});

it("answers 500 when the database fails, and keeps the values out of the log", async () => {
  const id = await created();
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  // Only the owner of a table may rename it.
  const owner = createDatabase(app.databaseUrl);
  await owner.db.execute("ALTER TABLE projects RENAME TO gone");
  try {
    const answer = await rename(ana.cookie, id, { name: "secret name" });
    expect(answer.status).toBe(500);
    expect(await answer.text()).not.toMatch(/select|secret/i);
    expect((await create(ana.cookie, { name: "secret name" })).status).toBe(500);
  } finally {
    await owner.db.execute("ALTER TABLE gone RENAME TO projects");
    await owner.close();
  }
  const logged = log.mock.calls.join("\n");
  expect(logged).toContain("42P01");
  expect(logged).not.toContain("secret name");
  expect(logged).not.toContain(id);
});
