// An Excel workbook on disk, edited in the real desktop app (Electron, headless) against a local test server.
//   bun run site:build && PORT=4401 READM3_DB=:memory: bun site/test/account-server.ts &
//   (cd desktop && bun install && node node_modules/electron/install.js)
//   bun desktop/test/workbook.e2e.mjs        # READM3_TEST_URL to use another server
// Not in CI: it needs the Electron binary.
import { _electron } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkbookSession } from "../../src/workbook-session.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = mkdtempSync(join(process.env.SCRATCH || tmpdir(), "readm3-workbook-"));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
const file = join(scratch, "budget.xlsx");
copyFileSync(join(repo, "test/budget.xlsx"), file);
const onDisk = async (row, col) => (await WorkbookSession.open(new Uint8Array(readFileSync(file)))).cell({ sheet: "Budget 2026", row, col })?.value;
const poll = async (what, check, ms = 15_000) => {
  for (const end = Date.now() + ms; ;) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 200));
  }
};
const app = await _electron.launch({
  executablePath: join(repo, "desktop/node_modules/electron/dist/electron"),
  args: [join(repo, "desktop"), "--ozone-platform=headless", `--user-data-dir=${join(scratch, "profile")}`, "--no-sandbox", file],
  env: { ...process.env, HOME: home, READM3_URL: process.env.READM3_TEST_URL || "http://127.0.0.1:4401", XDG_CONFIG_HOME: join(home, ".config") },
});
try {
  const page = await app.firstWindow();
  await page.waitForURL(/\/viewer/);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ width: 1400, height: 900 }));
  // Playwright's own switches come first, so the app folder is opened too; the workbook is one of the files.
  await page.locator(".file-row", { hasText: /^▣budget\.xlsx$/ }).first().click();
  await page.locator(".workbook-view tbody tr", { hasText: "$1,200.50" }).first().waitFor();
  console.log("- opened from disk");
  await page.locator("#edit-mode").click();
  const cell = (row, col) => page.locator(".cell-grid tbody tr").nth(row - 1).locator("td").nth(col - 1);
  const put = async (row, col, text) => { await cell(row, col).click(); await page.keyboard.type(text); await page.keyboard.press("Enter"); };
  await put(2, 2, "3");
  await poll("the edit is on disk", async () => await onDisk(2, 2) === 3 && Math.abs(await onDisk(6, 4) - 4394.48) < 1e-6);
  console.log("- typed, recalculated and written to the file by itself");
  await new Promise((done) => setTimeout(done, 7_000)); // The app looks at its files every few seconds; its own write is not a change.
  await put(3, 2, "20");
  await poll("a second edit is on disk", async () => await onDisk(3, 2) === 20 && await onDisk(2, 2) === 3);
  await page.locator(".cell-grid").first().waitFor();
  console.log("- a second edit after the file watcher ran, still in the grid");
  await cell(2, 1).click();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await poll("undo reaches the file", async () => await onDisk(2, 2) === 1);
  if (!readFileSync(file).equals(readFileSync(join(repo, "test/budget.xlsx")))) throw new Error("undoing everything did not give back the same file");
  console.log("- undoing everything gives back the same bytes on disk");
  await page.keyboard.press("Escape");
  copyFileSync(join(repo, "test/budget.xlsx"), file);
  console.log("ok");
} finally { await app.close(); }
