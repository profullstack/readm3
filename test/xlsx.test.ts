import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadEngine } from "@profullstack/sk33p-engine";
import { formulaRefs, WorkbookSession, type Engine } from "../src/workbook-session.ts";
import { displayCell, formatNumber, isWorkbookName, liveCharts, parseInput, readWorkbook, sheetTable, shiftFormula } from "../src/xlsx.ts";
import { replaceInZip, Zip } from "../src/zip.ts";
import { workbookMarkdown } from "../src/print.ts";
import { queryTable } from "../src/csv.ts";

// Written by openpyxl and calculated by LibreOffice: formulas, a merged cell, an Excel table, three charts, a named range.
const file = Uint8Array.from(readFileSync(new URL("./budget.xlsx", import.meta.url)));
const S = "Budget 2026";
const open = async (bytes = file) => { const session = await WorkbookSession.open(bytes); session.startEditing(await loadEngine() as Engine); return session; };
const value = (session: WorkbookSession, row: number, col: number, sheet = S) => session.cell({ sheet, row, col })?.value ?? null;

/** The fixture with one part rewritten, for the forms other programs write. */
const rewritten = async (part: string, change: (xml: string) => string) => Uint8Array.from(await replaceInZip(file, new Map([[part, change((await new Zip(file).text(part))!)]])));

