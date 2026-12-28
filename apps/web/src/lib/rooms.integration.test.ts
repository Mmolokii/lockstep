import { randomUUID } from "node:crypto";
import { documents, projectMembers, projects, type Role, rateLimits } from "@lockstep/db/schema";
import { createPostgresStore, type PostgresStore } from "@lockstep/db/store";
import { asRole } from "@lockstep/db/testing";
import { createTokenVerifier, type SyncServer, startSyncServer } from "@lockstep/sync";
import { connectClient } from "@lockstep/sync/testing";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PUT } from "../app/api/projects/[projectId]/documents/[docId]/route.ts";
import { POST } from "../app/api/projects/route.ts";
import { POST as TOKEN } from "../app/api/rooms/[docId]/token/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";
import type { Server } from "./server.ts";

// Both halves for real: `web`'s routes sign the tokens, and a sync server with
// only the public key and its own database role decides who gets in.
let app: Awaited<ReturnType<typeof startApp>>;
let server: Server;
let sync: SyncServer;
let store: PostgresStore;
let ana: Person;
let ben: Person;
let project: string;

beforeAll(async () => {
  app = await startApp();
  server = app.server;
  ana = await app.person(1, "ana");
  ben = await app.person(2, "ben");
  store = createPostgresStore({ connectionString: asRole(app.databaseUrl, "lockstep_sync") });
  const verifier = createTokenVerifier(app.publicKeys);
  sync = await startSyncServer({ port: 0, verifier, store, flushIntervalMs: 10 });
});
afterAll(async () => {
  await sync.close();
  await store.close();
  await app.close();
});
beforeEach(async () => {
  await server.db.delete(projects);
  await server.db.delete(rateLimits);
  project = await newProject(ana);
});

async function newProject(owner: Person): Promise<string> {
  const response = await POST(request("POST", owner.cookie, '{"name":"Notes"}'));
  return ((await response.json()) as { id: string }).id;
}
const put = (
  person: { cookie: string },
  docId: string,
  projectId = project,
  body = '{"kind":"file"}',
) => PUT(request("PUT", person.cookie, body), { params: Promise.resolve({ projectId, docId }) });
const ask = (person: { cookie: string }, docId: string, body = "{}", headers = {}) =>
  TOKEN(request("POST", person.cookie, body, headers), { params: Promise.resolve({ docId }) });
const join = (person: Person, role: Role) =>
  server.db.insert(projectMembers).values({ projectId: project, userId: person.id, role });
async function newDocument(): Promise<string> {
  const docId = randomUUID();
  expect((await put(ana, docId)).status).toBe(204);
  return docId;
}
async function tokenOf(person: Person, docId: string): Promise<string> {
  const response = await ask(person, docId);
  expect(response.status).toBe(200);
  return ((await response.json()) as { token: string }).token;
}
const open = (token: string, docId: string) => connectClient({ port: sync.port, docId, token });
const textOf = (client: ReturnType<typeof open>) => client.doc.getText("content");

