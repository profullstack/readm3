import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { WorkbookSession } from "../../src/workbook-session.ts";

const fixture = new URL("fixtures/budget.xlsx", import.meta.url).pathname;

test.beforeEach(async ({ page }) => {
  await page.goto("/viewer");
  await expect(page.locator("#save-status")).toHaveText("Saved on this device");
  await page.locator("#files-input").setInputFiles(fixture);
  await expect(page.locator("#document-name")).toHaveText("budget.xlsx");
});

test("an Excel workbook opens as a sortable grid with its sheets and charts", async ({ page }) => {
  const view = page.locator("#media-content");
  await expect(view.getByRole("tab")).toHaveText(["Budget 2026", "Q 2", "Table"]);
  await page.locator("#read-mode").click();
  await expect(view.locator("thead")).toContainText("Total");
  await expect(view.locator("tbody tr").first()).toContainText("$1,200.50");
  await expect(view.locator("tbody tr").first()).toContainText("2026-01-31");
  await expect(view.locator("figure.sheet-chart figcaption")).toHaveText(["Total by item", "Share"]);
  await view.locator(".chart-mark").first().hover();
  await expect(view.locator(".chart-tip").first()).toContainText("$1,200.50");
  await page.locator("#reader").focus();
  await page.keyboard.press("/");
  await page.keyboard.type("Total>600");
  await expect(view.locator("tbody tr")).toHaveCount(3);
  await page.screenshot({ path: "test-results/workbook-read.png" });
  await view.getByRole("tab", { name: "Table" }).click();
  await expect(view.locator("tbody tr")).toHaveCount(2);
});

test("cells are edited, recalculated, undone, kept, and downloaded with the rest of the file intact", async ({ page }) => {
  const view = page.locator("#media-content");
  // No button to press first: it opens ready to type in.
  const grid = view.getByRole("grid");
  await expect(grid).toBeFocused();
  const cell = (row: number, col: number) => grid.locator("tbody tr").nth(row - 1).locator("td").nth(col - 1);
  await expect(cell(6, 4)).toHaveText("$1,993.48");
  await cell(2, 2).click();
  await page.keyboard.type("3");
  await page.keyboard.press("Enter");
  await expect(cell(2, 4)).toHaveText("$3,601.50");
  await expect(cell(6, 4)).toHaveText("$4,394.48");
  await expect(cell(6, 8)).toHaveText("in Excel");
  await expect(view.locator("figure.sheet-chart").first().locator(".chart-value").first()).toHaveText("$3,601.50");
  // A formula, then something that is not one.
  await cell(8, 2).click();
  await page.keyboard.type("=SUM(B2:B5)*2");
  await page.keyboard.press("Enter");
  await expect(cell(8, 2)).toHaveText("42");
  await page.keyboard.type("=SUM(");
  await page.keyboard.press("Enter");
  await expect(page.locator("#notice")).toContainText("could not read =SUM(");
  await page.keyboard.press("Escape");
  await expect(cell(9, 2)).toHaveText("");
  await page.keyboard.press("Control+z");
  await expect(cell(8, 2)).toHaveText("");
  await page.keyboard.press("Control+Shift+z");
  await expect(cell(8, 2)).toHaveText("42");
  await expect(page.locator("#save-status")).toHaveText("Saved on this device");
  await page.screenshot({ path: "test-results/workbook-edit.png" });
  // It survives a reload, and the download is a workbook with everything else still in it.
  await page.reload();
  await expect(cell(2, 4)).toHaveText("$3,601.50");
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#download").click()]);
  const saved = await WorkbookSession.open(new Uint8Array(await readFile(await download.path())));
  expect(saved.input({ sheet: "Budget 2026", row: 8, col: 2 })).toBe("=SUM(B2:B5)*2");
  expect(saved.cell({ sheet: "Budget 2026", row: 6, col: 4 })?.value).toBeCloseTo(4394.48);
  expect(saved.workbook.sheets.map((sheet) => sheet.charts.length)).toEqual([2, 0, 1]);
});

