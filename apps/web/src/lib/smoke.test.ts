// @vitest-environment node
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deployClaims,
  githubKeys,
  JWKS_URL,
  REPOSITORY_ID,
  signProof,
} from "../testing/github-proof.ts";
import { createSmokeTest, type SmokeTest, smokeConfigFromEnv } from "./smoke.ts";
import { isUuid } from "./uuid.ts";

const ORIGIN = "https://staging.lockstep.example";
const github = githubKeys();
const config = { environment: "staging", repositoryId: REPOSITORY_ID };
const site = { origin: ORIGIN, secret: "s".repeat(32) };

let smoke: SmokeTest;
let warnings: string[];
const fetched = vi.fn(async (_url: string | URL | Request) => Response.json(github.jwks));

beforeEach(() => {
  fetched.mockClear();
  vi.stubGlobal("fetch", fetched);
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => void warnings.push(line));
  smoke = createSmokeTest(config, site);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const allows = async (over: Record<string, unknown> = {}, keys = github) =>
  smoke.allows(`Bearer ${await signProof(deployClaims(ORIGIN, over), keys)}`);
const seconds = (offset: number) => Math.floor(Date.now() / 1000) + offset;

describe("who gets a token", () => {
  it("our deploy workflow, on main, whether pushed or started by hand", async () => {
    expect(await allows()).toBe(true);
    expect(await allows({ event_name: "workflow_dispatch" })).toBe(true);
    expect(fetched.mock.calls.map(([url]) => String(url))).toEqual([JWKS_URL]);
    expect(warnings).toEqual([]);
  });

  it("still ours after the repository is renamed", async () => {
    const workflow_ref = "Someone/new-name/.github/workflows/deploy.yml@refs/heads/main";
    expect(await allows({ repository: "Someone/new-name", workflow_ref })).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ["another repository", { repository_id: "1" }],
    [
      "another repository that took our name",
      { repository_id: "1", repository: "Mmolokii/lockstep" },
    ],
    ["the ID as a number", { repository_id: Number(REPOSITORY_ID) }],
    ["another branch", { ref: "refs/heads/feat/x" }],
    ["a pull request", { ref: "refs/pull/1/merge", event_name: "pull_request" }],
    ["a pull request run on main's code", { event_name: "pull_request_target" }],
    ["another environment", { environment: "production" }],
    ["a job without an environment", { environment: undefined }],
    [
      "another workflow",
      { workflow_ref: "Mmolokii/lockstep/.github/workflows/ci.yml@refs/heads/main" },
    ],
    [
      "our workflow, changed on a branch",
      { workflow_ref: "Mmolokii/lockstep/.github/workflows/deploy.yml@refs/heads/x" },
    ],
    ["no workflow", { workflow_ref: undefined }],
    ["another site", { aud: "https://lockstep.example" }],
    ["no site", { aud: undefined }],
    ["another issuer", { iss: "https://evil.example" }],
    ["one that has expired", { iat: seconds(-400), exp: seconds(-60) }],
    ["one that never expires", { exp: undefined }],
    ["one without a date", { iat: undefined }],
    ["an old one that lasts for days", { iat: seconds(-3600), exp: seconds(86_400) }],
    ["one from the future", { nbf: seconds(120) }],
  ])("not %s", async (_, over) => {
    expect(await allows(over)).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it("not one signed with someone else's key, whichever key it names", async () => {
    expect(await allows({}, githubKeys("github-1"))).toBe(false);
    expect(await allows({}, githubKeys("unknown"))).toBe(false);
  });

  it("not one signed with nothing, or with the public key as a password", async () => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = part(deployClaims(ORIGIN));
    const none = `${part({ alg: "none", kid: "github-1" })}.${claims}.`;
    expect(await smoke.allows(`Bearer ${none}`)).toBe(false);
    const head = `${part({ alg: "HS256", kid: "github-1" })}.${claims}`;
    const mac = createHmac("sha256", JSON.stringify(github.jwks.keys[0])).update(head);
    expect(await smoke.allows(`Bearer ${head}.${mac.digest("base64url")}`)).toBe(false);
  });

  it("not one that was changed after GitHub signed it", async () => {
    const [head, , signature] = (await signProof(deployClaims(ORIGIN, { ref: "x" }), github)).split(
      ".",
    );
    const claims = Buffer.from(JSON.stringify(deployClaims(ORIGIN))).toString("base64url");
    expect(await smoke.allows(`Bearer ${head}.${claims}.${signature}`)).toBe(false);
  });

  it.each([null, "", "Bearer", "Bearer ", "Basic abc", "Bearer a b"])(
    "nothing for %j, without asking GitHub",
    async (header) => {
      expect(await smoke.allows(header)).toBe(false);
      expect(fetched).not.toHaveBeenCalled();
    },
  );

  it("nobody while GitHub's keys can't be fetched, and works again after", async () => {
    fetched.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await allows()).toBe(false);
    fetched.mockResolvedValueOnce(new Response("down", { status: 503 }));
    expect(await allows()).toBe(false);
    expect(await allows()).toBe(true);
  });

  it("asks GitHub once however many unknown keys are named", async () => {
    for (let i = 0; i < 20; i++) await allows({}, { ...github, kid: `made-up-${i}` });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("logs which part was wrong, never the proof", async () => {
    const proof = await signProof(deployClaims(ORIGIN, { ref: "refs/heads/secret-name" }), github);
    await smoke.allows(`Bearer ${proof}`);
    await smoke.allows(`Bearer ${proof}x`);
    expect(warnings[0]).toContain("wrong ref");
    const logged = warnings.join("\n");
    for (const part of [...proof.split("."), "secret-name"]) expect(logged).not.toContain(part);
  });
});

describe("the document", () => {
  it("is the same each time, differs per site, and can't be worked out without the secret", () => {
    expect(isUuid(smoke.docId)).toBe(true);
    expect(createSmokeTest(config, site).docId).toBe(smoke.docId);
    expect(createSmokeTest(config, { ...site, secret: "t".repeat(32) }).docId).not.toBe(
      smoke.docId,
    );
  });
});

describe("settings", () => {
  it("is off with neither, and refuses only one or a name for the ID", () => {
    expect(smokeConfigFromEnv({})).toBeUndefined();
    expect(smokeConfigFromEnv({ SMOKE_ENVIRONMENT: "", SMOKE_REPOSITORY_ID: "" })).toBeUndefined();
    expect(smokeConfigFromEnv({ SMOKE_ENVIRONMENT: "staging", SMOKE_REPOSITORY_ID: "12" })).toEqual(
      {
        environment: "staging",
        repositoryId: "12",
      },
    );
    expect(() => smokeConfigFromEnv({ SMOKE_ENVIRONMENT: "staging" })).toThrow("needs both");
    expect(() => smokeConfigFromEnv({ SMOKE_REPOSITORY_ID: "12" })).toThrow("needs both");
    expect(() =>
      smokeConfigFromEnv({
        SMOKE_ENVIRONMENT: "staging",
        SMOKE_REPOSITORY_ID: "Mmolokii/lockstep",
      }),
    ).toThrow("not its name");
  });
});
