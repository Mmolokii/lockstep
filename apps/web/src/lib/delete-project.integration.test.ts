import { randomUUID } from "node:crypto";
import { createDatabase, type DatabaseClient } from "@lockstep/db/client";
import {
  docSnapshots,
  docUpdates,
  documents,
  projectMembers,
  projects,
  type Role,
  rateLimits,
} from "@lockstep/db/schema";
import { startSyncServer } from "@lockstep/sync";
import { connectClient } from "@lockstep/sync/testing";
import { SyncClient } from "@lockstep/sync-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PUT as DOCUMENT } from "../app/api/projects/[projectId]/documents/[docId]/route.ts";
import { DELETE } from "../app/api/projects/[projectId]/route.ts";
import { POST as PROJECT } from "../app/api/projects/route.ts";
import { POST as TOKEN } from "../app/api/rooms/[docId]/token/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";

let app: Awaited<ReturnType<typeof startApp>>;
/** Without the web role's limits: it can't read what documents hold. */
let admin: DatabaseClient;
let ana: Person;
let ben: Person;
let project: string;

beforeAll(async () => {
  app = await startApp();
  admin = createDatabase(app.databaseUrl);
  ana = await app.person(1, "ana");
  ben = await app.person(2, "ben");
});
afterAll(async () => {
  await admin.close();
  await app.close();
});
beforeEach(async () => {
  await app.server.db.delete(projects);
  await app.server.db.delete(rateLimits);
  const response = await PROJECT(request("POST", ana.cookie, '{"name":"Notes"}'));
  project = ((await response.json()) as { id: string }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const remove = (by: Person, projectId = project, headers = {}) =>
  DELETE(request("DELETE", by.cookie, "{}", headers), { params: Promise.resolve({ projectId }) });
const add = (person: Person, role: Role) =>
  app.server.db.insert(projectMembers).values({ projectId: project, userId: person.id, role });
/** How many rows are left of any project. */
const left = async () =>
  Object.fromEntries(
    await Promise.all(
      Object.entries({ projects, projectMembers, documents, docUpdates, docSnapshots }).map(
        async ([name, table]) => [name, await admin.db.$count(table)],
      ),
    ),
  );
const NOTHING = { projects: 0, projectMembers: 0, documents: 0, docUpdates: 0, docSnapshots: 0 };

it.each<[Role | "nobody", number]>([
  ["owner", 200],
  ["editor", 403],
  ["viewer", 403],
  ["nobody", 404],
])("answers %s with %i", async (role, status) => {
  if (role !== "nobody") await add(ben, role);
  expect((await remove(ben)).status).toBe(status);
  expect(await admin.db.$count(projects)).toBe(status === 200 ? 0 : 1);
  // Gone, which looks like a project that never existed.
  if (status === 200) expect((await remove(ben)).status).toBe(404);
});

it("refuses other sites, and answers the same for a missing project and a bad ID", async () => {
  expect((await remove(ana, project, { origin: "https://evil.example" })).status).toBe(403);
  const answers = [];
  for (const [person, id] of [
    [ben, project],
    [ana, randomUUID()],
    [ana, "' OR 1=1"],
  ] as const) {
    const response = await remove(person, id);
    answers.push(`${response.status} ${await response.text()}`);
  }
  expect(new Set(answers).size).toBe(1);
  expect(await admin.db.$count(projects)).toBe(1);
});

describe("with a document open", () => {
  const gone = { code: 4404, reason: "project deleted" };
  let docId: string;
  beforeEach(async () => {
    docId = randomUUID();
    await add(ben, "editor");
    await DOCUMENT(request("PUT", ana.cookie, '{"kind":"file"}'), {
      params: Promise.resolve({ projectId: project, docId }),
    });
  });
  const ask = (person: Person) =>
    TOKEN(request("POST", person.cookie, "{}"), { params: Promise.resolve({ docId }) });
  const token = async (person: Person) =>
    ((await (await ask(person)).json()) as { token: string }).token;
  const connect = (roomToken: string, port = app.sync.port) =>
    connectClient({ port, docId, token: roomToken });

  it("closes it for everyone within a second, and no rows remain while they type on", async () => {
    const old = await token(ben);
    const docs = [new Y.Doc(), new Y.Doc()];
    const clients = [ana, ben].map(
      (person, i) =>
        new SyncClient({
          url: `ws://127.0.0.1:${app.sync.port}`,
          docId,
          doc: docs[i] as Y.Doc,
          token: () => token(person),
        }),
    );
    let typed = 0;
    const typing = setInterval(() => {
      typed += 1;
      for (const doc of docs) doc.getText("content").insert(0, `${typed} `);
    }, 2);
    try {
      for (const client of clients) client.connect();
      // Saved while typing: something is always on its way to the database.
      await expect.poll(() => admin.db.$count(docUpdates)).toBeGreaterThan(5);

      const startedAt = performance.now();
      const answer = remove(ana);
      await expect
        .poll(() => clients.map(({ state }) => state.error), { interval: 10 })
        .toEqual(["room-not-found", "room-not-found"]);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(await (await answer).json()).toEqual({ closed: true });

      const seen = typed;
      await expect.poll(() => typed).toBeGreaterThan(seen + 50);
      expect(await left()).toEqual(NOTHING);
    } finally {
      clearInterval(typing);
      for (const client of clients) client.destroy();
    }

    // A token that's still valid brings nothing back, and there are no new ones.
    expect(app.verifier.verify(old).ok).toBe(true);
    expect(await connect(old).closed).toEqual(gone);
    expect((await ask(ben)).status).toBe(404);
    await expect.poll(() => app.sync.metrics.render()).toMatch(/^lockstep_sync_rooms 0$/m);
    expect(await left()).toEqual(NOTHING);
  });

  it("closes it at the next check when the notice is lost", async () => {
    const { store, verifier } = app;
    // Another server, which no notice reaches.
    const other = await startSyncServer({ port: 0, verifier, store, grantCheckMs: 300 });
    try {
      const client = connect(await token(ben), other.port);
      await client.handshake;
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await (await remove(ana)).json()).toEqual({ closed: false });
      expect(await client.closed).toEqual(gone);
      expect(await left()).toEqual(NOTHING);
    } finally {
      await other.close();
    }
  });
});
