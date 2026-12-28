import { randomInt, randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { editor } from "../support/scratch.ts";

// The real app and a real Postgres. GitHub's page is answered here, and its
// API by apps/web/src/testing/fake-github.ts inside the server.

type Answer = "approve" | "deny";

/** Goes to GitHub as a new person, and comes back with their answer. */
async function visitGitHub(page: Page, answer: Answer) {
  const id = randomInt(1, 2 ** 31);
  const profile = { id, login: `user-${id}`, name: `User ${id}` };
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
  await page.route("https://github.com/login/oauth/authorize?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${callback(route.request().url()).replaceAll("&", "&amp;")}">Continue</a>`,
    }),
  );

  await page.goto("/");
  await signInButton(page).click();
  if (!webkit) await page.getByRole("link", { name: "Continue" }).click();
  return profile;
}

const signInButton = (page: Page) => page.getByRole("button", { name: "Sign in with GitHub" });
const signOutButton = (page: Page) => page.getByRole("button", { name: "Sign out", exact: true });

async function signIn(page: Page) {
  const profile = await visitGitHub(page, "approve");
  await expect(page.getByText(`Signed in as ${profile.name} (${profile.login})`)).toBeVisible();
}

const roomCopies = (page: Page) =>
  page.evaluate(
    async () =>
      (await indexedDB.databases()).filter((d) => d.name?.startsWith("lockstep:room:")).length,
  );

async function writeInRoom(page: Page, status: string | RegExp) {
  await page.goto(`/scratch?doc=${randomUUID()}`);
  await expect(editor(page)).toBeVisible();
  await editor(page).click();
  await page.keyboard.type("shared text");
  await expect(editor(page)).toContainText("shared text");
  await expect(page.getByRole("status")).toHaveText(status);
}

test("signs in with GitHub, stays signed in, and signs out", async ({ page, context }) => {
  await signIn(page);
  const cookie = (await context.cookies()).find((c) => c.name.endsWith("session_token"));
  // `Secure` needs HTTPS: apps/web/src/lib/auth.integration.test.ts checks it.
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  await page.reload();
  await expect(signOutButton(page)).toBeVisible();

  await signOutButton(page).click();
  await expect(signInButton(page)).toBeVisible();
  await page.reload();
  await expect(signInButton(page)).toBeVisible();
  // The cookie alone is worth nothing now.
  await context.addCookies(cookie ? [cookie] : []);
  await page.reload();
  await expect(signInButton(page)).toBeVisible();
});

test("says so when the person refuses on GitHub", async ({ page }) => {
  await visitGitHub(page, "deny");
  await expect(page.getByText("Signing in didn't work")).toBeVisible();
  await expect(signInButton(page)).toBeEnabled();
});

test("signing out deletes shared documents, even one open in another tab", async ({
  page,
  context,
}) => {
  await signIn(page);
  await writeInRoom(page, "Synced");
  const other = await context.newPage();
  await writeInRoom(other, "Synced");
  await page.goto("/");
  expect(await roomCopies(page)).toBe(2);

  await signOutButton(page).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(signInButton(other)).toBeVisible();
  expect(await roomCopies(page)).toBe(0);
});

test("warns before deleting edits the server doesn't have", async ({ page }) => {
  await signIn(page);
  // The sync server is out of reach.
  await page.routeWebSocket(/./, (socket) => socket.close());
  await writeInRoom(page, /^(?!Synced)/);
  await page.goto("/");

  await signOutButton(page).click();
  const warning = page.getByRole("alertdialog");
  await expect(warning).toContainText("1 document has edits that may not be saved yet");
  await warning.getByRole("button", { name: "Stay signed in" }).click();
  await page.reload();
  await expect(signOutButton(page)).toBeVisible();
  expect(await roomCopies(page)).toBe(1);

  await signOutButton(page).click();
  await page.getByRole("button", { name: "Sign out anyway" }).click();
  await expect(signInButton(page)).toBeVisible();
  expect(await roomCopies(page)).toBe(0);
});