describe("opening a document", () => {
  it("lets an owner and an editor write, and a viewer only read", async () => {
    const docId = await newDocument();
    const owner = open(await tokenOf(ana, docId), docId);
    await owner.handshake;
    textOf(owner).insert(0, "hello");
    await owner.waitUntilSynced();

    await join(ben, "viewer");
    const viewer = open(await tokenOf(ben, docId), docId);
    await expect.poll(() => textOf(viewer).toString()).toBe("hello");
    textOf(viewer).insert(0, "not allowed ");
    expect((await viewer.closed).code).toBe(4403);

    await server.db
      .update(projectMembers)
      .set({ role: "editor" })
      .where(and(eq(projectMembers.projectId, project), eq(projectMembers.userId, ben.id)));
    const editor = open(await tokenOf(ben, docId), docId);
    await editor.handshake;
    textOf(editor).insert(5, " there");
    await editor.waitUntilSynced();
    await expect.poll(() => textOf(owner).toString()).toBe("hello there");
    owner.close();
    editor.close();
  });

  it("gives a token for that document only, never cached", async () => {
    const [docId, other] = [await newDocument(), await newDocument()];
    const response = await ask(ana, docId);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { token, url } = (await response.json()) as { token: string; url: string };
    expect(url).toBe("wss://sync.lockstep.example");
    expect((await open(token, other).closed).code).toBe(4403);
  });

  it("answers the same for a document in someone else's project, one in none, a missing one and a bad ID", async () => {
    const loose = randomUUID();
    await server.db.insert(documents).values({ id: loose });
    const answers = [];
    for (const id of [await newDocument(), loose, randomUUID(), "' OR 1=1"]) {
      const response = await ask(ben, id);
      answers.push(`${response.status} ${await response.text()}`);
    }
    expect(new Set(answers)).toEqual(new Set(['404 {"error":"not found"}']));
    await server.db.delete(documents).where(eq(documents.id, loose));
  });

  it("can't be done by naming a document in one's own project", async () => {
    const docId = await newDocument();
    const mine = await newProject(ben);
    expect((await put(ben, docId, mine)).status).toBe(409);
    expect((await ask(ben, docId)).status).toBe(404);
  });

  it("stops when the person leaves, and with the document", async () => {
    const docId = await newDocument();
    const token = await tokenOf(ana, docId);
    await server.db.delete(documents).where(eq(documents.id, docId));
    expect((await ask(ana, docId)).status).toBe(404);
    // A token from before still says yes, but there's nothing to open.
    expect((await open(token, docId).closed).code).toBe(4404);

    const second = await newDocument();
    await server.db.delete(projectMembers).where(eq(projectMembers.projectId, project));
    expect((await ask(ana, second)).status).toBe(404);
  });

  it.each([
    ["someone signed out", 401, (id: string) => ask({ cookie: "" }, id)],
    ["another site", 403, (id: string) => ask(ana, id, "{}", { origin: "https://evil.example" })],
    ["a plain form", 415, (id: string) => ask(ana, id, "{}", { "content-type": "text/plain" })],
    ["a role of one's own choosing", 400, (id: string) => ask(ana, id, '{"role":"editor"}')],
  ])("refuses %s with %i", async (_, status, send) => {
    const response = await send(await newDocument());
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("token");
  });

  it("stops after 120 tokens a minute, for that person only", async () => {
    const docId = await newDocument();
    await join(ben, "viewer");
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) statuses.push((await ask(ana, docId)).status);
    expect(statuses.lastIndexOf(200)).toBe(119);
    expect(statuses[120]).toBe(429);
    expect((await ask(ben, docId)).status).toBe(200);
  });
});

describe("creating a document", () => {
  it.each<[Role | "nobody", number]>([
    ["owner", 204],
    ["editor", 204],
    ["viewer", 403],
    ["nobody", 404],
  ])("answers %s with %i", async (role, status) => {
    if (role !== "nobody") await join(ben, role);
    const docId = randomUUID();
    expect((await put(ben, docId)).status).toBe(status);
    expect((await ask(ana, docId)).status).toBe(status === 204 ? 200 : 404);
  });

  it("can be repeated, and keeps what's been written", async () => {
    const docId = await newDocument();
    const writer = open(await tokenOf(ana, docId), docId);
    await writer.handshake;
    textOf(writer).insert(0, "kept");
    await writer.waitUntilSynced();
    expect((await put(ana, docId)).status).toBe(204);
    const reader = open(await tokenOf(ana, docId), docId);
    await expect.poll(() => textOf(reader).toString()).toBe("kept");
    writer.close();
    reader.close();
  });

  it("refuses a bad ID or kind, and more than 200 in a project", async () => {
    expect((await put(ana, "not-a-uuid")).status).toBe(400);
    expect((await put(ana, randomUUID().toUpperCase())).status).toBe(400);
    expect((await put(ana, randomUUID(), project, '{"kind":"folder"}')).status).toBe(400);
    const rows = Array.from({ length: 200 }, () => ({
      id: randomUUID(),
      projectId: project,
      kind: "file" as const,
    }));
    await server.db.insert(documents).values(rows);
    expect((await put(ana, randomUUID())).status).toBe(409);
    expect((await put(ana, rows[0]?.id as string)).status).toBe(204);
  });
});
