import type { Server } from "../lib/server.ts";
import { codeFor, type FakeProfile } from "./fake-github.ts";

/** Signs in through the real handlers and a fake GitHub, and returns the cookies. */
export async function signInAs(server: Server, profile: FakeProfile): Promise<string> {
  const url = (path: string) => `${server.origin}/api/auth/${path}`;
  // Sign-in is limited per address.
  const address = { "x-forwarded-for": `198.18.0.${profile.id % 256}` };
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
  const started = await server.auth.handle(
    new Request(url("sign-in/social"), {
      method: "POST",
      headers: { ...address, "content-type": "application/json", origin: server.origin },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    }),
  );
  const state = new URL(((await started.json()) as { url: string }).url).searchParams.get("state");
  const query = new URLSearchParams({ code: codeFor(profile), state: state ?? "" });
  const finished = await server.auth.handle(
    new Request(url(`callback/github?${query}`), {
      headers: { ...address, cookie: cookies(started) },
    }),
  );
  if (finished.headers.get("location") !== "/") throw new Error("signing in failed");
  return cookies(finished);
}
