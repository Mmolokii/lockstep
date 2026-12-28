/**
 * GitHub's side of signing in, for tests: importing this answers the server's
 * requests to GitHub instead of sending them. The e2e suite loads it into
 * `next start` with `node --import`. Nothing in the app imports it.
 *
 * The "code" from the sign-in page is a profile as base64url JSON, so each
 * test chooses who signs in.
 */
export interface FakeProfile {
  id: number;
  login: string;
  name: string | null;
}

/** If this ever turns up in the database or a log, a token was kept. */
export const FAKE_TOKEN_PREFIX = "gho_fake_";

export const codeFor = (profile: FakeProfile) =>
  Buffer.from(JSON.stringify(profile)).toString("base64url");

const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { hostname, pathname } = new URL(request.url);
  if (hostname === "github.com" && pathname === "/login/oauth/access_token") {
    const code = new URLSearchParams(await request.text()).get("code");
    // GitHub answers 200 even when it refuses a code.
    if (code === "refused") return Response.json({ error: "bad_verification_code" });
    return Response.json({
      access_token: `${FAKE_TOKEN_PREFIX}${code}`,
      token_type: "bearer",
      scope: "",
    });
  }
  if (hostname === "api.github.com") {
    if (pathname !== "/user") return new Response(null, { status: 404 });
    const token = request.headers.get("authorization")?.replace(`Bearer ${FAKE_TOKEN_PREFIX}`, "");
    const profile = JSON.parse(Buffer.from(token ?? "", "base64url").toString()) as FakeProfile;
    return Response.json({
      ...profile,
      email: "public@example.com",
      avatar_url: `https://avatars.githubusercontent.com/u/${profile.id}`,
    });
  }
  return real(input, init);
};
