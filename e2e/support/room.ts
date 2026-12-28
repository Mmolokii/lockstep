import { expect, type Page } from "@playwright/test";
import { editor } from "./scratch.ts";

export const status = (page: Page) => page.getByRole("status");

/** Creates a shared document and opens it. The person must be signed in. Returns its ID. */
export async function createRoom(page: Page): Promise<string> {
  await page.goto("/scratch");
  await page.getByRole("button", { name: "New shared document" }).click();
  await expect(page).toHaveURL(/\/scratch\?doc=[0-9a-f-]{36}$/);
  await expect(editor(page)).toBeVisible();
  return new URL(page.url()).searchParams.get("doc") as string;
}

export async function openRoom(page: Page, docId: string) {
  await page.goto(`/scratch?doc=${docId}`);
  await expect(editor(page)).toBeVisible();
  await expect(status(page)).toHaveText("Synced");
}
