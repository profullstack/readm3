// "Open with" end to end: the real desktop app (Electron, headless) opens files in another app.
// A stand-in app (a shell script remembered for .json and .md files) records what it was asked
// to open. No server needed: the window falls back to the bundled editor if readm3.com is unreachable,
// and READM3_TEST_URL points it at a local one (see folder.e2e.mjs for how to start it).
//   node desktop/test/open-with.e2e.mjs
import { _electron } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const origin = process.env.READM3_TEST_URL || "http://127.0.0.1:4401";
const scratch = mkdtempSync(join(process.env.SCRATCH || tmpdir(), "readm3-open-with-"));
const home = join(scratch, "home");
const profile = join(scratch, "profile");
mkdirSync(home, { recursive: true });
mkdirSync(profile, { recursive: true });
const marker = join(scratch, "opened.txt");
const fakeApp = join(scratch, "fake-editor");
writeFileSync(fakeApp, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${marker}"\n`);
chmodSync(fakeApp, 0o755);
// As if the person had picked it with "Open with…" before.
writeFileSync(join(profile, "open-with.json"), JSON.stringify({ json: [fakeApp], md: [fakeApp] }));
const step = (text) => console.log(`- ${text}`);
async function poll(what, check, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve(check()).catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
const opened = () => existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];

const app = await _electron.launch({
  executablePath: join(repo, "desktop/node_modules/electron/dist/electron"),
  // Playwright's own flags come first, so the app folder is also opened as a folder: its files are files from disk.
  args: [join(repo, "desktop"), "--ozone-platform=headless", `--user-data-dir=${profile}`, "--no-sandbox"],
  env: { ...process.env, HOME: home, READM3_URL: origin },
});
try {
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
  await page.waitForSelector("#file-list");
  await poll("desktop files listed", () => page.locator('#file-list [data-path="desktop/package.json"]').count().catch(() => 0)
    .then(async (n) => n || (await page.locator('#file-list [data-path="desktop"]').click().then(() => 0, () => 0))));
  const row = page.locator('#file-list [data-path="desktop/package.json"]');
  await row.click({ button: "right" });
  const menu = page.locator("#tab-menu");
  await menu.getByRole("menuitem", { name: "Open in default app" }).waitFor();
  await menu.getByRole("menuitem", { name: "Open with…" }).waitFor();
  await menu.getByRole("menuitem", { name: "Show in folder" }).waitFor();
  await menu.getByRole("menuitem", { name: "Open with fake-editor" }).click();
  const first = await poll("the chosen app opened the file", () => opened()[0]);
  if (first !== join(repo, "desktop", "package.json")) throw new Error(`opened ${first}, not the file on disk`);
  step("right-click a file → Open with fake-editor opened the real file on disk");

  // A note with no copy on this computer opens as a temporary copy, and says so.
  await page.click("#new-file");
  await page.keyboard.type("# Draft from readm3\n");
  const tab = page.locator("#tabs [aria-selected=true]");
  await tab.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Open with fake-editor" }).click();
  const second = await poll("the copy opened", () => opened()[1]);
  if (!second.includes("readm3-open")) throw new Error(`expected a temporary copy, got ${second}`);
  if (!readFileSync(second, "utf8").includes("Draft from readm3")) throw new Error("the copy does not hold the note");
  await poll("copy notice", async () => (await page.locator("#notice").textContent())?.includes("opened as a copy"));
  step("right-click a tab of an unsaved note → opened a temporary copy, with a notice saying so");
  console.log("PASS");
} catch (error) {
  console.log("FAIL", error instanceof Error ? error.message : error);
  try { await (await app.firstWindow()).screenshot({ path: join(scratch, "fail.png") }); console.log("screenshot", join(scratch, "fail.png")); } catch { /* no window */ }
  process.exitCode = 1;
} finally {
  // An unsaved note can hold the window open on close; the run is over either way.
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, 5000))]);
  process.exit(process.exitCode ?? 0);
}
