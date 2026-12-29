import { inspect } from "node:util";
import { migrateDatabase } from "@lockstep/db";
import { createDatabase, type DatabaseClient } from "@lockstep/db/client";
import { accounts, rateLimits, sessions, users, verifications } from "@lockstep/db/schema";
import { createTestDatabase, type TestDatabase } from "@lockstep/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codeFor, FAKE_TOKEN_PREFIX, type FakeProfile } from "../testing/fake-github.ts";
import { createServer, type Server } from "./server.ts";

// The real handler and a real Postgres. Only GitHub is fake.
const ORIGIN = "https://lockstep.example";
const ANA: FakeProfile = { id: 7, login: "ana", name: "Ana" };
const config = {
  origin: ORIGIN,
  secret: "s".repeat(32),
  githubClientId: "client-id",
  githubClientSecret: "client-secret",
};
let database: TestDatabase;
let client: DatabaseClient;
let server: Server;
let logged: string[];

beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(database.url);
  server = createServer({ ...config, databaseUrl: database.url });
});
afterAll(async () => {
  await server.close();
  await client.close();
  await database.drop();
});
beforeEach(async () => {
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" ")));
  }
  for (const table of [users, verifications, rateLimits]) await client.db.delete(table);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A browser: keeps cookies, and sends an address and a name like a real one. */
class Browser {
  readonly cookies = new Map<string, string>();
  /** The full Set-Cookie headers of the last response. */
  setCookies: string[] = [];

