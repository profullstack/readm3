/**
 * Excel workbooks (.xlsx, .xlsm): read into sheets of cells with the text Excel shows,
 * the formulas and the charts, and written back with some cells changed.
 *
 * A save touches only what was edited. The sheets' XML is patched at those cells and
 * every other part of the file (styles, charts, images, macros, other sheets) is copied
 * as it was, so nothing readm3 does not understand is lost. Nothing here touches a DOM or
 * a file, and nothing here calculates: src/workbook-session.ts does, with the sk33p engine.
 */
import { detectHeader, tableOf, type Table } from "./csv.ts";
import { decodeEntities, encodeEntities, replaceInZip, Zip } from "./zip.ts";

export const isWorkbookName = (name: string | null | undefined): boolean => !!name && /\.(?:xlsx|xlsm)$/i.test(name);

export type CellInput = string | number | boolean | null;

export interface Cell {
  /** A number (a date is its serial number), text, a truth value, or null when empty. */
  value: CellInput;
  /** An error such as #DIV/0!, kept as text in `value`. */
  error?: true;
  /** Without the leading "=". */
  formula?: string;
  /** Index into the workbook's cell formats. */
  style: number;
  /** Written by an array or data table formula, so it cannot be changed alone. */
  locked?: true;
}

export type ChartKind = "bar" | "column" | "line" | "area" | "scatter" | "pie";
export interface ChartSeries { name: string; nameRef?: string; categories: string[]; categoriesRef?: string; values: (number | null)[]; valuesRef?: string; /** The number format of the values. */ format?: string }
export interface Chart { kind: ChartKind; stacked: boolean; title: string; series: ChartSeries[] }

export interface Range { sheet: string; top: number; left: number; bottom: number; right: number }

export interface Sheet {
  name: string;
  /** The part of the archive holding it. */
  path: string;
  hidden: boolean;
  protected: boolean;
  /** Rows and columns count from 1, as in A1. */
  rows: Map<number, Map<number, Cell>>;
  lastRow: number;
  lastCol: number;
  charts: Chart[];
  /** Kinds of chart in the file that are not drawn here. */
  otherCharts: string[];
  merges: Range[];
  /** Header rows of Excel tables: their text names a column that formulas may use. */
  tableHeaders: Range[];
}

export interface Workbook { sheets: Sheet[]; formats: string[]; date1904: boolean }

export function columnName(col: number): string {
  let name = "";
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}
export const cellName = (row: number, col: number): string => `${columnName(col)}${row}`;
const columnNumber = (letters: string): number => [...letters.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
export function parseCellName(ref: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref);
  return match ? { row: Number(match[2]), col: columnNumber(match[1]!) } : null;
}

/** "Sheet 1!$A$2:$B$9" (or a plain "A2:B9" on `sheet`) as a range; null for anything else. */
export function parseRange(text: string, sheet: string): Range | null {
  const match = /^(?:(?:'((?:[^']|'')+)'|([^'!:()]+))!)?(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?$/.exec(text.trim());
  const from = match && parseCellName(match[3]!);
  const to = match && (match[4] ? parseCellName(match[4]) : from);
  if (!match || !from || !to) return null;
  return {
    sheet: match[1]?.replace(/''/g, "'") ?? match[2] ?? sheet,
    top: Math.min(from.row, to.row), bottom: Math.max(from.row, to.row), left: Math.min(from.col, to.col), right: Math.max(from.col, to.col),
  };
}

