import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signIn, signInButton } from "../support/sign-in.ts";

test("creates, renames, lists and opens a project", async ({ page }) => {
  const { name, login } = await signIn(page);
  await expect(page.getByText("No projects yet")).toBeVisible();
  await page.getByLabel("New project").fill("My <b>notes</b>");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("My <b>notes</b>");
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("listitem")).toContainText(`${name} (${login}), owner (you)`);

  await page.getByLabel("Project name").fill("Renamed");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Renamed");

  await page.getByRole("link", { name: "All projects" }).click();
  await page.getByRole("link", { name: "Renamed" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Renamed");
});

test("a form can't be sent before the page is ready, which would put the name in the URL", async ({
  page,
}) => {
  await signIn(page);
  await page.route("**/_next/static/chunks/**", (route) => route.abort());
  await page.reload();
  await expect(page.getByRole("button", { name: "Create" })).toBeDisabled();
  await page.getByLabel("New project").fill("Private plans");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/$/);
});

test("a project doesn't exist for anyone who isn't in it", async ({ page, browser }) => {
  await signIn(page);
  await page.getByLabel("New project").fill("Private plans");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Private plans");
  const url = page.url();

  const other = await (await browser.newContext()).newPage();
  // Signed out: sent to sign in, whatever the ID.
  await other.goto(url);
  await expect(signInButton(other)).toBeVisible();

  await signIn(other);
  await expect(other.getByText("No projects yet")).toBeVisible();
  const theirs = await other.goto(url);
  expect(theirs?.status()).toBe(404);
  await expect(other.getByText("Private plans")).toHaveCount(0);
  const missing = await other.goto(`/projects/${randomUUID()}`);
  expect(missing?.status()).toBe(404);
});
