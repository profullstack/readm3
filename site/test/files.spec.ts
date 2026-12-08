import { test, expect, type BrowserContext, type Page } from "@playwright/test";

const origin = process.env.READM3_TEST_URL || `http://127.0.0.1:${process.env.READM3_TEST_PORT || 4318}`;
const mailOrigin = `http://127.0.0.1:${Number(new URL(origin).port) + 1}`;
async function register(context: BrowserContext) {
  const email = `files-${crypto.randomUUID().slice(0, 12)}@example.com`;
  expect((await context.request.post(`${origin}/api/auth/email`, { headers: { origin }, data: { email } })).ok()).toBe(true);
  const mail = await (await context.request.get(`${mailOrigin}/test/mail?email=${encodeURIComponent(email)}`)).json();
  const token = new URLSearchParams(new URL(mail[0].url).hash.slice(1)).get("verify");
  expect((await context.request.post(`${origin}/api/auth/verify`, { headers: { origin }, data: { token } })).ok()).toBe(true);
}
async function setPassphrase(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Encrypt your synced files" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Sync passphrase").fill("correct horse battery staple");
  await dialog.getByLabel("Type it again").fill("correct horse battery staple");
  await dialog.getByRole("button", { name: "Encrypt and sync" }).click();
  await expect(dialog).toBeHidden();
}
const item = (page: Page, name: string) => page.locator(".fb-item").filter({ has: page.locator(".fb-name", { hasText: new RegExp(`^${name.replace(/\./g, "\\.")}$`) }) });
/** Fills the page's own question dialog (not window.prompt, which the desktop app lacks). */
async function answer(page: Page, title: string, value: string) {
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.locator("input").fill(value);
  await dialog.locator("button.primary-action").click();
  await expect(dialog).toBeHidden();
}
async function menu(page: Page, name: string, action: string) {
  await item(page, name).hover();
  await item(page, name).locator(".fb-more").click();
  await page.locator(".fb-menu").getByRole("menuitem", { name: action }).click();
}

test("signed out, the Files browser keeps files on this device and offers 5 GB free", async ({ page }) => {
  await page.goto("/files");
  await expect(page).toHaveURL(/\/viewer$/);
  await expect(page.locator("#files-browser")).toBeVisible();
  await expect(page.locator(".fb-storage")).toContainText("5 GB free");
  await expect(page.locator(".fb-storage")).toContainText("end-to-end encrypted");
  await page.keyboard.press("Escape");
  await expect(page.locator("#files-browser")).toBeHidden();
  await expect(page.locator(".document-pane")).toBeVisible();
});

test("files are uploaded into folders, moved by drag and drop, and readable by others only once ticked", async ({ page, context, browser }) => {
  await register(context);
  await page.goto("/viewer");
  await setPassphrase(page);
  await page.locator("#files-browser-toggle").click();
  await expect(page.locator(".fb-storage")).toContainText("of 5 GB free");
  await expect(page.locator(".fb-storage")).toContainText("c0mpute storage network");

  await page.getByRole("button", { name: "New folder" }).click();
  await answer(page, "New folder", "docs");
  await item(page, "docs").locator(".fb-open").click();
  await expect(page.locator(".fb-crumb[aria-current=page]")).toHaveText("docs");
  await page.locator(".fb-input-files").setInputFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Launch notes\n\nPublic soon.") }]);
  await expect(item(page, "notes.md")).toBeVisible();
  // Still in the browser: uploading does not jump to the editor.
  await expect(page.locator("#files-browser")).toBeVisible();

  // Back to the top, add a file there, and drag it into the folder.
  await page.locator(".fb-crumb", { hasText: "My files" }).click();
  await page.locator(".fb-input-files").setInputFiles([{ name: "todo.md", mimeType: "text/markdown", buffer: Buffer.from("- [ ] ship") }]);
  await expect(item(page, "todo.md")).toBeVisible();
  await item(page, "todo.md").dragTo(item(page, "docs"));
  await expect(item(page, "todo.md")).toHaveCount(0);
  await expect(item(page, "docs").locator(".fb-meta")).toHaveText("2 files");

  // Private by default: nothing is readable until the box is ticked.
  expect((await (await page.request.get("/api/v1/public")).json()).links).toEqual([]);
  await menu(page, "docs", "Make world readable…");
  const dialog = page.getByRole("dialog", { name: "Share docs" });
  await expect(dialog).toContainText("end-to-end encrypted");
  await dialog.getByLabel(/Make world readable/).check();
  const url = await dialog.locator(".copy-value input").inputValue();
  expect(url).toMatch(/\/f\/[A-Za-z0-9_-]{16}$/);
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await expect(item(page, "docs").locator(".fb-public")).toBeVisible();

  const stranger = await browser.newContext();
  const visitor = await stranger.newPage();
  await visitor.goto(url);
  await expect(visitor.locator("h1")).toHaveText("docs");
  await expect(visitor.locator(".pf-row", { hasText: "notes.md" })).toBeVisible();
  await expect(visitor.locator(".pf-row", { hasText: "todo.md" })).toBeVisible();
  await visitor.locator(".pf-row", { hasText: "notes.md" }).click();
  await expect(visitor.locator(".pf-preview")).toContainText("Launch notes");
  expect(await (await stranger.request.get(`${url}/notes.md?raw`)).text()).toBe("# Launch notes\n\nPublic soon.");

  // A rename inside the readable folder follows to the public copy.
  await item(page, "docs").locator(".fb-open").click();
  await menu(page, "notes.md", "Rename");
  await answer(page, "Rename notes.md", "plan.md");
  await expect(item(page, "plan.md")).toBeVisible();
  await expect.poll(async () => (await stranger.request.get(`${url}/plan.md?raw`)).status(), { timeout: 15_000 }).toBe(200);
  expect((await stranger.request.get(`${url}/notes.md?raw`)).status()).toBe(404);

  // Unticking deletes the readable copy.
  await page.locator(".fb-crumb", { hasText: "My files" }).click();
  await menu(page, "docs", "World readable… ✓");
  await page.getByRole("dialog", { name: "Share docs" }).getByLabel(/Make world readable/).uncheck();
  await expect.poll(async () => (await stranger.request.get(url)).status()).toBe(404);
  await stranger.close();
});