const attribute = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return match ? decodeEntities(match[1] ?? match[2]!) : undefined;
};
/** Some writers prefix every element (<x:row>); reading, the prefix says nothing. */
const plain = (xml: string): string => xml.replace(/<(\/?)[A-Za-z_][\w.-]*:/g, "<$1");
const textRuns = (xml: string): string => decodeEntities([...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((match) => match[1]).join(""))
  // Excel writes a control character as _x000D_, and a literal one of those with _x005F_ before it.
  .replace(/_x([0-9A-Fa-f]{4})_/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

/** A part's path from a relationship written relative to another part. */
function resolvePart(from: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = from.split("/").slice(0, -1);
  for (const piece of target.split("/")) { if (piece === "..") parts.pop(); else if (piece !== ".") parts.push(piece); }
  return parts.join("/");
}
const relsPath = (part: string) => part.replace(/([^/]+)$/, "_rels/$1.rels");
async function relations(zip: Zip, part: string): Promise<{ id: string; type: string; path: string }[]> {
  const xml = plain((await zip.text(relsPath(part))) ?? "");
  return [...xml.matchAll(/<Relationship\s([^>]*)>/g)].filter((match) => attribute(match[1]!, "TargetMode") !== "External")
    .map((match) => ({ id: attribute(match[1]!, "Id") ?? "", type: (attribute(match[1]!, "Type") ?? "").split("/").at(-1)!, path: resolvePart(part, attribute(match[1]!, "Target") ?? "") }));
}

/** Excel's own formats, by number; a file names only the ones it adds. */
const BUILT_IN: Record<number, string> = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: "\"$\"#,##0", 6: "\"$\"#,##0", 7: "\"$\"#,##0.00", 8: "\"$\"#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  12: "# ?/?", 13: "# ??/??", 14: "yyyy-mm-dd", 15: "yyyy-mm-dd", 16: "yyyy-mm-dd", 17: "yyyy-mm", 18: "hh:mm", 19: "hh:mm:ss", 20: "hh:mm", 21: "hh:mm:ss", 22: "yyyy-mm-dd hh:mm",
  37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00", 41: "#,##0", 42: "\"$\"#,##0", 43: "#,##0.00", 44: "\"$\"#,##0.00", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss", 48: "0.0E+0", 49: "@",
};

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const trimNumber = (n: number): string => {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  return String(Number(n.toPrecision(15)));
};
/** A format's first section without its quoted text, colours and padding: what is left says what kind it is. */
const skeleton = (format: string) => format.split(";")[0]!.replace(/"[^"]*"|\\.|_.|\*./g, "").replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "");
export const isDateFormat = (format: string): boolean => format !== "General" && /[ymdhs]/i.test(skeleton(format).replace(/general|e[+-]/gi, ""));

/**
 * A number as its cell shows it. Dates come out as 2026-12-24 whatever order the file
 * asks for, so a column of them sorts and filters; the rest keeps the file's decimals,
 * grouping, currency and percent.
 */
export function formatNumber(value: number, format: string, date1904 = false): string {
  if (format === "General" || format === "@" || !format) return trimNumber(value);
  const core = skeleton(format);
  if (isDateFormat(format)) {
    if (value < 0) return trimNumber(value);
    if (/\[[hms]+\]/i.test(core)) {
      const seconds = Math.round(value * 86_400);
      return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}${/s/i.test(core) ? `:${pad(seconds % 60)}` : ""}`;
    }
    // Excel counts a 29 February 1900 that never was, so its first 59 days are one off.
    const days = date1904 ? value + 1462 : value < 60 ? value + 1 : value;
    const at = new Date(Math.round((days - 25_569) * 86_400) * 1000);
    if (Number.isNaN(at.getTime())) return trimNumber(value);
    const day = `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}${/d/i.test(core) ? `-${pad(at.getUTCDate())}` : ""}`;
    const clock = `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}${/s/i.test(core) ? `:${pad(at.getUTCSeconds())}` : ""}`;
    const dated = /[yd]/i.test(core) || (/m/i.test(core) && !/[hs]/i.test(core));
    return dated ? /[hs]/i.test(core) ? `${day} ${clock}` : day : clock;
  }
  if (/e[+-]/i.test(core)) return value.toExponential((/\.([0#?]+)/.exec(core)?.[1] ?? "").length).replace("e", "E");
  if (!/[0#?]/.test(core) || /\//.test(core)) return trimNumber(value);
  const percent = core.includes("%");
  const fraction = /\.([0#?]*)/.exec(core)?.[1] ?? "";
  // A comma after the last digit divides by a thousand: 0.0,, shows millions.
  const thousands = /[0#?](,+)(?![0#?,])/.exec(core)?.[1]?.length ?? 0;
  const shown = Math.abs(value) * (percent ? 100 : 1) / 1000 ** thousands;
  const text = shown.toLocaleString("en-US", {
    minimumFractionDigits: Math.min(20, (fraction.match(/0/g) ?? []).length), maximumFractionDigits: Math.min(20, fraction.length),
    useGrouping: /[0#?],[0#?]/.test(core), minimumIntegerDigits: Math.max(1, Math.min(21, (/^[^.]*/.exec(core)![0].match(/0/g) ?? []).length)),
  });
  const currency = /[$€£¥]/.exec(format.split(";")[0]!.replace(/\[\$([^\]-]*)[^\]]*\]/g, "$1"))?.[0] ?? "";
  const negative = value < 0 && /[1-9]/.test(text);
  return `${negative ? "-" : ""}${currency}${text}${percent ? "%" : ""}`;
}

export function displayCell(cell: Cell | undefined, workbook: Pick<Workbook, "formats" | "date1904">): string {
  if (!cell || cell.value === null) return "";
  if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
  return typeof cell.value === "number" ? formatNumber(cell.value, workbook.formats[cell.style] ?? "General", workbook.date1904) : cell.value;
}

/** A formula moved by some rows and columns, the way filling down does: A1 moves, $A$1 stays. */
export function shiftFormula(formula: string, rows: number, cols: number): string {
  // Text in quotes and quoted sheet names pass through; so do function names, which a "(" follows.
  return formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|(?<![\w.$])(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(.!])/g, (whole, fixedCol: string | undefined, letters: string | undefined, fixedRow: string, digits: string) => {
    if (letters === undefined) return whole;
    const col = fixedCol ? columnNumber(letters) : columnNumber(letters) + cols;
    const row = fixedRow ? Number(digits) : Number(digits) + rows;
    return col < 1 || row < 1 || col > 16_384 || row > 1_048_576 ? "#REF!" : `${fixedCol}${columnName(col)}${fixedRow}${row}`;
  });
}

const ROW = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
const CELL = /<c\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

/** Every cell element of a sheet with where it is; both attributes that say so are optional in the format. */
function* walkCells(data: string): Generator<{ row: number; col: number; tag: string; inner: string }> {
  let row = 0;
  for (const line of data.matchAll(ROW)) {
    row = Number(attribute(line[1]!, "r") ?? row + 1);
    let col = 0;
    for (const cell of (line[2] ?? "").matchAll(CELL)) {
      const at = parseCellName(attribute(cell[1]!, "r") ?? "");
      col = at?.col ?? col + 1;
      yield { row, col, tag: cell[1]!, inner: cell[2] ?? "" };
    }
  }
}

const PLOTS: Record<string, ChartKind> = {
  barChart: "bar", bar3DChart: "bar", lineChart: "line", line3DChart: "line", areaChart: "area", area3DChart: "area",
  scatterChart: "scatter", pieChart: "pie", pie3DChart: "pie", doughnutChart: "pie",
};

function readCharts(xml: string): { charts: Chart[]; others: string[] } {
  const area = /<plotArea\b[\s\S]*<\/plotArea>/.exec(xml)?.[0] ?? "";
  const titled = /<title\b[\s\S]*?<\/title>/.exec(xml.slice(0, xml.indexOf("<plotArea")))?.[0] ?? "";
  const title = textRuns(titled) || decodeEntities(/<v>([\s\S]*?)<\/v>/.exec(titled)?.[1] ?? "");
  const points = (part: string): string[] => {
    const cache = /<(?:str|num)(?:Cache|Lit)\b[\s\S]*?<\/(?:str|num)(?:Cache|Lit)>/.exec(part)?.[0] ?? "";
    const list: string[] = Array(Math.min(10_000, Number(attribute(/<ptCount\b([^>]*)>/.exec(cache)?.[1] ?? "", "val") ?? 0))).fill("");
    for (const point of cache.matchAll(/<pt\b([^>]*)>\s*<v>([\s\S]*?)<\/v>/g)) { const at = Number(attribute(point[1]!, "idx")); if (at < 10_000) list[at] = decodeEntities(point[2]!); }
    return list;
  };
  const formula = (part: string) => { const found = /<f>([\s\S]*?)<\/f>/.exec(part)?.[1]; return found === undefined ? undefined : decodeEntities(found); };
  const charts: Chart[] = [];
  const others: string[] = [];
  // Several plots in one chart (bars with a line, on two scales) are drawn one under the other.
  for (const plot of area.matchAll(/<(\w+Chart)>([\s\S]*?)<\/\1>/g)) {
    const kind = PLOTS[plot[1]!];
    if (!kind) { others.push(plot[1]!.replace(/(?:3D)?Chart$/, "")); continue; }
    const series = [...plot[2]!.matchAll(/<ser>([\s\S]*?)<\/ser>/g)].map((match): ChartSeries => {
      const part = (name: string) => new RegExp(`<${name}>[\\s\\S]*?</${name}>`).exec(match[1]!)?.[0] ?? "";
      const tx = part("tx");
      const cat = part("cat") || part("xVal");
      const val = part("val") || part("yVal");
      return {
        name: points(tx)[0] ?? decodeEntities(/<v>([\s\S]*?)<\/v>/.exec(tx)?.[1] ?? ""), nameRef: formula(tx),
        categories: points(cat), categoriesRef: formula(cat),
        values: points(val).map((text) => text === "" || !Number.isFinite(Number(text)) ? null : Number(text)), valuesRef: formula(val),
      };
    });
    if (!series.length) continue;
    charts.push({
      kind: kind === "bar" && attribute(/<barDir\b([^>]*)>/.exec(plot[2]!)?.[1] ?? "", "val") !== "bar" ? "column" : kind,
      stacked: /<grouping\b[^>]*val="(?:s|percentS)tacked"/.test(plot[2]!), title, series,
    });
  }
  return { charts, others };
}

const MAX_CELLS = 2_000_000;

export async function readWorkbook(bytes: Uint8Array): Promise<Workbook> {
  // A password-protected workbook is an old-style compound file around the encrypted one.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error("This workbook is password-protected (or an older .xls), so it cannot be opened here.");
  let zip: Zip;
  try { zip = new Zip(bytes); } catch { throw new Error("This file is not a readable Excel workbook; it may be damaged."); }
  const root = (await relations(zip, "")).find((item) => item.type === "officeDocument")?.path ?? "xl/workbook.xml";
  const book = plain((await zip.text(root)) ?? "");
  const rels = await relations(zip, root);
  const partOf = (type: string) => rels.find((item) => item.type === type)?.path ?? "";
  if (!/<sheet\s/.test(book)) throw new Error("This file is not a readable Excel workbook; it may be damaged.");

  const styles = plain((await zip.text(partOf("styles"))) ?? "");
  const custom = new Map([...styles.matchAll(/<numFmt\s([^>]*)>/g)].map((match) => [Number(attribute(match[1]!, "numFmtId")), attribute(match[1]!, "formatCode") ?? "General"]));
  const formats = [.../<cellXfs\b[\s\S]*?<\/cellXfs>/.exec(styles)?.[0].matchAll(/<xf\s([^>]*)>/g) ?? []].map((match) => {
    const id = Number(attribute(match[1]!, "numFmtId") ?? 0);
    return custom.get(id) ?? BUILT_IN[id] ?? "General";
  });
  const shared = [...plain((await zip.text(partOf("sharedStrings"))) ?? "").matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s*\/>/g)].map((match) => textRuns(match[1] ?? ""));

  const sheets: Sheet[] = [];
  let total = 0;
  for (const tag of book.matchAll(/<sheet\s([^>]*)>/g)) {
    const id = /(?:^|\s)(?:\w+:)?id\s*=\s*"([^"]*)"/.exec(tag[1]!)?.[1];
    const relation = rels.find((item) => item.id === id);
    // A chart on a sheet of its own has no cells.
    if (!relation || relation.type !== "worksheet") continue;
    const xml = plain((await zip.text(relation.path)) ?? "");
    const name = attribute(tag[1]!, "name") ?? `Sheet ${sheets.length + 1}`;
    const sheet: Sheet = {
      name, path: relation.path, hidden: /hidden/i.test(attribute(tag[1]!, "state") ?? ""),
      protected: /^(?:1|true)$/.test(attribute(/<sheetProtection\b([^>]*)>/.exec(xml)?.[1] ?? "", "sheet") ?? ""),
      rows: new Map(), lastRow: 0, lastCol: 0, charts: [], otherCharts: [], merges: [], tableHeaders: [],
    };
    const masters = new Map<string, { formula: string; row: number; col: number }>();
    const arrays: Range[] = [];
    for (const { row, col, tag: attributes, inner } of walkCells(/<sheetData>([\s\S]*?)<\/sheetData>/.exec(xml)?.[1] ?? "")) {
      const type = attribute(attributes, "t");
      const raw = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      const cell: Cell = { value: null, style: Number(attribute(attributes, "s") ?? 0) };
      if (type === "inlineStr") cell.value = textRuns(inner);
      else if (raw !== undefined) {
        const text = decodeEntities(raw);
        if (type === "s") cell.value = shared[Number(text)] ?? "";
        else if (type === "b") cell.value = text === "1" || text === "true";
        else if (type === "e") { cell.value = text; cell.error = true; }
        else if (type === "str") cell.value = text;
        else if (type === "d") cell.value = text;
        else cell.value = text !== "" && Number.isFinite(Number(text)) ? Number(text) : text;
      }
      const f = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/.exec(inner);
      if (f) {
        const kind = attribute(f[1]!, "t");
        const group = attribute(f[1]!, "si") ?? "";
        const text = decodeEntities(f[2] ?? "");
        const master = masters.get(group);
        if (kind === "shared" && !text && master) cell.formula = shiftFormula(master.formula, row - master.row, col - master.col);
        else if (text) cell.formula = text;
        if (kind === "shared" && text) masters.set(group, { formula: text, row, col });
        if (kind === "array" || kind === "dataTable") { const range = parseRange(attribute(f[1]!, "ref") ?? cellName(row, col), name); if (range) arrays.push(range); }
      }
      // A cell with only a border or a fill is not data; it is still there when the file is saved.
      if (cell.value === null && cell.formula === undefined) continue;
      if (++total > MAX_CELLS) throw new Error("This workbook has more than 2,000,000 filled cells, too many to open here.");
      let line = sheet.rows.get(row);
      if (!line) sheet.rows.set(row, line = new Map());
      line.set(col, cell);
      sheet.lastRow = Math.max(sheet.lastRow, row);
      sheet.lastCol = Math.max(sheet.lastCol, col);
    }
    for (const range of arrays) forCells(sheet, range, (cell) => { cell.locked = true; });
    for (const merge of xml.matchAll(/<mergeCell\s([^>]*)>/g)) { const range = parseRange(attribute(merge[1]!, "ref") ?? "", name); if (range) sheet.merges.push(range); }
    for (const relationOf of await relations(zip, relation.path)) {
      if (relationOf.type === "table") {
        const table = /<table\s([^>]*)>/.exec(plain((await zip.text(relationOf.path)) ?? ""))?.[1] ?? "";
        const range = parseRange(attribute(table, "ref") ?? "", name);
        if (range && attribute(table, "headerRowCount") !== "0") sheet.tableHeaders.push({ ...range, bottom: range.top });
      }
      if (relationOf.type !== "drawing") continue;
      for (const drawn of await relations(zip, relationOf.path)) {
        if (drawn.type === "chartEx") sheet.otherCharts.push("newer Excel");
        if (drawn.type !== "chart") continue;
        const { charts, others } = readCharts(plain((await zip.text(drawn.path)) ?? ""));
        sheet.charts.push(...charts);
        sheet.otherCharts.push(...others);
      }
    }
    sheets.push(sheet);
  }
  if (!sheets.length) throw new Error("This workbook has no worksheets.");
  return { sheets, formats, date1904: /^(?:1|true)$/.test(attribute(/<workbookPr\b([^>]*)>/.exec(book)?.[1] ?? "", "date1904") ?? "") };
}

function forCells(sheet: Sheet, range: Range, visit: (cell: Cell, row: number, col: number) => void) {
  for (const [row, line] of sheet.rows) if (row >= range.top && row <= range.bottom) for (const [col, cell] of line) if (col >= range.left && col <= range.right) visit(cell, row, col);
}
export const inRange = (range: Range, row: number, col: number): boolean => row >= range.top && row <= range.bottom && col >= range.left && col <= range.right;

/** A sheet as rows of the text Excel shows, from its first filled row and column; blank rows inside stay. */
export function sheetRecords(sheet: Sheet, workbook: Workbook): string[][] {
  if (!sheet.rows.size) return [];
  let top = Infinity;
  let left = Infinity;
  for (const [row, line] of sheet.rows) { top = Math.min(top, row); for (const col of line.keys()) left = Math.min(left, col); }
  const records: string[][] = [];
  for (let row = top; row <= sheet.lastRow; row++) {
    const line = sheet.rows.get(row);
    if (!line) continue;
    records.push(Array.from({ length: sheet.lastCol - left + 1 }, (_, i) => displayCell(line.get(left + i), workbook)));
  }
  return records;
}

/**
 * A sheet as a table for reading. Its first row names the columns when the cells filled in
 * it do; a blank one over a spacer column says nothing either way.
 */
export function sheetTable(sheet: Sheet, workbook: Workbook): Table {
  const records = sheetRecords(sheet, workbook);
  const first = records[0] ?? [];
  const named = first.flatMap((cell, i) => cell.trim() ? [i] : []);
  return tableOf(records, ",", named.length * 2 >= first.length && detectHeader(records.map((record) => named.map((i) => record[i]!))));
}

/** The charts with their points taken from the cells they point at, so they follow an edit. */
export function liveCharts(sheet: Sheet, workbook: Workbook): Chart[] {
  const cellsAt = (ref: string | undefined): (Cell | undefined)[] | null => {
    const range = ref ? parseRange(ref, sheet.name) : null;
    const from = range && workbook.sheets.find((candidate) => candidate.name.toLowerCase() === range.sheet.toLowerCase());
    if (!range || !from) return null;
    const cells: (Cell | undefined)[] = [];
    for (let row = range.top; row <= Math.min(range.bottom, range.top + 9_999); row++) for (let col = range.left; col <= Math.min(range.right, range.left + 9_999); col++) cells.push(from.rows.get(row)?.get(col));
    return cells;
  };
  return sheet.charts.map((chart) => ({
    ...chart,
    series: chart.series.map((series) => {
      const name = cellsAt(series.nameRef);
      const categories = cellsAt(series.categoriesRef);
      const values = cellsAt(series.valuesRef);
      return {
        ...series,
        name: name ? name.map((cell) => displayCell(cell, workbook)).filter(Boolean).join(" ") : series.name,
        categories: categories ? categories.map((cell) => chart.kind === "scatter" && typeof cell?.value === "number" ? String(cell.value) : displayCell(cell, workbook)) : series.categories,
        values: values ? values.map((cell) => typeof cell?.value === "number" ? cell.value : null) : series.values,
        format: workbook.formats[values?.find((cell) => typeof cell?.value === "number")?.style ?? 0],
      };
    }),
  }));
}

/** What typing something into a cell means: a formula, a number, a date, a truth value, or text. */
export function parseInput(typed: string, date1904 = false): { value: CellInput; formula?: string; format?: string } {
  const text = typed.trim();
  if (!text) return { value: null };
  if (typed.startsWith("'")) return { value: typed.slice(1) };
  if (text.startsWith("=") && text.length > 1) return { value: null, formula: text.slice(1) };
  if (/^(?:true|false)$/i.test(text)) return { value: /^t/i.test(text) };
  const day = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (day) {
    const at = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])));
    if (at.getUTCDate() === Number(day[3]) && Number(day[1]) >= 1901) return { value: at.getTime() / 86_400_000 + 25_569 - (date1904 ? 1462 : 0), format: "yyyy-mm-dd" };
  }
  const number = /^([-+]?)(\$?)(\d{1,3}(?:,\d{3})+|\d*)(\.\d+)?(?:[eE]([-+]?\d{1,3}))?(%?)$/.exec(text);
  // 00420 is a code, not four hundred and twenty; and past 15 digits a number would change.
  if (number && (number[3] || number[4]) && !/^0\d/.test(number[3]!) && (number[3]! + (number[4] ?? "")).replace(/\D/g, "").length <= 15) {
    const value = Number(`${number[1]}${number[3]!.replace(/,/g, "")}${number[4] ?? ""}${number[5] ? `e${number[5]}` : ""}`);
    if (Number.isFinite(value)) {
      if (number[6]) return { value: Number((value / 100).toPrecision(15)), format: number[4] ? "0.00%" : "0%" };
      return { value, ...number[2] ? { format: number[4] ? "\"$\"#,##0.00" : "\"$\"#,##0" } : number[3]!.includes(",") ? { format: number[4] ? "#,##0.00" : "#,##0" } : {} };
    }
  }
  return { value: typed };
}

/** What the edit box shows for a cell: the formula, or the value with every digit. */
export function inputText(cell: Cell | undefined, workbook: Pick<Workbook, "formats" | "date1904">): string {
  if (!cell) return "";
  if (cell.formula !== undefined) return `=${cell.formula}`;
  if (cell.value === null) return "";
  if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
  if (typeof cell.value === "number") {
    const format = workbook.formats[cell.style] ?? "General";
    if (isDateFormat(format) && Number.isInteger(cell.value) && cell.value > 0) return formatNumber(cell.value, "yyyy-mm-dd", workbook.date1904);
    if (skeleton(format).includes("%")) return `${trimNumber(Number((cell.value * 100).toPrecision(15)))}%`;
    return trimNumber(cell.value);
  }
  // Text that would be read as something else is shown the way Excel asks for it.
  const again = parseInput(cell.value);
  return again.value === cell.value && again.formula === undefined ? cell.value : `'${cell.value}`;
}

