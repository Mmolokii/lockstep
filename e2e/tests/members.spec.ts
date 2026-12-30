import { expect, test } from "@playwright/test";
import { newPage, together } from "../support/members.ts";
import { openRoom, status } from "../support/room.ts";
import { documentText, editor } from "../support/scratch.ts";
import { signIn } from "../support/sign-in.ts";

test("a role change reaches an open document, both ways", async ({ page, browser }) => {
  const { docId, other, row } = await together(page, browser);
  const save = async (role: string) => {
    await row.getByRole("combobox").selectOption(role);
    await row.getByRole("button", { name: "Save role" }).click();
    await expect(page.getByText(`role is now ${role}.`)).toBeVisible();
  };
  await save("viewer");
  await expect(editor(other)).toHaveAttribute("aria-readonly", "true");
  await editor(other).click();
  await other.keyboard.type("ignored");
  await save("editor");
  await expect(editor(other)).not.toHaveAttribute("aria-readonly", "true");
  await editor(other).click();
  await other.keyboard.press("End");
  await other.keyboard.type("again");
  await expect(status(other)).toHaveText("Synced");
  await openRoom(page, docId);
  expect(await documentText(page)).toBe("mine again");
});

test("removing someone ends what they have open, until an owner lets them back in", async ({
  page,
  browser,
}) => {
  const { docId, link, other, row } = await together(page, browser);
  await row.getByRole("button", { name: /^Remove/ }).click();
  await expect(row.getByLabel("Also revoke the link they joined by")).not.toBeChecked();
  await row.getByRole("button", { name: "Remove now" }).click();
  await expect(page.getByText(/removed\.$/)).toBeVisible();
  await expect(status(other)).toHaveText("Access removed");
  await expect(editor(other)).toHaveAttribute("aria-readonly", "true");
  expect(await documentText(other)).toBe("mine ");

  await other.goto(link);
  await expect(other.getByText("This link doesn't work")).toBeVisible();
  await page.getByRole("button", { name: /join again$/ }).click();
  await expect(page.getByText("can join by a link again.")).toBeVisible();
  await other.goto(link);
  await other.getByRole("button", { name: "Join project" }).click();
  await expect(other.getByText("Your role: editor")).toBeVisible();
  await openRoom(other, docId);
});

test("removing someone can revoke their link too", async ({ page, browser }) => {
  const { other, row, link } = await together(page, browser);
  await row.getByRole("button", { name: /^Remove/ }).click();
  await row.getByLabel("Also revoke the link they joined by").check();
  await row.getByRole("button", { name: "Remove now" }).click();
  await expect(page.getByText("removed, and the link revoked.")).toBeVisible();
  await expect(page.getByText("Can edit")).toHaveCount(0);
  const third = await newPage(browser);
  await signIn(third);
  await third.goto(link);
  await expect(third.getByText("This link doesn't work")).toBeVisible();
  await expect(status(other)).toHaveText("Access removed");
});

test("people can leave, but not the last owner", async ({ page, browser }) => {
  const { other, row, projectUrl } = await together(page, browser);
  await page.getByRole("button", { name: "Leave project" }).click();
  await page.getByRole("button", { name: "Leave now" }).click();
  await expect(page.getByRole("alert").first()).toContainText("A project needs an owner");

  await other.goto(projectUrl);
  // Only an owner sees how to manage the others.
  await expect(other.getByRole("combobox")).toHaveCount(0);
  await expect(other.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  await other.getByRole("button", { name: "Leave project" }).click();
  await other.getByRole("button", { name: "Leave now" }).click();
  await expect(other).toHaveURL(/\/$/);
  await expect(other.getByRole("link", { name: "Shared document" })).toHaveCount(0);
  await page.reload();
  await expect(row).toHaveCount(0);
});