test("a block is pasted, copied and cleared, and a file that is not a workbook says so", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const view = page.locator("#media-content");
  await page.locator("#edit-mode").click();
  const grid = view.getByRole("grid");
  await expect(grid).toBeFocused();
  const cell = (row: number, col: number) => grid.locator("tbody tr").nth(row - 1).locator("td").nth(col - 1);
  await cell(30, 1).click();
  await page.evaluate(() => navigator.clipboard.writeText("Pens\t4\nInk\t7.5%"));
  await page.keyboard.press("Control+v");
  await expect(cell(31, 2)).toHaveText("7.50%");
  await expect(view.locator(".cell-name")).toHaveText("A30:B31");
  await page.keyboard.press("Control+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Pens\t4\nInk\t7.50%");
  await page.keyboard.press("Delete");
  await expect(cell(30, 1)).toHaveText("");
  await page.keyboard.press("Escape");
  await expect(page.locator("#read-mode")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#files-input").setInputFiles({ name: "broken.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("not a workbook") });
  await expect(view.locator(".media-card")).toContainText("may be damaged");
});

test("it types like a spreadsheet: arrows go on, clicks write references, copies move formulas", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const grid = page.getByRole("grid");
  await expect(grid).toBeFocused();
  const cell = (row: number, col: number) => grid.locator("tbody tr").nth(row - 1).locator("td").nth(col - 1);
  await cell(10, 3).click();
  await page.keyboard.type("5");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("6");
  await page.keyboard.press("ArrowDown");
  await expect(cell(10, 3)).toHaveText("5");
  await expect(cell(10, 4)).toHaveText("6");
  await expect(page.locator(".cell-name")).toHaveText("D11");
  // =SUM( and a drag over cells, then a click on one more.
  await page.keyboard.type("=SUM(");
  await cell(2, 2).hover();
  await page.mouse.down();
  await cell(5, 2).hover();
  await page.mouse.up();
  await expect(page.locator(".cell-input")).toHaveValue("=SUM(B2:B5");
  await page.keyboard.type(")+");
  await cell(10, 3).click();
  await page.keyboard.press("Enter");
  await expect(cell(11, 4)).toHaveText("24");
  // A copied formula moves with its cell, and so does one filled down.
  await cell(5, 4).click();
  await page.keyboard.press("Control+c");
  await cell(12, 4).click();
  await page.keyboard.press("Control+v");
  await page.locator(".formula-bar textarea").click();
  await expect(page.locator(".formula-bar textarea")).toHaveValue("=B12*C12");
  await cell(12, 4).click();
  await cell(13, 4).click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+d");
  await cell(13, 4).click();
  await expect(page.locator(".formula-bar textarea")).toHaveValue("=B13*C13");
  // Alt+Enter is a new line inside the cell, kept when the cell is edited again.
  await cell(14, 1).click();
  await page.keyboard.type("one");
  await page.keyboard.press("Alt+Enter");
  await page.keyboard.type("two");
  await page.keyboard.press("Enter");
  await cell(14, 1).dblclick();
  await page.keyboard.type("!");
  await page.keyboard.press("Enter");
  await expect(cell(14, 1)).toHaveText("one↵two!");
});

test("a click on a cell edits it, in a sorted view too, and a CSV is edited the same way", async ({ page }) => {
  await page.locator("#read-mode").click();
  await page.locator("#media-content tbody tr").nth(2).locator("td").nth(1).click();
  await expect(page.locator("#table-dialog")).toHaveCount(0);
  await expect(page.locator(".cell-name")).toHaveText("B4");
  await page.locator("#files-input").setInputFiles({ name: "people.csv", mimeType: "text/csv", buffer: Buffer.from('id,name,city\r\n007,"Ada",London\r\n\r\n008,Grace,"Arlington, VA"\r\n') });
  const grid = page.getByRole("grid");
  await expect(grid).toBeFocused();
  const cell = (row: number, col: number) => grid.locator("tbody tr").nth(row - 1).locator("td").nth(col - 1);
  await expect(cell(2, 1)).toHaveText("007");
  // Read, click Grace's name: the same cell in the file, past its blank line.
  await page.locator("#read-mode").click();
  await page.locator("#code-content tbody tr").nth(1).locator("td").nth(1).click();
  await expect(page.locator(".cell-name")).toHaveText("B4");
  await page.keyboard.type("Hopper");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Paris");
  await page.keyboard.press("Enter");
  await expect(page.locator("#save-status")).toHaveText("Saved on this device");
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#download").click()]);
  expect(await readFile(await download.path(), "utf8")).toBe('id,name,city\r\n007,"Ada",London\r\n\r\n008,Hopper,Paris\r\n');
  await page.screenshot({ path: "test-results/csv-cells.png" });
});
