import type { SmokeTarget } from "../config.ts";
import { letters, openSocket } from "../harness.ts";
import type { Check } from "../report.ts";
import type { ScenarioContext } from "../scenarios.ts";
import { startSite } from "../site.ts";

const TIMEOUT_MS = 15_000;

/** What's being tested: a deployed environment, or the same two apps started here. */
export interface Site {
  readonly web: string;
  /** Where browsers open the socket: wss:// everywhere but this machine. */
  readonly sync: string;
  readonly release: string;
  /** GitHub's signed statement of which workflow is running (ADR 0021). */
  proof(): Promise<string>;
}

interface Answer {
  readonly token: string;
  readonly docId: string;
  readonly url: string;
  readonly release: string | null;
}

/** #52: the gate between staging and production, and the last check after it. */
export async function smoke(ctx: ScenarioContext): Promise<Check[]> {
  const site = ctx.config.smoke ? deployed(ctx.config.smoke) : await startSite(ctx);
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const page = await get(site.web);
  const shell = /<h1[^>]*>Lockstep<\/h1>/.test(await page.text());
  check("The home page is Lockstep's", page.status === 200 && shell, `${page.status}`);

  const http = site.sync.replace(/^ws/, "http");
  const [live, ready] = [await get(`${http}/healthz`), await get(`${http}/readyz`)];
  const health = await json<{ status?: string; release?: string }>(live);
  const readiness = await json<{ ready?: boolean }>(ready);
  check(
    "The sync server is up and takes connections",
    live.status === 200 && health?.status === "ok" && ready.status === 200 && !!readiness?.ready,
    `/healthz ${live.status}, /readyz ${ready.status}`,
  );

  const endpoint = `${site.web}/api/smoke/token`;
  const refused = await get(endpoint, { method: "POST" });
  check("Nobody gets a token without proof", refused.status === 401, `${refused.status}`);

  const headers = { authorization: `Bearer ${await site.proof()}` };
  const response = await get(endpoint, { method: "POST", headers });
  const answer = response.status === 200 ? await json<Answer>(response) : undefined;
  check("This workflow gets one", answer !== undefined, `${response.status}`);
  check(
    "Web sends browsers to this sync server",
    answer?.url === site.sync,
    `${answer?.url ?? "no answer"}, expected ${site.sync}`,
  );
  check(
    "Both run the commit being deployed",
    health?.release === site.release && answer?.release === site.release,
    `sync ${health?.release ?? "unknown"}, web ${answer?.release ?? "unknown"}, expected ${site.release}`,
  );
  if (answer === undefined) return checks;

  // Web signed the token and sync has only the public key, so this also proves the pair matches.
  const { docId, token } = answer;
  const open = (name: string) =>
    openSocket(ctx, { url: site.sync, docId, name, token: () => token });
  const writer = open("writer");
  await writer.synced();
  const text = letters(ctx.random, 16);
  writer.doc.transact(() => {
    // What the last run left. The document stays small: one line, and what compaction keeps.
    writer.text.delete(0, writer.text.length);
    writer.text.insert(0, text);
  });
  await writer.synced();
  check("An edit is saved and acknowledged", writer.sync.state.pending === 0, "16 characters");
  const reader = open("reader");
  await reader.synced();
  const read = reader.text.toString() === text;
  check("Someone who opens the document next gets it", read, `${reader.text.length} characters`);
  return checks;
}

/** Throws unless every setting is there: a gap must never pass, or test something else. */
export function deployed(target: SmokeTarget): Site {
  const { web, sync, release, idTokenUrl, idTokenBearer } = target;
  const missing = Object.entries({
    SMOKE_WEB_URL: web,
    SMOKE_SYNC_URL: sync,
    SMOKE_RELEASE: release,
    ACTIONS_ID_TOKEN_REQUEST_URL: idTokenUrl,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: idTokenBearer,
  }).flatMap(([name, value]) => (value ? [] : [name]));
  if (missing.length > 0) {
    throw new Error(`${missing.join(", ")} not set. The job needs them, and id-token: write`);
  }
  for (const [name, value] of [
    ["SMOKE_WEB_URL", web],
    ["SMOKE_SYNC_URL", sync],
  ] as const) {
    if (!/^(https?|wss?):\/\/[^/?#@]+$/.test(value ?? "")) {
      throw new Error(`${name} must be an origin, with no path or slash at the end`);
    }
  }
  return {
    web: web as string,
    sync: sync as string,
    release: release as string,
    proof: async () => {
      const url = new URL(idTokenUrl as string);
      url.searchParams.set("audience", web as string);
      const response = await get(url.href, {
        headers: { authorization: `Bearer ${idTokenBearer}` },
      });
      const { value } = (await json<{ value?: string }>(response)) ?? {};
      if (!value) throw new Error(`GitHub answered ${response.status} without an ID token`);
      return value;
    },
  };
}

/** Redirects aren't followed: a login page in front of the site isn't the site. */
const get = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });

async function json<T>(response: Response): Promise<T | undefined> {
  try {
    return (await response.json()) as T;
  } catch {
    return undefined;
  }
}