export interface CellChange { sheet: string; row: number; col: number; cell: Cell | null }

/**
 * The workbook with these cells written into it. `formats` may be longer than the file's:
 * a format past the end (a typed percentage in a plain cell) is added to its styles, based
 * on the style named in `basedOn`. Excel recalculates the file when it next opens it.
 */
export async function patchWorkbook(bytes: Uint8Array, workbook: Workbook, changes: CellChange[], basedOn: Map<number, number> = new Map()): Promise<Uint8Array> {
  if (!changes.length) return bytes;
  const zip = new Zip(bytes);
  const parts = new Map<string, string | null>();
  const bySheet = new Map<string, CellChange[]>();
  for (const change of changes) bySheet.set(change.sheet, [...bySheet.get(change.sheet) ?? [], change]);
  for (const [name, list] of bySheet) {
    const sheet = workbook.sheets.find((candidate) => candidate.name === name);
    const xml = sheet && await zip.text(sheet.path);
    if (!sheet || !xml) throw new Error(`The sheet ${name} is not in this file.`);
    parts.set(sheet.path, patchSheet(xml, list));
  }
  if (basedOn.size) {
    const path = (await relations(zip, "xl/workbook.xml")).find((item) => item.type === "styles")?.path ?? "xl/styles.xml";
    parts.set(path, addFormats((await zip.text(path)) ?? "", workbook.formats, basedOn));
  }
  // The order to calculate in names every formula cell; Excel makes a new one when it is not there.
  if (zip.names().includes("xl/calcChain.xml")) {
    parts.set("xl/calcChain.xml", null);
    for (const [path, pattern] of [["[Content_Types].xml", /<Override\b[^>]*calcChain[^>]*\/>/g], ["xl/_rels/workbook.xml.rels", /<Relationship\b[^>]*calcChain[^>]*\/>/g]] as const) parts.set(path, ((await zip.text(path)) ?? "").replace(pattern, ""));
  }
  const root = (await relations(zip, "")).find((item) => item.type === "officeDocument")?.path ?? "xl/workbook.xml";
  const book = (await zip.text(root)) ?? "";
  const calc = /<calcPr\b([^>]*?)\/?>/.exec(book);
  parts.set(root, calc ? book.replace(calc[0], () => `<calcPr${calc[1]!.replace(/\s+fullCalcOnLoad="[^"]*"/, "")} fullCalcOnLoad="1"${calc[0].endsWith("/>") ? "/" : ""}>`)
    : book.replace(/(<\/definedNames>|<\/externalReferences>|<\/functionGroups>|<\/sheets>)(?![\s\S]*(?:<\/definedNames>|<\/externalReferences>|<\/functionGroups>|<\/sheets>))/, "$1<calcPr fullCalcOnLoad=\"1\"/>"));
  return replaceInZip(bytes, parts);
}

