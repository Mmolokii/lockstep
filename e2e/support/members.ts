import { type Browser, expect, type Page } from "@playwright/test";
import { createRoom, openRoom, status } from "./room.ts";
import { editor } from "./scratch.ts";
import { signIn } from "./sign-in.ts";

export const newPage = async (browser: Browser) => (await browser.newContext()).newPage();

/** An owner on their project's page, and an editor who joined by link and has its document open. */
export async function together(page: Page, browser: Browser) {
  await signIn(page);
  const docId = await createRoom(page);
  await expect(status(page)).toHaveText("Synced");
  await page.goto("/");
  await page.getByRole("link", { name: "Shared document" }).click();
  await page.getByLabel("People who join can").selectOption("edit");
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(page.getByLabel("Copy this link now")).toHaveValue(/\/join#[\w-]{22}$/);
  const link = await page.getByLabel("Copy this link now").inputValue();

  const other = await newPage(browser);
  const { login } = await signIn(other);
  await other.goto(link);
  await other.getByRole("button", { name: "Join project" }).click();
  await expect(other.getByText("Your role: editor")).toBeVisible();
  const projectUrl = other.url();
  await openRoom(other, docId);
  await editor(other).click();
  await other.keyboard.type("mine ");
  await expect(status(other)).toHaveText("Synced");
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: `(${login})` });
  await expect(row).toContainText("editor");
  return { docId, link, other, row, projectUrl };
}
