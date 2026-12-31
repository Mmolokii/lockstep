import { expect, test } from "@playwright/test";
import { together } from "../support/members.ts";

test("owners can read who did what in a project, and nobody else can", async ({
  page,
  browser,
}) => {
  const { link, other, row, projectUrl } = await together(page, browser);
  await row.getByRole("combobox").selectOption("viewer");
  await row.getByRole("button", { name: "Save role" }).click();
  await expect(page.getByRole("status")).toContainText("role is now viewer");

  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Audit log of /);
  const entries = page.getByRole("main").getByRole("listitem");
  await expect(entries).toHaveText([
    /UTC.+ changed .+'s role from editor to viewer$/,
    /UTC.+ joined as editor by link [0-9a-f]{8}$/,
    /UTC.+ created link [0-9a-f]{8}, for editors$/,
    /UTC.+ created the project$/,
  ]);
  const secret = link.split("#")[1] as string;
  expect(secret).toHaveLength(22);
  expect(await page.content()).not.toContain(secret);

  await other.goto(projectUrl);
  await expect(other.getByText("Your role: viewer")).toBeVisible();
  await expect(other.getByRole("link", { name: "Audit log" })).toHaveCount(0);
  expect((await other.goto(`${projectUrl}/audit`))?.status()).toBe(404);
});

test("a long audit log comes in pages", async ({ page, browser }) => {
  const { projectUrl } = await together(page, browser);
  const id = projectUrl.split("/").at(-1);
  // Several kinds of change, because each has its own limit per minute.
  const made = await page.evaluate(async (projectId) => {
    const send = (method: string, path: string, body: unknown) =>
      fetch(`/api/projects/${projectId}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    let count = 0;
    for (let i = 0; i < 16; i++) {
      const link = await send("POST", "/links", { role: "viewer", expiresInDays: null });
      const { id } = (await link.json()) as { id: string };
      const answers = [
        link,
        await send("PATCH", "", { name: `Name ${i}` }),
        await send("DELETE", `/links/${id}`, {}),
      ];
      count += answers.filter((answer) => answer.ok).length;
    }
    return count;
  }, id);
  expect(made).toBe(48);

  // With the three from before: 51, one more than fits.
  await page.goto(`${projectUrl}/audit`);
  const entries = page.getByRole("main").getByRole("listitem");
  await expect(entries).toHaveCount(50);
  await page.getByRole("link", { name: "Older" }).click();
  await expect(entries).toHaveCount(1);
  await expect(entries).toHaveText(/ created the project$/);
  await expect(page.getByRole("link", { name: "Older" })).toHaveCount(0);
  await page.getByRole("link", { name: "Newest" }).click();
  await expect(entries).toHaveCount(50);
});
