import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { editor, openScratch, typeAndPersist } from "../support/scratch.ts";

// Two browser contexts are two separate profiles: no shared IndexedDB, no
// BroadcastChannel. Whatever reaches the other side went through the sync server.

async function openRoom(page: Page, docId: string) {
  await page.goto(`/scratch?doc=${docId}`);
  await expect(editor(page)).toBeVisible();
  await expect(status(page)).toHaveText("Synced");
}

const status = (page: Page) => page.getByRole("status");

test("two browsers edit one document through the sync server", async ({ browser }) => {
  const docId = randomUUID();
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await openRoom(a, docId);
  await openRoom(b, docId);

  await editor(a).click();
  await a.keyboard.type("from browser A");
  await expect(editor(b)).toContainText("from browser A");
  await expect(status(a)).toHaveText("Synced");

  await editor(b).click();
  await b.keyboard.press("ControlOrMeta+End");
  await b.keyboard.type(" and browser B");
  await expect(editor(a)).toContainText("from browser A and browser B");

  // Deletes need the ping fence before "Synced" (ADR 0017); the other side sees them.
  await editor(a).click();
  await a.keyboard.press("ControlOrMeta+End");
  for (let i = 0; i < " and browser B".length; i++) await a.keyboard.press("Backspace");
  await expect(editor(b)).toHaveText("from browser A");
  await expect(status(a)).toHaveText("Synced");
  await expect(status(b)).toHaveText("Synced");
});

test("a browser that joins later gets the document from the server", async ({ browser }) => {
  const docId = randomUUID();
  const a = await (await browser.newContext()).newPage();
  await openRoom(a, docId);
  await editor(a).click();
  await a.keyboard.type("written before B arrived");
  await expect(status(a)).toHaveText("Synced");

  const b = await (await browser.newContext()).newPage();
  await openRoom(b, docId);
  await expect(editor(b)).toContainText("written before B arrived");
});

test("New shared document opens a fresh room", async ({ page }) => {
  await page.goto("/scratch");
  await page.getByRole("button", { name: "New shared document" }).click();
  await expect(page).toHaveURL(/\/scratch\?doc=[0-9a-f-]{36}$/);
  await expect(status(page)).toHaveText("Synced");
  await expect(page.getByRole("button", { name: "New shared document" })).toHaveCount(0);
});

test("a malformed doc ID is a 404, not a room", async ({ page }) => {
  const res = await page.goto("/scratch?doc=not-a-uuid");
  expect(res?.status()).toBe(404);
});

test("a room never picks up the browser's private /scratch text", async ({ page }) => {
  await openScratch(page);
  // Stored in IndexedDB before leaving, so a shared store would surely show it.
  await typeAndPersist(page, "private scratch text");

  await openRoom(page, randomUUID());
  await expect(editor(page)).not.toContainText("private scratch text");
});
