import { documents, projects } from "@lockstep/db/schema";
import { connectClient } from "@lockstep/sync/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { POST as TOKEN } from "../app/api/rooms/[docId]/token/route.ts";
import { POST } from "../app/api/smoke/token/route.ts";
import { ORIGIN, request, startApp } from "../testing/app.ts";
import {
  deployClaims,
  githubKeys,
  JWKS_URL,
  REPOSITORY_ID,
  signProof,
} from "../testing/github-proof.ts";
import type { Server } from "./server.ts";

const github = githubKeys();
let app: Awaited<ReturnType<typeof startApp>>;
let server: Server;

beforeAll(async () => {
  vi.stubEnv("SMOKE_ENVIRONMENT", "staging");
  vi.stubEnv("SMOKE_REPOSITORY_ID", REPOSITORY_ID);
  vi.stubEnv("LOCKSTEP_RELEASE", "abc123");
  app = await startApp();
  server = app.server;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
    String(input) === JWKS_URL ? Promise.resolve(Response.json(github.jwks)) : real(input, init),
  );
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});
beforeEach(async () => {
  await server.db.delete(documents);
  await server.db.delete(projects);
});

const ask = async (over: Record<string, unknown> = {}) =>
  POST(
    new Request(`${ORIGIN}/api/smoke/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${await signProof(deployClaims(ORIGIN, over), github)}` },
    }),
  );
interface Answer {
  token: string;
  docId: string;
  url: string;
  release: string;
}

it("lets the deploy workflow write to the test document, again and again", async () => {
  for (const text of ["first", "second"]) {
    const response = await ask();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { token, docId, url, release } = (await response.json()) as Answer;
    expect([url, release]).toEqual([`ws://127.0.0.1:${app.sync.port}`, "abc123"]);
    const client = connectClient({ port: app.sync.port, docId, token });
    await client.handshake;
    client.doc.getText("content").insert(0, text);
    await client.waitUntilSynced();
    client.close();
  }
  expect(await server.db.select().from(documents)).toHaveLength(1);
});

it("opens no other document, and nobody else can open that one", async () => {
  const { token, docId } = (await (await ask()).json()) as Answer;
  const other = "11111111-1111-4111-8111-111111111111";
  await server.db.insert(documents).values({ id: other });
  const client = connectClient({ port: app.sync.port, docId: other, token });
  expect((await client.closed).code).toBe(4403);

  const ana = await app.person(1, "ana");
  const params = { params: Promise.resolve({ docId }) };
  expect((await TOKEN(request("POST", ana.cookie, "{}"), params)).status).toBe(404);
});

it("gives nothing without the right proof, and makes no document", async () => {
  const refused = [
    await ask({ repository_id: "1" }),
    await POST(new Request(`${ORIGIN}/api/smoke/token`, { method: "POST" })),
  ];
  for (const response of refused) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "not the deploy workflow" });
  }
  expect(await server.db.select().from(documents)).toEqual([]);
});

it("never touches the document if it belongs to a project", async () => {
  const [project] = await server.db.insert(projects).values({ name: "Notes" }).returning();
  const id = server.smoke?.docId as string;
  await server.db.insert(documents).values({ id, projectId: project?.id as string, kind: "file" });
  expect((await ask()).status).toBe(409);
  const [kept] = await server.db.select().from(documents).where(eq(documents.id, id));
  expect(kept?.projectId).toBe(project?.id);
});