function cellXml(row: number, col: number, cell: Cell): string {
  const { value, formula, error, style } = cell;
  const at = `r="${cellName(row, col)}"${style ? ` s="${style}"` : ""}`;
  const f = formula === undefined ? "" : `<f>${encodeEntities(formula)}</f>`;
  if (value === null) return f || style ? `<c ${at}${f ? `>${f}</c>` : "/>"}` : "";
  if (typeof value === "number") return `<c ${at}>${f}<v>${value}</v></c>`;
  if (typeof value === "boolean") return `<c ${at} t="b">${f}<v>${value ? 1 : 0}</v></c>`;
  if (error) return `<c ${at} t="e">${f}<v>${encodeEntities(value)}</v></c>`;
  if (f) return `<c ${at} t="str">${f}<v>${encodeEntities(value)}</v></c>`;
  return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${encodeEntities(value.slice(0, 32_767))}</t></is></c>`;
}

function patchSheet(xml: string, changes: CellChange[]): string {
  const data = /<sheetData\s*(?:\/>|>([\s\S]*?)<\/sheetData>)/.exec(xml);
  if (!data) throw new Error("This workbook was written in a form readm3 can read but not change.");
  const wanted = new Map<number, Map<number, Cell | null>>();
  for (const { row, col, cell } of changes) {
    let line = wanted.get(row);
    if (!line) wanted.set(row, line = new Map());
    line.set(col, cell);
  }
  // Cells that borrow a formula from one being changed get it written out first.
  const groups = new Map<string, { formula: string; row: number; col: number }>();
  const broken = new Set<string>();
  const source = data[1] ?? "";
  if (/t="shared"/.test(source)) for (const { row, col, tag: _, inner } of walkCells(source)) {
    const f = /<f\b([^>]*)>([\s\S]*?)<\/f>/.exec(inner);
    const group = f && attribute(f[1]!, "t") === "shared" ? attribute(f[1]!, "si") : undefined;
    if (group === undefined || !f![2]) continue;
    groups.set(group, { formula: decodeEntities(f![2]), row, col });
    if (wanted.get(row)?.has(col)) broken.add(group);
  }
  const unshare = (inner: string, row: number, col: number) => inner.replace(/<f\b([^>]*?)\/>|<f\b([^>]*)><\/f>/, (whole, a?: string, b?: string) => {
    const group = attribute(a ?? b ?? "", "si") ?? "";
    const master = groups.get(group);
    return master && broken.has(group) ? `<f>${encodeEntities(shiftFormula(master.formula, row - master.row, col - master.col))}</f>` : whole;
  });
  const lines: { row: number; xml: string }[] = [];
  let at = 0;
  let left = Infinity;
  let right = 0;
  for (const line of source.matchAll(ROW)) {
    at = Number(attribute(line[1]!, "r") ?? at + 1);
    const edits = wanted.get(at);
    wanted.delete(at);
    if (!edits && !broken.size) { lines.push({ row: at, xml: attribute(line[1]!, "r") ? line[0] : line[0].replace("<row", `<row r="${at}"`) }); continue; }
    const cells = new Map<number, string>();
    let col = 0;
    for (const cell of (line[2] ?? "").matchAll(CELL)) {
      const where = parseCellName(attribute(cell[1]!, "r") ?? "");
      col = where?.col ?? col + 1;
      const whole = where ? cell[0] : cell[0].replace("<c", `<c r="${cellName(at, col)}"`);
      cells.set(col, broken.size ? unshare(whole, at, col) : whole);
    }
    for (const [column, cell] of edits ?? []) { const written = cell ? cellXml(at, column, cell) : ""; if (written) cells.set(column, written); else cells.delete(column); }
    // `spans` is a hint about which columns are filled, wrong once one is added.
    const attributes = line[1]!.replace(/\s+spans="[^"]*"/, "");
    const inside = [...cells].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join("");
    lines.push({ row: at, xml: `<row${/\sr="/.test(attributes) ? "" : ` r="${at}"`}${attributes}${inside ? `>${inside}</row>` : "/>"}` });
  }
  for (const [row, edits] of wanted) {
    const inside = [...edits].sort((a, b) => a[0] - b[0]).map(([col, cell]) => cell ? cellXml(row, col, cell) : "").join("");
    if (inside) lines.push({ row, xml: `<row r="${row}">${inside}</row>` });
  }
  lines.sort((a, b) => a.row - b.row);
  let out = `${xml.slice(0, data.index)}<sheetData>${lines.map((line) => line.xml).join("")}</sheetData>${xml.slice(data.index + data[0].length)}`;
  const known = parseRange(attribute(/<dimension\b([^>]*)>/.exec(xml)?.[1] ?? "", "ref") ?? "", "");
  if (known) {
    let { top, bottom } = known;
    left = known.left;
    right = known.right;
    for (const { row, col, cell } of changes) if (cell) { top = Math.min(top, row); bottom = Math.max(bottom, row); left = Math.min(left, col); right = Math.max(right, col); }
    out = out.replace(/(<dimension\b[^>]*ref=")[^"]*"/, `$1${cellName(top, left)}:${cellName(bottom, right)}"`);
  }
  return out;
}

function addFormats(styles: string, formats: string[], basedOn: Map<number, number>): string {
  const list = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles);
  if (!list) throw new Error("This workbook's styles are written in a form readm3 can read but not change.");
  const existing = list[1]!.match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g) ?? [];
  const ids = new Map([...styles.matchAll(/<numFmt\s([^>]*)>/g)].map((match) => [attribute(match[1]!, "formatCode") ?? "", Number(attribute(match[1]!, "numFmtId"))]));
  let next = Math.max(163, ...ids.values()) + 1;
  const named: string[] = [];
  const added = [...basedOn].sort((a, b) => a[0] - b[0]).map(([index, base]) => {
    const format = formats[index]!;
    let id = ids.get(format);
    if (id === undefined) { ids.set(format, id = next++); named.push(`<numFmt numFmtId="${id}" formatCode="${encodeEntities(format)}"/>`); }
    const xf = existing[base] ?? `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`;
    return xf.replace(/^<xf\b([^>]*?)(\/?)>/, (_, attributes: string, slash: string) => `<xf${attributes.replace(/\s+(?:numFmtId|applyNumberFormat)="[^"]*"/g, "")} numFmtId="${id}" applyNumberFormat="1"${slash}>`);
  });
  let out = styles.replace(list[0], () => `<cellXfs count="${existing.length + added.length}">${list[1]}${added.join("")}</cellXfs>`);
  if (named.length) {
    const block = /<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/.exec(out);
    if (block) out = out.replace(block[0], () => `<numFmts count="${(block[1]!.match(/<numFmt\s/g) ?? []).length + named.length}">${block[1]}${named.join("")}</numFmts>`);
    else out = out.replace(/<styleSheet\b[^>]*>/, (tag) => `${tag}<numFmts count="${named.length}">${named.join("")}</numFmts>`);
  }
  return out;
}
