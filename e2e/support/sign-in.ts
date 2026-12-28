import { randomInt } from "node:crypto";
import { expect, type Page } from "@playwright/test";

// The real app and a real Postgres. GitHub's page is answered here, and its
// API by apps/web/src/testing/fake-github.ts inside the server.

type Answer = "approve" | "deny";

type Profile = ReturnType<typeof newPerson>;
function newPerson() {
  const id = randomInt(1, 2 ** 31);
  return { id, login: `user-${id}`, name: `User ${id}` };
}

/**
 * Goes to GitHub, as a new person unless told who, and comes back with their
 * answer. Starts on the home page, or on the page that's open with `from: "here"`.
 */
export async function visitGitHub(
  page: Page,
  answer: Answer,
  profile = newPerson(),
  from: "home" | "here" = "home",
) {
  /** Where GitHub sends the browser afterwards. */
  const callback = (authorizeUrl: string) => {
    const asked = new URL(authorizeUrl).searchParams;
    const back = new URL(asked.get("redirect_uri") ?? "");
    back.searchParams.set("state", asked.get("state") ?? "");
    if (answer === "deny") back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", Buffer.from(JSON.stringify(profile)).toString("base64url"));
    return back.href;
  };

  // Playwright 1.65.1's WebKit driver crashes ("Assertion error") when a redirect
  // from another site meets Cross-Origin-Opener-Policy, whatever the app does. So
  // WebKit goes straight to the callback, and only the others leave the site.
  const webkit = page.context().browser()?.browserType().name() === "webkit";
  // Sign-in is limited per address, and these tests share one.
  const address = `198.18.${randomInt(256)}.${randomInt(256)}`;
  await page.route("**/api/auth/sign-in/social", async (route) => {
    const headers = { ...route.request().headers(), "x-forwarded-for": address };
    if (!webkit) return route.continue({ headers });
    const response = await route.fetch({ headers });
    const body = (await response.json()) as { url: string };
    return route.fulfill({ response, json: { ...body, url: callback(body.url) } });
  });
  await page.route("**/api/auth/callback/github?*", (route) =>
    route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": address } }),
  );
  await page.route("https://github.com/login/oauth/authorize?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${callback(route.request().url()).replaceAll("&", "&amp;")}">Continue</a>`,
    }),
  );

  if (from === "home") await page.goto("/");
  await signInButton(page).click();
  if (!webkit) await page.getByRole("link", { name: "Continue" }).click();
  return profile;
}

export const signInButton = (page: Page) =>
  page.getByRole("button", { name: "Sign in with GitHub" });
export const signOutButton = (page: Page) =>
  page.getByRole("button", { name: "Sign out", exact: true });

export async function signIn(page: Page, as?: Profile) {
  const profile = await visitGitHub(page, "approve", as);
  await expect(page.getByText(`Signed in as ${profile.name} (${profile.login})`)).toBeVisible();
  return profile;
}