  async request(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
    const response = await server.auth.handle(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method,
        headers: {
          cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          "x-forwarded-for": "203.0.113.9",
          "user-agent": "TestBrowser/1",
          ...(body && { "content-type": "application/json", origin: ORIGIN }),
          ...headers,
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    this.setCookies = response.headers.getSetCookie();
    for (const cookie of this.setCookies) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) as unknown as [
        string,
        string,
        string,
      ];
      if (/max-age=0/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  async start(callbackURL = "/"): Promise<URL> {
    const response = await this.request("POST", "/sign-in/social", {
      provider: "github",
      callbackURL,
      errorCallbackURL: "/?signin=failed",
    });
    expect(response.status).toBe(200);
    return new URL(((await response.json()) as { url: string }).url);
  }

  async callback(state: string | null, code: string): Promise<string | null> {
    const query = new URLSearchParams({ code, state: state ?? "" });
    const response = await this.request("GET", `/callback/github?${query}`);
    expect(response.status).toBe(302);
    return response.headers.get("location");
  }

  async signIn(profile: FakeProfile): Promise<string | null> {
    return this.callback((await this.start()).searchParams.get("state"), codeFor(profile));
  }

  user() {
    return server.auth.userFrom(
      new Headers({ cookie: [...this.cookies].map((c) => c.join("=")).join("; ") }),
    );
  }
}

const everything = async () =>
  JSON.stringify(
    await Promise.all(
      [users, sessions, accounts, verifications, rateLimits].map((t) => client.db.select().from(t)),
    ),
  );

describe("signing in", () => {
  it("asks GitHub for nothing but who it is, with PKCE", async () => {
    const url = await new Browser().start();
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("scope") ?? "").toBe("");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/github`);
  });

  it("signs in, and sets a cookie that scripts and other sites can't use", async () => {
    const browser = new Browser();
    expect(await browser.user()).toBeUndefined();
    expect(await browser.signIn(ANA)).toBe("/");
    const cookie = browser.setCookies.find((c) => c.includes("session_token")) ?? "";
    expect(cookie).toMatch(/^__Secure-/);
    expect(cookie.split("; ").slice(1).sort()).toEqual([
      "HttpOnly",
      "Max-Age=604800",
      "Path=/",
      "SameSite=Lax",
      "Secure",
    ]);
    expect(await browser.user()).toMatchObject({ name: "Ana", githubLogin: "ana" });
  });

  it("keeps no GitHub token, email, address or browser, in the database or the log", async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    // Again, because an update goes another way than the first insert.
    await browser.signIn(ANA);
    const kept = (await everything()) + logged.join("\n");
    expect(kept).toContain("ana");
    for (const secret of [FAKE_TOKEN_PREFIX, "public@example.com", "203.0.113.9", "TestBrowser"]) {
      expect(kept).not.toContain(secret);
    }
  });

  it("knows people by GitHub ID, and follows a new name and username", async () => {
    const browser = new Browser();
    await browser.signIn({ ...ANA, name: null });
    const before = await browser.user();
    expect(before?.name).toBe("ana");
    await browser.signIn({ id: 7, login: "ana-new", name: "Ana N" });
    expect(await browser.user()).toEqual({ id: before?.id, name: "Ana N", githubLogin: "ana-new" });
    // Someone else who takes the old username is someone else.
    const other = new Browser();
    await other.signIn({ id: 8, login: "ana", name: "Ana" });
    expect((await other.user())?.id).not.toBe(before?.id);
    expect(await client.db.select().from(users)).toHaveLength(2);
  });

  it("drops hidden characters from a name, so it can't be shown as another", async () => {
    const browser = new Browser();
    await browser.signIn({ ...ANA, name: "\u202eanA\u200b \0" });
    expect((await browser.user())?.name).toBe("anA");
  });

  it("goes back with an error when GitHub or the person refuses", async () => {
    const browser = new Browser();
    const state = (await browser.start()).searchParams.get("state");
    expect(await browser.callback(state, "refused")).toMatch(/^\/\?signin=failed&error=/);
    expect(await browser.user()).toBeUndefined();
    const again = (await browser.start()).searchParams.get("state");
    const denied = await browser.request(
      "GET",
      `/callback/github?error=access_denied&state=${again}`,
    );
    expect(denied.headers.get("location")).toMatch(/^\/\?signin=failed&error=/);
    expect(await client.db.select().from(users)).toEqual([]);
  });
});

describe("attacks on signing in", () => {
  it("refuses a callback that this browser didn't start, or a second use of one", async () => {
    const attacker = new Browser();
    const state = (await attacker.start()).searchParams.get("state");
    const victim = new Browser();
    expect(await victim.callback(state, codeFor(ANA))).toContain("error=");
    expect(await victim.user()).toBeUndefined();

    const browser = new Browser();
    const used = (await browser.start()).searchParams.get("state");
    expect(await browser.callback(used, codeFor(ANA))).toBe("/");
    expect(await browser.callback(used, codeFor(ANA))).toContain("error=");
  });

  it("never sends anyone to another site afterwards", async () => {
    for (const callbackURL of ["https://evil.example/", "//evil.example", "/\\evil.example"]) {
      const response = await new Browser().request("POST", "/sign-in/social", {
        provider: "github",
        callbackURL,
      });
      expect(response.status).toBe(403);
    }
  });

  it("refuses a cookie made from a stolen database", async () => {
    await new Browser().signIn(ANA);
    const [session] = await client.db.select().from(sessions);
    for (const value of [session?.token, `${session?.token}.${"A".repeat(43)}=`]) {
      const cookie = `__Secure-better-auth.session_token=${encodeURIComponent(value ?? "")}`;
      expect(await server.auth.userFrom(new Headers({ cookie }))).toBeUndefined();
    }
  });

  it("stops after too many tries from one address", async () => {
    const browser = new Browser();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await browser.request("POST", "/sign-in/social", { provider: "github" });
      statuses.push(response.status);
    }
    expect(statuses[0]).toBe(200);
    expect(statuses.at(-1)).toBe(429);
    const elsewhere = { "x-forwarded-for": "203.0.113.10" };
    const other = await browser.request(
      "POST",
      "/sign-in/social",
      { provider: "github" },
      elsewhere,
    );
    expect(other.status).toBe(200);
  });
});

describe("a session", () => {
  it("ends for good when signing out", async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    const stolen = new Browser();
    for (const [name, value] of browser.cookies) stolen.cookies.set(name, value);
    expect(await stolen.user()).toBeDefined();
    expect((await browser.request("POST", "/sign-out", {})).status).toBe(200);
    expect(await browser.user()).toBeUndefined();
    expect(await stolen.user()).toBeUndefined();
    expect(await client.db.select().from(sessions)).toEqual([]);
  });

  it("can't be ended by another site", async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    const response = await browser.request(
      "POST",
      "/sign-out",
      {},
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
    expect(await browser.user()).toBeDefined();
  });

  it("ends after its 7 days", async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    const [session] = await client.db.select().from(sessions);
    const days = ((session?.expiresAt.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(days).toBeCloseTo(7, 2);
    await client.db.update(sessions).set({ expiresAt: new Date(Date.now() - 1_000) });
    expect(await browser.user()).toBeUndefined();
  });
});

it("answers 404 for the parts of better-auth that Lockstep doesn't use", async () => {
  const browser = new Browser();
  await browser.signIn(ANA);
  for (const [method, path] of [
    ["POST", "/update-user"],
    ["POST", "/delete-user"],
    ["POST", "/get-access-token"],
    ["POST", "/link-social"],
    ["POST", "/sign-up/email"],
    ["GET", "/list-accounts"],
    ["GET", "/get-session"],
    ["GET", "/sign-out"],
    ["POST", "/sign-in/social/"],
  ] as const) {
    const response = await browser.request(method, path, method === "POST" ? {} : undefined);
    expect([path, response.status]).toEqual([path, 404]);
  }
});

it("says what went wrong when the database fails, without the values involved", async () => {
  const browser = new Browser();
  await browser.signIn(ANA);
  const [session] = await client.db.select().from(sessions);
  const state = (await browser.start()).searchParams.get("state") ?? "";
  await client.db.execute("ALTER TABLE sessions RENAME TO gone");
  try {
    const query = new URLSearchParams({ code: codeFor(ANA), state });
    expect((await browser.request("GET", `/callback/github?${query}`)).status).toBe(500);
    const error = await browser.user().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    // Next prints what a page throws, with its causes.
    logged.push(inspect(error, { depth: 10 }));
  } finally {
    await client.db.execute("ALTER TABLE gone RENAME TO sessions");
  }
  // 42P01: no such table.
  expect(logged.join("\n")).toContain("42P01");
  for (const secret of [session?.token ?? "", "params:", FAKE_TOKEN_PREFIX]) {
    expect(logged.join("\n")).not.toContain(secret);
  }
});
