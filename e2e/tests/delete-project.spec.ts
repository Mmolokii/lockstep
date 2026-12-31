import { expect, test } from "@playwright/test";
import { together } from "../support/members.ts";
import { status } from "../support/room.ts";
import { documentText, editor } from "../support/scratch.ts";

test("deleting a project ends what others have open, for good", async ({ page, browser }) => {
  const { docId, link, other, projectUrl } = await together(page, browser);
  await page.getByRole("button", { name: "Delete this project" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete project" });
  await expect(dialog).toContainText(
    "This deletes 1 document, for you and 1 other person. It can't be undone.",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Delete this project" }).click();
  await dialog.getByRole("button", { name: "Delete for good" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText("No projects yet")).toBeVisible();

  // What's on their screen stays there, but nothing more can be saved.
  await expect(status(other)).toHaveText("Room not found");
  await expect(editor(other)).toHaveAttribute("aria-readonly", "true");
  expect(await documentText(other)).toBe("mine ");

  for (const person of [page, other]) {
    expect((await person.goto(projectUrl))?.status()).toBe(404);
    expect((await person.goto(`/scratch?doc=${docId}`))?.status()).toBe(404);
    await person.goto(link);
    await expect(person.getByText("This link doesn't work")).toBeVisible();
  }
});

test("only an owner is offered to delete a project", async ({ page, browser }) => {
  const { other, projectUrl } = await together(page, browser);
  await expect(page.getByRole("heading", { name: "Delete project" })).toBeVisible();
  await other.goto(projectUrl);
  await expect(other.getByText("Your role: editor")).toBeVisible();
  await expect(other.getByText(/delete/i)).toHaveCount(0);
});
