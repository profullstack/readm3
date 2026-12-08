// The readm3 folder end to end: the real desktop app (Electron, headless) against a local test server.
//   bun run site:build && PORT=4401 READM3_DB=:memory: bun site/test/account-server.ts &
//   (cd desktop && bun install && node node_modules/electron/install.js)
//   node desktop/test/folder.e2e.mjs        # READM3_TEST_URL to use another server
// Not in CI: it needs the Electron binary and a second (Chromium) device, and takes about two minutes.
import { _electron, chromium } from "@playwright/test";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const origin = process.env.READM3_TEST_URL || "http://127.0.0.1:4401";
const mailOrigin = `http://127.0.0.1:${Number(new URL(origin).port) + 1}`;
const scratch = mkdtempSync(join(process.env.SCRATCH || tmpdir(), "readm3-folder-"));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
const folder = join(home, "readm3");
const email = `mirror-${Date.now()}@example.com`;
const PASS = "correct horse battery staple";
const step = (text) => console.log(`- ${text}`);
async function poll(what, check, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    let value;
    try { value = await check(); } catch (error) { value = undefined; }
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
async function signIn(page) {
  let sent = 0;
  // One sign-in email per address a minute: a second device waits it out.
  for (let i = 0; i < 20; i++) {
    sent = await page.evaluate(async (email) => (await fetch("/api/auth/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) })).status, email);
    if (sent !== 429) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (sent !== 200) throw new Error(`email ${sent}`);
  const mail = await (await fetch(`${mailOrigin}/test/mail?email=${encodeURIComponent(email)}`)).json();
  const token = new URLSearchParams(new URL(mail.at(-1).url).hash.slice(1)).get("verify");
  const ok = await page.evaluate(async (token) => (await fetch("/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) })).status, token);
  if (ok !== 200) throw new Error(`verify ${ok}`);
}

const app = await _electron.launch({
  executablePath: join(repo, "desktop/node_modules/electron/dist/electron"),
  args: [join(repo, "desktop"), "--ozone-platform=headless", `--user-data-dir=${join(scratch, "profile")}`, "--no-sandbox"],
  env: { ...process.env, HOME: home, READM3_URL: origin, XDG_CONFIG_HOME: join(home, ".config") },
});
let browser;
try {
  const page = await app.firstWindow();
  await page.waitForURL(/\/viewer/);
  await page.waitForSelector("#files-browser-toggle");
  step("desktop window loaded the editor");
  await signIn(page);
  await page.evaluate(() => location.reload()).catch(() => {});
  const create = page.getByRole("dialog", { name: "Encrypt your synced files" });
  await create.waitFor({ timeout: 60_000 });
  await create.getByLabel("Sync passphrase").fill(PASS);
  await create.getByLabel("Type it again").fill(PASS);
  await create.getByRole("button", { name: "Encrypt and sync" }).click();
  await poll("first sync done", async () => (await page.locator("#sync-note").textContent())?.startsWith("Synced"), 60_000);
  step("signed in, sync passphrase set, first sync done");

  await page.click("#files-browser-toggle");
  await page.waitForSelector(".fb-folder-toggle");
  // Files the account has that are not on this computer (uploaded, not opened from disk).
  await page.locator(".fb-input-files").setInputFiles([
    { name: "plan.md", mimeType: "text/markdown", buffer: Buffer.from("# The plan\n") },
    { name: "photo.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
  ]);
  await poll("uploads listed", () => page.locator(".fb-item .fb-name", { hasText: /^plan\.md$/ }).count());
  await page.click(".fb-folder-toggle");
  await poll("account files written into ~/readm3", () => existsSync(join(folder, "plan.md")) && existsSync(join(folder, "photo.png")));
  if (readFileSync(join(folder, "plan.md"), "utf8") !== "# The plan\n") throw new Error("plan.md has the wrong text");
  if (readFileSync(join(folder, "photo.png")).length !== 7) throw new Error("photo.png has the wrong bytes");
  step(`turned on: ~/readm3 holds ${readdirSync(folder).filter((n) => !n.startsWith(".")).join(", ")} (text and binary byte-exact)`);

  writeFileSync(join(folder, "from-disk.md"), "# Saved by another app\n");
  await poll("a file saved into the folder joins the app", () => page.locator(".fb-item .fb-name", { hasText: /^from-disk\.md$/ }).count());
  step("a file saved into ~/readm3 by another app joined the workspace");

  // Rename in Files: renamed on disk too.
  const item = page.locator(".fb-item").filter({ has: page.locator(".fb-name", { hasText: /^from-disk\.md$/ }) });
  await item.hover(); await item.locator(".fb-more").click();
  await page.locator(".fb-menu").getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("dialog", { name: "Rename from-disk.md" }).locator("input").fill("renamed.md");
  await page.getByRole("dialog", { name: "Rename from-disk.md" }).locator("button.primary-action").click();
  await poll("rename on disk", () => existsSync(join(folder, "renamed.md")) && !existsSync(join(folder, "from-disk.md")));
  step("rename in Files renamed the file in ~/readm3");


  // Delete in Files: to the trash, not left on disk.
  const renamed = page.locator(".fb-item").filter({ has: page.locator(".fb-name", { hasText: /^renamed\.md$/ }) });
  await renamed.hover(); await renamed.locator(".fb-more").click();
  await page.locator(".fb-menu").getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("dialog", { name: "Delete renamed.md?" }).locator("button.primary-action").click();
  await poll("delete sends the file to the trash", () => !existsSync(join(folder, "renamed.md")));
  const trash = [join(home, ".local/share/Trash/files"), join(folder, ".trash")].find((dir) => existsSync(dir) && readdirSync(dir).some((n) => n.includes("renamed.md")));
  if (!trash) throw new Error("deleted file is in neither the system trash nor ~/readm3/.trash");
  step(`delete in Files moved the file to ${trash.replace(home, "~")}`);

  // A file deleted on another device leaves the folder (to the trash) once it syncs here.
  writeFileSync(join(folder, "shared.md"), "# On both devices\n");
  await poll("shared.md joins", () => page.locator(".fb-item .fb-name", { hasText: /^shared\.md$/ }).count());
  browser = await chromium.launch();
  const other = await (await browser.newContext()).newPage();
  await other.goto(`${origin}/viewer`, { waitUntil: "domcontentloaded" });
  await signIn(other);
  await other.goto(`${origin}/viewer`, { waitUntil: "domcontentloaded" });
  const unlock = other.getByRole("dialog", { name: "Unlock your synced files" });
  await unlock.getByLabel("Sync passphrase").fill(PASS);
  await unlock.getByRole("button", { name: "Unlock", exact: true }).click();
  await other.click("#files-browser-toggle");
  const shared = other.locator(".fb-item").filter({ has: other.locator(".fb-name", { hasText: /^shared\.md$/ }) });
  await poll("second device sees shared.md", () => shared.count(), 120_000);
  await shared.hover(); await shared.locator(".fb-more").click();
  await other.locator(".fb-menu").getByRole("menuitem", { name: "Delete" }).click();
  await other.getByRole("dialog", { name: "Delete shared.md?" }).locator("button.primary-action").click();
  step("deleted shared.md on a second device (browser)");
  await poll("deleted elsewhere leaves ~/readm3", () => !existsSync(join(folder, "shared.md")), 150_000);
  step("shared.md left ~/readm3 on the desktop after sync (to the trash)");
  console.log("PASS");
} catch (error) {
  console.log("FAIL", error instanceof Error ? error.message : error);
  try { await (await app.firstWindow()).screenshot({ path: join(scratch, "fail.png") }); } catch { /* no window */ }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await app.close();
}
