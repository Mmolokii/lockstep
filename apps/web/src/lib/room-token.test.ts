// @vitest-environment node
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Role } from "@lockstep/db/schema";
import { createTokenVerifier } from "@lockstep/sync";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GRANTS_PER_NOTICE,
  issuerFromEnv,
  TOKEN_TTL_SECONDS,
  type TokenIssuer,
} from "./room-token.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = (key: typeof privateKey) =>
  key.export({ type: "pkcs8", format: "der" }).toString("base64");
const ENV = {
  ROOM_TOKEN_KID: "test-key",
  ROOM_TOKEN_PRIVATE_KEY: der(privateKey),
  SYNC_PUBLIC_URL: "ws://127.0.0.1:4444",
};
// The sync server's own verifier, so a token both sides disagree on fails here.
const verifier = createTokenVerifier(new Map([["test-key", publicKey]]));
const issuer = issuerFromEnv(ENV) as TokenIssuer;
const access = {
  userId: randomUUID(),
  docId: randomUUID(),
  grantId: randomUUID(),
  role: "editor" as Role,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("issuerFromEnv", () => {
  it("is off without a sync server, even when there are keys", () => {
    expect(issuerFromEnv({})).toBeUndefined();
    expect(issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: "" })).toBeUndefined();
  });

  it.each(["ROOM_TOKEN_KID", "ROOM_TOKEN_PRIVATE_KEY"])("fails without %s", (name) => {
    expect(() => issuerFromEnv({ ...ENV, [name]: undefined })).toThrow(name);
  });

  it.each([
    "http://x:1",
    "wss://x/path",
    "wss://x?a=1",
    "wss://user@x",
    "x:1",
    "wss://",
    "ws://192.168.1.4:4444",
    "ws://sync.example",
  ])("refuses %s as the sync server's address", (url) => {
    expect(() => issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: url })).toThrow(/SYNC_PUBLIC_URL/);
  });

  it.each(["wss://sync.example", "ws://localhost:4444", "ws://[::1]:4444"])("allows %s", (url) => {
    expect(issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: url })?.syncUrl).toBe(url);
  });

  it("refuses any other kind of key, without repeating it", () => {
    const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    for (const key of ["bm90IGEga2V5", der(p256)]) {
      const read = () => issuerFromEnv({ ...ENV, ROOM_TOKEN_PRIVATE_KEY: key });
      expect(read).toThrow(/Ed25519/);
      expect(read).not.toThrow(key);
    }
  });
});

describe("a room token", () => {
  it.each<[Role, string]>([
    ["owner", "editor"],
    ["editor", "editor"],
    ["viewer", "viewer"],
  ])("lets an %s in as %s, for five minutes", (role, expected) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const result = verifier.verify(issuer.issue({ ...access, role }));
    expect(result).toEqual({
      ok: true,
      claims: {
        sub: access.userId,
        doc: access.docId,
        grant: access.grantId,
        role: expected,
        exp: 1_800_000_000 + 300,
        jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    });
    expect(TOKEN_TTL_SECONDS).toBe(300);
  });

  it("has an ID of its own, and stops working", () => {
    vi.useFakeTimers();
    const [a, b] = [issuer.issue(access), issuer.issue(access)];
    expect(a).not.toBe(b);
    // The sync server allows 30 s for clocks that differ.
    vi.advanceTimersByTime((TOKEN_TTL_SECONDS + 31) * 1000);
    expect(verifier.verify(a)).toEqual({ ok: false, reason: "expired" });
  });
});

describe("telling the sync server that access ended", () => {
  const received: string[] = [];
  let answer: (response: ServerResponse) => void;
  const http = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      received.push(`${request.method} ${request.url}`, body);
      answer(response);
    });
  });
  let web: TokenIssuer;
  beforeAll(async () => {
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;
    web = issuerFromEnv({ ...ENV, SYNC_PUBLIC_URL: `ws://127.0.0.1:${port}` }) as TokenIssuer;
  });
  beforeEach(() => {
    received.length = 0;
    answer = (response) => response.writeHead(204).end();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(() => {
    http.closeAllConnections();
    http.close();
  });

  it("sends a notice it accepts, with nothing in the URL", async () => {
    const grantIds = [randomUUID(), randomUUID()];
    expect(await web.tellEnded({ reason: "changed", grantIds })).toBe(true);
    const [line, body] = received;
    expect(line).toBe("POST /internal/ended-grants");
    const result = verifier.verifyNotice(body as string);
    expect(result).toMatchObject({ ok: true, notice: { grants: grantIds, reason: "changed" } });
    const left = (result.ok ? result.notice.exp : 0) - Date.now() / 1000;
    expect(left).toBeGreaterThan(50);
    expect(left).toBeLessThanOrEqual(60);
  });

  it("sends nothing when nothing ended, and splits a long list to fit", async () => {
    expect(await web.tellEnded({ reason: "removed", grantIds: [] })).toBe(true);
    expect(received).toEqual([]);
    const grantIds = Array.from({ length: 2 * GRANTS_PER_NOTICE + 1 }, () => randomUUID());
    expect(await web.tellEnded({ reason: "removed", grantIds })).toBe(true);
    const bodies = received.filter((_, i) => i % 2 === 1);
    expect(bodies).toHaveLength(3);
    const named = bodies.flatMap((body) => {
      expect(body.length).toBeLessThan(64 * 1024);
      const result = verifier.verifyNotice(body);
      return result.ok ? result.notice.grants : [];
    });
    expect(named.sort()).toEqual(grantIds.sort());
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ["is refused", (response) => response.writeHead(401).end()],
    ["is sent elsewhere", (response) => response.writeHead(307, { location: "/x" }).end()],
    ["gets another server's answer", (response) => response.writeHead(200).end("hello")],
    ["is cut off", (response) => response.destroy()],
  ])("says so when the notice %s, without logging it", async (_, fail) => {
    answer = fail;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const grantIds = [randomUUID()];
    expect(await web.tellEnded({ reason: "removed", grantIds })).toBe(false);
    expect(received).toHaveLength(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls.join()).toContain("missed that access ended");
    expect(warn.mock.calls.join()).not.toContain(received[1]);
  });

  it("gives up after 2 seconds", async () => {
    answer = () => undefined;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const startedAt = performance.now();
    expect(await web.tellEnded({ reason: "removed", grantIds: [randomUUID()] })).toBe(false);
    const took = performance.now() - startedAt;
    expect(took).toBeGreaterThan(1_900);
    expect(took).toBeLessThan(3_000);
  });
});
