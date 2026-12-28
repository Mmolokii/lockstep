import { randomUUID } from "node:crypto";
import { type Browser, expect, test } from "@playwright/test";
import { createRoom, openRoom, status } from "../support/room.ts";
import { editor, openScratch, typeAndPersist } from "../support/scratch.ts";
import { signIn, signInButton } from "../support/sign-in.ts";

// Two browser contexts are two separate profiles: no shared IndexedDB, no
// BroadcastChannel. Whatever reaches the other side went through the sync server.
// Here one person uses both, because nobody can be invited yet (#76).
// apps/web/src/lib/rooms.integration.test.ts has two people, in every role.

async function twoBrowsers(browser: Browser) {
  const [a, b] = [
    await (await browser.newContext()).newPage(),
    await (await browser.newContext()).newPage(),
  ];
  await signIn(b, await signIn(a));
  return { a, b, docId: await createRoom(a) };
}

test("two browsers edit one document through the sync server", async ({ browser }) => {
  const { a, b, docId } = await twoBrowsers(browser);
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
  const { a, b, docId } = await twoBrowsers(browser);
  await editor(a).click();
  await a.keyboard.type("written before B arrived");
  await expect(status(a)).toHaveText("Synced");

  await openRoom(b, docId);
  await expect(editor(b)).toContainText("written before B arrived");
});

test("New shared document makes a project, and the document can be found there", async ({
  page,
}) => {
  await signIn(page);
  const docId = await createRoom(page);
  await expect(status(page)).toHaveText("Synced");
  await expect(page.getByRole("button", { name: "New shared document" })).toHaveCount(0);

  await page.goto("/");
  await page.getByRole("link", { name: "Shared document" }).click();
  await page.getByRole("link", { name: "Document 1" }).click();
  await expect(page).toHaveURL(new RegExp(`doc=${docId}$`));
  await expect(status(page)).toHaveText("Synced");
});

test("sharing needs a sign-in, and /scratch alone doesn't", async ({ page }) => {
  await openScratch(page);
  await expect(page.getByRole("button", { name: "New shared document" })).toHaveCount(0);
  await page.getByRole("link", { name: "Sign in to share a document" }).click();
  await expect(signInButton(page)).toBeVisible();
});

test("a document's link opens nothing for anyone who isn't in its project", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const docId = await createRoom(page);
  const other = await (await browser.newContext()).newPage();
  await other.goto(`/scratch?doc=${docId}`);
  await expect(signInButton(other)).toBeVisible();
  await signIn(other);
  for (const id of [docId, randomUUID()]) {
    expect((await other.goto(`/scratch?doc=${id}`))?.status()).toBe(404);
    const answer = await other.evaluate(async (id) => {
      const response = await fetch(`/api/rooms/${id}/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return `${response.status} ${await response.text()}`;
    }, id);
    expect(answer).toBe('404 {"error":"not found"}');
  }
});

for (const [who, message] of [
  ["signed out", "Signed out: reload to sign in"],
  ["signed in as someone without access", "Access removed"],
] as const) {
  test(`reconnecting while ${who} says so, and keeps the text`, async ({ page, context }) => {
    await signIn(page);
    await createRoom(page);
    await expect(status(page)).toHaveText("Synced");
    await context.clearCookies();
    if (message === "Access removed") await signIn(await context.newPage());

    // Drops the connection, as the hourly check does, with an edit the server hasn't seen.
    await context.setOffline(true);
    await expect(status(page)).toHaveText(/^Offline/);
    await editor(page).click();
    await page.keyboard.type("typed offline");
    await context.setOffline(false);
    await expect(status(page)).toHaveText(message);
    await expect(editor(page)).toContainText("typed offline");
  });
}

test("a malformed doc ID is a 404, not a room", async ({ page }) => {
  const res = await page.goto("/scratch?doc=not-a-uuid");
  expect(res?.status()).toBe(404);
});

test("a room never picks up the browser's private /scratch text", async ({ page }) => {
  await signIn(page);
  await openScratch(page);
  // Stored in IndexedDB before leaving, so a shared store would surely show it.
  await typeAndPersist(page, "private scratch text");

  await createRoom(page);
  await expect(status(page)).toHaveText("Synced");
  await expect(editor(page)).not.toContainText("private scratch text");
});
