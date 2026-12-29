import { randomUUID } from "node:crypto";
import { listRemoved } from "@lockstep/db/members";
import { findProject } from "@lockstep/db/projects";
import { projectMembers, projects, type Role, rateLimits } from "@lockstep/db/schema";
import { startSyncServer } from "@lockstep/sync";
import { connectClient } from "@lockstep/sync/testing";
import { SyncClient } from "@lockstep/sync-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PUT as DOCUMENT } from "../app/api/projects/[projectId]/documents/[docId]/route.ts";
import { POST as LEAVE } from "../app/api/projects/[projectId]/leave/route.ts";
import {
  PATCH as CHANGE,
  DELETE as REMOVE,
} from "../app/api/projects/[projectId]/members/[userId]/route.ts";
import { DELETE as UNBLOCK } from "../app/api/projects/[projectId]/removed/[userId]/route.ts";
import { POST as PROJECT } from "../app/api/projects/route.ts";
import { POST as TOKEN } from "../app/api/rooms/[docId]/token/route.ts";
import { type Person, request, startApp } from "../testing/app.ts";

let app: Awaited<ReturnType<typeof startApp>>;
let ana: Person;
let ben: Person;
let project: string;

beforeAll(async () => {
  app = await startApp();
  ana = await app.person(1, "ana");
  ben = await app.person(2, "ben");
});
afterAll(() => app.close());
beforeEach(async () => {
  await app.server.db.delete(projects);
  await app.server.db.delete(rateLimits);
  const response = await PROJECT(request("POST", ana.cookie, '{"name":"Notes"}'));
  project = ((await response.json()) as { id: string }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const at = (userId?: string) => ({
  params: Promise.resolve({ projectId: project, ...(userId !== undefined && { userId }) }),
});
const remove = (by: Person, userId: string) =>
  REMOVE(request("DELETE", by.cookie, "{}"), at(userId));
const setRole = (by: Person, userId: string, role: unknown) =>
  CHANGE(request("PATCH", by.cookie, JSON.stringify({ role })), at(userId));
const leave = (person: Person) => LEAVE(request("POST", person.cookie, "{}"), at());
const unblock = (by: Person, userId: string) =>
  UNBLOCK(request("DELETE", by.cookie, "{}"), at(userId));
const add = (person: Person, role: Role) =>
  app.server.db.insert(projectMembers).values({ projectId: project, userId: person.id, role });
const roleOf = async (person: Person) =>
  (await findProject(app.server.db, { projectId: project, userId: person.id }))?.role;

describe("managing members", () => {
  it.each<[Role | "nobody", number]>([
    ["owner", 200],
    ["editor", 403],
    ["viewer", 403],
    ["nobody", 404],
  ])("answers %s with %i", async (role, status) => {
    const cat = await app.person(3, "cat");
    await add(cat, "editor");
    if (role !== "nobody") await add(ben, role);
    expect((await setRole(ben, cat.id, "viewer")).status).toBe(status);
    expect((await remove(ben, cat.id)).status).toBe(status);
    expect((await unblock(ben, cat.id)).status).toBe(status);
    expect(await roleOf(cat)).toBe(status === 200 ? undefined : "editor");
  });

  it.each<[Role, number]>([
    ["owner", 200],
    ["editor", 200],
    ["viewer", 200],
  ])("lets an %s leave", async (role, status) => {
    await add(ben, role);
    expect((await leave(ben)).status).toBe(status);
    expect(await roleOf(ben)).toBeUndefined();
    // Already gone, which looks like a project that never existed.
    expect((await leave(ben)).status).toBe(404);
  });

  it("always leaves an owner", async () => {
    await add(ben, "editor");
    expect((await leave(ana)).status).toBe(409);
    expect((await setRole(ana, ana.id, "viewer")).status).toBe(409);
    // Removing yourself would also stop you from coming back.
    expect((await remove(ana, ana.id)).status).toBe(400);
    expect(await roleOf(ana)).toBe("owner");
  });

  it("refuses someone who isn't there, a bad ID and a role that doesn't exist", async () => {
    await add(ben, "editor");
    for (const id of [randomUUID(), "' OR 1=1", ""]) {
      expect((await remove(ana, id)).status).toBe(404);
      expect((await setRole(ana, id, "viewer")).status).toBe(404);
      expect((await unblock(ana, id)).status).toBe(404);
    }
    for (const role of ["admin", undefined, null]) {
      expect((await setRole(ana, ben.id, role)).status).toBe(400);
    }
    expect(await roleOf(ben)).toBe("editor");
    expect(await listRemoved(app.server.db, project)).toEqual([]);
  });
});

describe("in an open document", () => {
  let docId: string;
  beforeEach(async () => {
    docId = randomUUID();
    await DOCUMENT(request("PUT", ana.cookie, '{"kind":"file"}'), {
      params: Promise.resolve({ projectId: project, docId }),
    });
  });
  async function token(person: Person): Promise<string> {
    const response = await TOKEN(request("POST", person.cookie, "{}"), {
      params: Promise.resolve({ docId }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
  }
  const connect = (roomToken: string, port = app.sync.port) =>
    connectClient({ port, docId, token: roomToken });
  const removed = { code: 4403, reason: "access removed" };

  it.each([
    ["removed", () => remove(ana, ben.id)],
    ["leaving", () => leave(ben)],
  ])("closes within a second for someone %s, and their token is worth nothing", async (_, end) => {
    await add(ben, "editor");
    const owner = connect(await token(ana));
    const old = await token(ben);
    const [first, second] = [connect(old), connect(await token(ben))];
    await Promise.all([owner, first, second].map((c) => c.handshake));

    const startedAt = performance.now();
    const answer = end();
    expect(await Promise.all([first.closed, second.closed])).toEqual([removed, removed]);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(await (await answer).json()).toEqual({ closed: true });

    // The token itself is still valid for minutes.
    expect(app.verifier.verify(old).ok).toBe(true);
    expect(await connect(old).closed).toEqual(removed);
    owner.doc.getText("content").insert(0, "still here");
    await owner.waitUntilSynced();
    owner.close();
  });

  it("closes at the next check when the notice is lost, and says it may take a minute", async () => {
    await add(ben, "editor");
    // Another server, which no notice reaches.
    const { store, verifier } = app;
    const other = await startSyncServer({ port: 0, verifier, store, grantCheckMs: 300 });
    try {
      const client = connect(await token(ben), other.port);
      await client.handshake;
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await (await remove(ana, ben.id)).json()).toEqual({ closed: false });
      expect(await roleOf(ben)).toBeUndefined();
      expect(await client.closed).toEqual(removed);
      expect(other.metrics.render()).toContain('grants_ended_total{source="check"} 1');
    } finally {
      await other.close();
    }
  });

  it("refuses an old token on a server that has just started", async () => {
    await add(ben, "editor");
    const old = await token(ben);
    await remove(ana, ben.id);
    const { store, verifier } = app;
    const fresh = await startSyncServer({ port: 0, verifier, store });
    try {
      expect(await connect(old, fresh.port).closed).toEqual(removed);
      await connect(await token(ana), fresh.port).handshake;
    } finally {
      await fresh.close();
    }
  });

  it("carries on through role changes while typing, and loses nothing", async () => {
    await add(ben, "editor");
    const doc = new Y.Doc();
    const roles: string[] = [];
    const client = new SyncClient({
      url: `ws://127.0.0.1:${app.sync.port}`,
      docId,
      doc,
      token: () => token(ben),
    });
    client.subscribe(({ role }) => {
      if (role !== undefined && role !== roles.at(-1)) roles.push(role);
    });
    client.connect();
    const owner = connect(await token(ana));
    await owner.handshake;
    let typed = 0;
    const text = doc.getText("content");
    // Straight into the document: the editor stops this for a viewer, but a letter can be on its way.
    const typing = setInterval(() => {
      text.insert(text.length, `${typed} `);
      typed += 1;
    }, 5);
    try {
      await expect.poll(() => client.state.role).toBe("editor");
      await expect.poll(() => typed).toBeGreaterThan(20);
      for (const role of ["viewer", "editor", "viewer", "owner"]) {
        expect((await setRole(ana, ben.id, role)).status).toBe(200);
        const expected = role === "viewer" ? "viewer" : "editor";
        await expect.poll(() => client.state.role, { timeout: 5_000 }).toBe(expected);
        const seen = typed;
        await expect.poll(() => typed).toBeGreaterThan(seen + 20);
      }
      clearInterval(typing);
      await expect.poll(() => client.state.status, { timeout: 5_000 }).toBe("synced");
      const everything = Array.from({ length: typed }, (_, i) => `${i} `).join("");
      expect(text.toString()).toBe(everything);
      await expect.poll(() => owner.doc.getText("content").toString()).toBe(everything);
      expect(roles).toEqual(["editor", "viewer", "editor", "viewer", "editor"]);
    } finally {
      clearInterval(typing);
      client.destroy();
      owner.close();
    }
  });
});
