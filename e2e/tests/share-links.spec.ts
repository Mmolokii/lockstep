import { type Browser, expect, type Page, test } from "@playwright/test";
import { createRoom, openRoom, status } from "../support/room.ts";
import { documentText, editor } from "../support/scratch.ts";
import { signIn, visitGitHub } from "../support/sign-in.ts";

const linkField = (page: Page) => page.getByLabel("Copy this link now");
const newPage = async (browser: Browser) => (await browser.newContext()).newPage();

/** From the project's page. Returns the link. */
async function createLink(page: Page, role: "view" | "edit"): Promise<string> {
  await page.getByLabel("People who join can").selectOption(role);
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(linkField(page)).toHaveValue(/\/join#[\w-]{22}$/);
  return linkField(page).inputValue();
}
/** A project with one document. Leaves its owner on the project's page. */
async function createProject(page: Page): Promise<string> {
  const docId = await createRoom(page);
  await editor(page).click();
  await page.keyboard.type("hello");
  await expect(status(page)).toHaveText("Synced");
  await page.goto("/");
  await page.getByRole("link", { name: "Shared document" }).click();
  await expect(page.getByRole("heading", { name: "Share links" })).toBeVisible();
  return docId;
}
const broken = (page: Page) => page.getByText("This link doesn't work");

test("someone signed out opens a viewer link, signs in, joins, and can only read", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const docId = await createProject(page);
  const link = await createLink(page, "view");
  const secret = link.split("#")[1] as string;

  const other = await newPage(browser);
  /** Every address the browser asked a server for. */
  const requested: string[] = [];
  other.on("request", (request) => requested.push(request.url(), request.headers().referer ?? ""));
  await other.goto(link);
  await expect(other.getByText("You've been invited to a project")).toBeVisible();
  await expect(other).toHaveURL(/\/join$/);
  const them = await visitGitHub(other, "approve", undefined, "here");
  await expect(other.getByRole("heading", { name: "Shared document" })).toBeVisible();
  await expect(other.getByText("You'll be a viewer")).toBeVisible();
  // Not a member yet: joining takes a click.
  await page.reload();
  await expect(page.getByText(`(${them.login}), viewer`)).toHaveCount(0);

  await other.getByRole("button", { name: "Join project" }).click();
  await expect(other.getByText("Your role: viewer")).toBeVisible();
  await expect(other.getByRole("heading", { name: "Share links" })).toHaveCount(0);
  expect(requested.join("\n")).not.toContain(secret);
  await page.reload();
  await expect(page.getByText(`(${them.login}), viewer`)).toBeVisible();
  await expect(page.getByText("1 person joined")).toBeVisible();

  await openRoom(other, docId);
  await expect(editor(other)).toHaveAttribute("aria-readonly", "true");
  await editor(other).click();
  await other.keyboard.type("x");
  await openRoom(page, docId);
  await editor(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" there");
  await expect.poll(() => documentText(other)).toBe("hello there");
  expect(await documentText(page)).toBe("hello there");
  // Reopened from this browser's own copy, there's still nothing to save.
  await openRoom(other, docId);
  expect(await documentText(other)).toBe("hello there");
});

test("an editor link lets someone write, until it's revoked", async ({ page, browser }) => {
  await signIn(page);
  const docId = await createProject(page);
  const link = await createLink(page, "edit");
  const other = await newPage(browser);
  await signIn(other);
  await other.goto(link);
  await other.getByRole("button", { name: "Join project" }).click();
  await expect(other.getByText("Your role: editor")).toBeVisible();
  await openRoom(other, docId);
  await editor(other).click();
  await other.keyboard.type("mine ");
  await expect(status(other)).toHaveText("Synced");

  await page.reload();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("This also removes 1 person.")).toBeVisible();
  await page.getByRole("button", { name: "Revoke now" }).click();
  await expect(page.getByText("Link revoked, and 1 person removed")).toBeVisible();
  await expect(page.getByText("Can edit")).toHaveCount(0);

  // The document they still have open.
  await expect(status(other)).toHaveText("Access removed");
  await expect(editor(other)).toHaveAttribute("aria-readonly", "true");
  expect((await other.goto(`/scratch?doc=${docId}`))?.status()).toBe(404);
  await other.goto(link);
  await expect(broken(other)).toBeVisible();
  // Forgotten, so a reload doesn't try it again.
  await other.reload();
  await expect(other.getByText("This link is incomplete")).toBeVisible();
});

test("a second link in the same tab replaces the first, and can raise a role", async ({
  page,
  browser,
}) => {
  await signIn(page);
  await createProject(page);
  const view = await createLink(page, "view");
  await page.reload();
  const edit = await createLink(page, "edit");
  expect(edit).not.toBe(view);

  const other = await newPage(browser);
  await signIn(other);
  await other.goto(view);
  await other.getByRole("button", { name: "Join project" }).click();
  await expect(other.getByText("Your role: viewer")).toBeVisible();

  await other.goto(view);
  await expect(other.getByText("You're already in this project")).toBeVisible();
  // Only the part after the # changes, so the page isn't loaded again.
  await other.evaluate((hash) => {
    location.hash = hash;
  }, new URL(edit).hash);
  await other.getByRole("button", { name: "Become an editor" }).click();
  await expect(other.getByText("Your role: editor")).toBeVisible();
});

test("a link that was cut off says so", async ({ page }) => {
  await page.goto("/join#abc");
  await expect(page.getByText("This link is incomplete")).toBeVisible();
});
