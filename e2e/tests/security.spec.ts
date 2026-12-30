import { expect, type Page, test } from "@playwright/test";
import { createRoom } from "../support/room.ts";
import { documentText, editor } from "../support/scratch.ts";
import { signIn } from "../support/sign-in.ts";

const PAGES = ["/", "/join", "/scratch", "/no-such-page", "/scratch?doc=nope"];

/** Everything the browser blocks from now on, on every page this tab opens. */
async function watchViolations(page: Page) {
  const violations: string[] = [];
  await page.exposeFunction("reportViolation", (text: string) => violations.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const { reportViolation } = window as unknown as { reportViolation(text: string): void };
      reportViolation(`${event.effectiveDirective} ${event.blockedURI} on ${location.pathname}`);
    });
  });
  return violations;
}

test("every page has its own nonce, on every script, and is never stored", async ({ request }) => {
  const seen = new Set<string>();
  for (const path of [...PAGES, "/"]) {
    // A policy sent by the browser must not choose the nonce.
    const headers = { "content-security-policy": "script-src 'nonce-chosen'" };
    const response = await request.get(path, { headers });
    const policy = response.headers()["content-security-policy"] ?? "";
    expect(policy, path).not.toMatch(/unsafe-|, /);
    const nonce = policy.match(/script-src 'self' 'nonce-([^']{24})';/)?.[1] ?? "none";
    expect(nonce, path).not.toBe("none");
    seen.add(nonce);

    const html = await response.text();
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scripts.length, path).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag, path).toContain(`nonce="${nonce}"`);
    expect(html).not.toContain("chosen");
    expect(response.headers()["cache-control"], path).toContain("no-store");
  }
  expect(seen.size).toBe(PAGES.length + 1);
});

test("what isn't a page can load and run nothing", async ({ page, request }) => {
  await page.goto("/");
  const script = await page.locator("script[src]").first().getAttribute("src");
  for (const path of [script ?? "", "/api/auth/session", "/api/no-such-route"]) {
    const headers = (await request.get(path)).headers();
    expect(headers["content-security-policy"], path).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(headers["cross-origin-resource-policy"], path).toBe("same-origin");
  }
});

test("injected markup runs nothing", async ({ page }) => {
  const violations = await watchViolations(page);
  // As if the server had forgotten to escape a name.
  await page.route("/", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace("<main", "<script>ran = 'server'</script><main");
    expect(body).toContain("ran =");
    await route.fulfill({ response, body });
  });
  await page.goto("/");
  await page.evaluate(() => {
    const div = document.createElement("div");
    div.innerHTML = `
      <img src="data:," onerror="window.ran = 'handler'">
      <iframe srcdoc="<script>parent.ran = 'frame'</script>"></iframe>
      <a id="link" href="javascript:void(window.ran = 'link')">link</a>
      <style>h1 { display: none }</style>`;
    document.body.append(div);
    const inline = document
      .createRange()
      .createContextualFragment("<script>ran = 'inline'</script>");
    const elsewhere = document.createElement("script");
    elsewhere.src = "https://example.com/x.js";
    document.body.append(inline, elsewhere);
  });
  await page.locator("#link").click();
  await expect(() => {
    for (const directive of [
      "script-src-attr inline",
      "script-src-elem inline",
      "script-src-elem https://example.com",
      "style-src-elem inline",
    ]) {
      expect(violations.join("\n")).toContain(directive);
    }
  }).toPass();
  expect(await page.evaluate(() => (window as { ran?: string }).ran)).toBeUndefined();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("nothing Lockstep does itself is blocked", async ({ page }) => {
  const violations = await watchViolations(page);
  for (const path of PAGES) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();

  await signIn(page);
  const docId = await createRoom(page);
  await page.goto(`/scratch?doc=${docId}`);
  await expect(page.getByText("Synced", { exact: true })).toBeVisible();
  // CodeMirror adds its styles from script.
  await expect(page.locator(".cm-scroller")).toHaveCSS("display", "flex");
  await editor(page).click();
  await page.keyboard.type("const a = 1;");
  await page.keyboard.press("Tab");
  expect(await documentText(page)).toContain("const a = 1;");
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator(".cm-editor")).toHaveCSS("background-color", "rgb(40, 44, 52)");
  await editor(page).press("ControlOrMeta+f");
  await expect(page.locator(".cm-search")).toBeVisible();

  await page.goto("/");
  await page.getByRole("region", { name: "Projects" }).getByRole("link").first().click();
  await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(violations).toEqual([]);
});