test("a workbook reads as Excel shows it", async () => {
  assert.equal(isWorkbookName("a/B.XLSX"), true);
  assert.equal(isWorkbookName("a.xls"), false);
  const workbook = await readWorkbook(file);
  assert.deepEqual(workbook.sheets.map((sheet) => sheet.name), [S, "Q 2", "Table"]);
  const table = sheetTable(workbook.sheets[0]!, workbook);
  assert.deepEqual(table.columns.slice(0, 6).map((column) => [column.name, column.type]), [["Item", "text"], ["Qty", "number"], ["Price", "number"], ["Total", "number"], ["When", "date"], ["Share", "number"]]);
  assert.deepEqual(table.rows[1]!.slice(0, 6), ["Café & <tea>", "12", "$3.25", "$39.00", "2026-02-28", "2.0%"]);
  assert.deepEqual(queryTable(table, { filter: "Total>600", limit: 1 }).rows[0], { row: 1, Item: "Rent", Qty: "1", Price: "$1,200.50", Total: "$1,200.50", When: "2026-01-31", Share: "60.2%", G: "", Calc: "2026", I: "", merged: "" });
  assert.deepEqual(liveCharts(workbook.sheets[0]!, workbook).map((chart) => [chart.kind, chart.title, chart.series[0]!.values.length]), [["column", "Total by item", 4], ["pie", "Share", 4]]);
  assert.match(await workbookMarkdown(file), /## Budget 2026\n\n\| Item \| Qty/);
});

test("number formats", () => {
  for (const [number, format, shown] of [
    [1234.5, "General", "1234.5"], [0.1 + 0.2, "General", "0.3"], [1234.5, "#,##0.00", "1,234.50"], [-5, "\"$\"#,##0.00", "-$5.00"], [0.075, "0.0%", "7.5%"], [46380, "dd/mm/yyyy", "2026-12-24"],
    [46380.5, "m/d/yy h:mm", "2026-12-24 12:00"], [0.5, "h:mm AM/PM", "12:00"], [1.5, "[h]:mm", "36:00"], [1234567, "0.0,,\"M\"", "1.2"], [7, "00000", "00007"], [1234, "[$€-2] #,##0", "€1,234"], [12000, "0.00E+00", "1.20E+4"], [3, "@", "3"], [-0.001, "0.00", "0.00"], [60, "yyyy-mm-dd", "1900-02-28"],
  ] as const) assert.equal(formatNumber(number, format), shown, `${number} as ${format}`);
});

test("what is typed becomes what Excel would make of it", () => {
  assert.deepEqual(parseInput("7.5%"), { value: 0.075, format: "0.00%" });
  assert.deepEqual(parseInput("-$1,200"), { value: -1200, format: "\"$\"#,##0" });
  assert.deepEqual(parseInput("2026-12-24"), { value: 46380, format: "yyyy-mm-dd" });
  assert.deepEqual(parseInput("=A1"), { value: null, formula: "A1" });
  for (const text of ["00420", "12345678901234567", "2026-02-30", "1,23", "n/a", "="]) assert.deepEqual(parseInput(text), { value: text });
  assert.deepEqual(parseInput("'5"), { value: "5" });
});

test("formulas: moved, and what they read", () => {
  assert.equal(shiftFormula("SUM(A1:$B2)+$C$3&\"A1\"+LOG10(A1)+'A1 x'!A1", 1, 1), "SUM(B2:$B3)+$C$3&\"A1\"+LOG10(B2)+'A1 x'!B2");
  assert.deepEqual(formulaRefs("SUM(B2:B9)*'Q 2'!$A$1+LOG10(5)", "S"), [{ sheet: "S", top: 2, bottom: 9, left: 2, right: 2 }, { sheet: "Q 2", top: 1, bottom: 1, left: 1, right: 1 }]);
  for (const unknown of ["Rate*2", "T1[Sales]", "OFFSET(A1,1,1)", "INDIRECT(\"A1\")"]) assert.equal(formulaRefs(unknown, "S"), null, unknown);
});

test("an edit recalculates, across sheets, and saves only the parts it touched", async () => {
  const session = await open();
  session.edit([{ sheet: S, row: 2, col: 2, text: "3" }, { sheet: S, row: 21, col: 1, text: "7.5%" }, { sheet: S, row: 22, col: 1, text: "=D6^2" }]);
  assert.equal(value(session, 2, 4), 3601.5);
  assert.ok(Math.abs(value(session, 6, 4) as number - 4394.48) < 1e-9);
  assert.ok(Math.abs(value(session, 2, 2, "Q 2") as number - 4394.48) < 1e-9);
  assert.equal(displayCell(session.cell({ sheet: S, row: 21, col: 1 }), session.workbook), "7.50%");
  const saved = await session.save();
  const [before, after] = [new Zip(file), new Zip(saved)];
  assert.deepEqual(after.names(), before.names());
  const changed: string[] = [];
  for (const name of before.names()) if (await before.text(name) !== await after.text(name)) changed.push(name);
  assert.deepEqual(changed.sort(), ["xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
  assert.match((await after.text("xl/workbook.xml"))!, /fullCalcOnLoad="1"/);
  const again = await open(Uint8Array.from(saved));
  assert.equal(again.input({ sheet: S, row: 22, col: 1 }), "=D6^2");
  assert.equal(displayCell(again.cell({ sheet: S, row: 21, col: 1 }), again.workbook), "7.50%");
  assert.equal(again.cell({ sheet: S, row: 1, col: 1 })?.style, session.cell({ sheet: S, row: 1, col: 1 })?.style);
});

test("brackets left open are closed", async () => {
  const session = await open();
  session.edit([{ sheet: S, row: 30, col: 1, text: "=ROUND(SUM(B2:B5" }]);
  assert.equal(session.input({ sheet: S, row: 30, col: 1 }), "=ROUND(SUM(B2:B5))");
  assert.equal(value(session, 30, 1), 19);
});

test("undo gives back the very same file, and redo the edit", async () => {
  const session = await open();
  session.edit([{ sheet: S, row: 6, col: 4, text: "1" }]);
  session.edit([{ sheet: S, row: 2, col: 1, text: "" }, { sheet: S, row: 40, col: 12, text: "far" }]);
  assert.equal(value(session, 2, 1), null);
  session.undo();
  session.undo();
  assert.equal(session.canUndo, false);
  assert.equal(await session.save(), session.bytes);
  assert.equal(session.input({ sheet: S, row: 6, col: 4 }), "=SUM(D2:D5)");
  session.edit([{ sheet: S, row: 2, col: 2, text: "2" }]);
  assert.ok(Math.abs(value(session, 6, 4) as number - 3193.98) < 1e-9);
  session.undo();
  session.redo();
  assert.ok(Math.abs(value(session, 6, 4) as number - 3193.98) < 1e-9);
});

test("a formula the engine reads differently from Excel is never guessed at", async () => {
  const session = await open();
  const rate = { sheet: S, row: 6, col: 8 };
  assert.equal(session.input(rate), "=Rate*D6");
  assert.ok(Math.abs(value(session, 6, 8) as number - 6478.81) < 1e-9);
  assert.equal(session.isStale(rate), false);
  session.edit([{ sheet: S, row: 2, col: 2, text: "3" }]);
  assert.equal(session.isStale(rate), true);
  assert.equal(value(session, 6, 8), null);
  assert.match((await new Zip(await session.save()).text("xl/worksheets/sheet1.xml"))!, /<c r="H6"[^>]*><f[^>]*>Rate\*D6<\/f><\/c>/);
  session.undo();
  assert.equal(session.isStale(rate), false);
  // A result Excel saved that the engine does not agree with stands, and so does what is built on it.
  const odd = await open(await rewritten("xl/worksheets/sheet1.xml", (xml) => xml.replace(/(<c r="D6"[^>]*>(?:(?!<\/c>).)*<v>)[^<]*/, "$11")));
  assert.equal(value(odd, 6, 4), 1);
  odd.edit([{ sheet: S, row: 9, col: 9, text: "=D6+1" }]);
  assert.equal(value(odd, 9, 9), 2);
});

test("what cannot be changed safely is refused, and nothing changes", async () => {
  const session = await open();
  const refuse = (row: number, col: number, text: string, why: RegExp, sheet = S) => assert.throws(() => session.edit([{ sheet: S, row: 30, col: 1, text: "x" }, { sheet, row, col, text }]), why);
  refuse(2, 11, "x", /merged/);
  refuse(1, 1, "x", /Excel table/, "Table");
  for (const formula of ["=SUM(", "=1+", "=NoSuch(1)", "=A1:A2 B1"]) refuse(24, 1, formula, /could not read/);
  refuse(24, 1, "=FILTER(A1:A3,B1:B3)", /only be written in Excel/);
  assert.equal(value(session, 30, 1), null);
  assert.equal(session.changed, false);
  const locked = await open(await rewritten("xl/worksheets/sheet1.xml", (xml) => xml.replace("</sheetData>", "</sheetData><sheetProtection sheet=\"1\"/>")));
  assert.throws(() => locked.edit([{ sheet: S, row: 2, col: 2, text: "3" }]), /protected/);
});

test("cells that borrow a formula keep theirs when its owner is typed over", async () => {
  // Fill-down in Excel: D2 owns the formula, D3:D5 only point at it.
  const shared = await rewritten("xl/worksheets/sheet1.xml", (xml) => xml
    .replace(/(<c r="D2"[^>]*>)<f[^>]*>[^<]*<\/f>/, "$1<f t=\"shared\" ref=\"D2:D5\" si=\"0\">B2*C2</f>")
    .replace(/(<c r="D([345])"[^>]*>)<f[^>]*>[^<]*<\/f>/g, "$1<f t=\"shared\" si=\"0\"/>"));
  const session = await open(shared);
  assert.equal(session.input({ sheet: S, row: 5, col: 4 }), "=B5*C5");
  session.edit([{ sheet: S, row: 2, col: 4, text: "10" }]);
  const again = await open(Uint8Array.from(await session.save()));
  assert.equal(value(again, 2, 4), 10);
  assert.deepEqual([3, 4, 5].map((row) => again.input({ sheet: S, row, col: 4 })), ["=B3*C3", "=B4*C4", "=B5*C5"]);
});

test("files that are not workbooks say so", async () => {
  await assert.rejects(readWorkbook(new TextEncoder().encode("hello")), /damaged/);
  await assert.rejects(readWorkbook(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])), /password-protected/);
});
