/**
 * A spreadsheet from the tables in a question or in the files it is about: an Excel
 * workbook (.xlsx), one sheet per table, with real Excel charts beside the data.
 *
 * No model is involved. The table is found in the text (pasted from a web page, CSV,
 * a Markdown table, aligned columns), its header row names the columns, and numbers,
 * money, percentages and dates become typed cells, so every value is the one in the
 * text and a formula can use it. The file is OOXML written here, with no dependency.
 */
import { crc32, deflateRawSync } from "node:zlib";
import { detectHeader, inferType, isTableName, letterName, looksLikeTable, parseRecords, parseTable, toNumber, type Column } from "../src/csv.ts";

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const MAX_SHEETS = 20;
const MAX_CHARTS = 6;
/** Bars past this many cannot be told apart; a line can carry more. */
const MAX_BARS = 30;
const MAX_POINTS = 1_000;

export interface NamedTable { title: string; columns: Column[]; rows: string[][]; }
export type ChartKind = "bar" | "line" | "pie";
export interface WorkbookFile { name: string; mime: string; data: string; }

/**
 * Whether a question asks for a spreadsheet or a chart to be made, rather than asking
 * about one. "xsl" is how people type xlsx; an XSLT stylesheet is something else.
 */
export function wantsWorkbook(question: string): boolean {
  // The request is prose; the pasted table under it must not decide (a column may be called "Graph").
  const words = question.split(/\r?\n/).filter((line) => !/\t|\|/.test(line)).join("\n");
  if (/stylesheet|xslt/i.test(words)) return false;
  // Clause by clause: "Why is there no file? Make an xlsx" is a request, "How do I make a chart?" is not.
  return words.split(/[.?!:;]+\s+|\n/).some((clause) =>
    /(?:^|[^a-z])(?:xlsx?|xsl|excel|spreadsheets?|workbooks?|charts?|graphs?)(?![a-z])/i.test(clause)
    && !/^\s*(?:how|why|what|where|when|who|which|does|do|did|is|are|was|were)\b/i.test(clause)
    && /mak(?:e|ing)|creat|build|generat|export|convert|turn|giv(?:e|ing)|produc|draw|plot|sav(?:e|ing)|download|need|want|pars|\b(?:as|to|into|in)\s+(?:an?\s+)?\.?(?:xlsx?|xsl|excel|spreadsheet)/i.test(clause));
}

export function chartKind(question: string): ChartKind | undefined {
  const found = question.match(/\b(pie|line|bar)[\s-]+(?:charts?|graphs?)/i)?.[1]?.toLowerCase();
  return found as ChartKind | undefined;
}

/** The heading above a table: a Markdown heading, a [bracketed] title, or one short line. */
function titleAbove(lines: string[], at: number): string {
  let seen = 0;
  for (let i = at - 1; i >= 0 && seen < 4; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    seen++;
    if (/\t|\|/.test(line)) return "";
    if (line.length > 60 || /[.:;?!,]$/.test(line)) continue;
    const title = line.replace(/^#+\s*/, "").replace(/^\[\s*(.*?)\s*\]$/, "$1").replace(/[*_`]/g, "").trim();
    if (title) return title;
  }
  return "";
}

function tableFrom(records: string[][], title: string, header = detectHeader(records)): NamedTable | null {
  const clean = records.map((record) => record.map((cell) => cell.trim()));
  const body = header ? clean.slice(1) : clean;
  const width = Math.max(...clean.map((record) => record.length));
  if (width < 2 || !body.length) return null;
  const rows = body.map((record) => [...record, ...Array<string>(width - record.length).fill("")]);
  const columns = Array.from({ length: width }, (_, c): Column => ({
    name: (header && clean[0]![c]) || letterName(c), type: inferType(rows.map((row) => row[c]!)),
  }));
  return { title, columns, rows };
}

const pipeCells = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|").replace(/[*`]/g, ""));
const PIPE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** Every table in a text, in order: Markdown, tab-separated, CSV, and columns lined up with spaces. */
export function findTables(text: string): NamedTable[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const found: NamedTable[] = [];
  const add = (table: NamedTable | null) => { if (table) found.push(table); };
  /** The end of the run of lines from `at` that all split into the same number of cells. */
  const run = (at: number, split: (line: string) => number) => {
    const cells = split(lines[at]!);
    if (cells < 2) return at;
    let end = at + 1;
    // A blank line inside a pasted table is spacing; one with nothing like it after is the end.
    for (let i = end; i < lines.length; i++) {
      if (!lines[i]!.trim()) continue;
      if (split(lines[i]!) !== cells) break;
      end = i + 1;
    }
    return end;
  };
  const tabs = (line: string) => line.split("\t").length;
  const spaced = (line: string) => line.trim().split(/ {2,}/).length;
  const filled = (from: number, to: number) => lines.slice(from, to).filter((line) => line.trim());
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    if (line.includes("|") && PIPE_RULE.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("|")) {
      let end = i + 2;
      while (end < lines.length && lines[end]!.includes("|")) end++;
      add(tableFrom([line, ...lines.slice(i + 2, end)].map(pipeCells), titleAbove(lines, i), true));
      i = end;
      continue;
    }
    let end = run(i, tabs);
    if (filled(i, end).length >= 2) {
      add(tableFrom(filled(i, end).map((row) => row.split("\t")), titleAbove(lines, i)));
      i = end;
      continue;
    }
    let taken = false;
    for (const delimiter of [",", ";"] as const) {
      end = run(i, (row) => parseRecords(row, delimiter)[0]?.length ?? 0);
      const block = filled(i, end);
      if (block.length >= 3 && looksLikeTable(block.join("\n"))) {
        add(tableFrom(block.map((row) => parseRecords(row, delimiter)[0]!), titleAbove(lines, i)));
        taken = true;
        break;
      }
    }
    if (!taken) {
      end = run(i, spaced);
      const block = filled(i, end);
      if (block.length >= 3) { add(tableFrom(block.map((row) => row.trim().split(/ {2,}/)), titleAbove(lines, i))); taken = true; }
    }
    i = taken ? end : i + 1;
  }
  return found;
}

const baseName = (path: string) => path.split("/").at(-1)!.replace(/\.[^.]+$/, "");

/** The tables in one file: a CSV is one table; prose is searched; code is left alone. */
function fileTables(file: { path: string; text: string }): NamedTable[] {
  if (isTableName(file.path)) {
    const table = parseTable(file.text, { name: file.path });
    return table.rows.length && table.columns.length > 1 ? [{ title: baseName(file.path), columns: table.columns, rows: table.rows }] : [];
  }
  if (!/\.(?:md|markdown|mdx|txt|text|log)$/i.test(file.path) && /\.[^/]+$/.test(file.path)) return [];
  return findTables(file.text).map((table) => ({ ...table, title: table.title || baseName(file.path) }));
}

/**
 * The tables a question means: the one pasted into it, else those of a file it names,
 * else the ones in the last turn that had any, else every table in the files.
 */
export function chooseTables(question: string, files: { path: string; text: string }[], history: { question: string; answer: string }[] = []): NamedTable[] {
  const pasted = findTables(question);
  if (pasted.length) return pasted;
  const asked = question.toLowerCase();
  const named = files.filter((file) => asked.includes(file.path.split("/").at(-1)!.toLowerCase())).flatMap(fileTables);
  if (named.length) return named;
  for (const turn of [...history].reverse()) {
    const earlier = [...findTables(turn.question), ...findTables(turn.answer)];
    if (earlier.length) return earlier;
  }
  return files.flatMap(fileTables);
}

// XML 1.0 has no way to write most control characters, or half of a surrogate pair.
const xml = (text: string) => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

const CURRENCIES = ["$", "€", "£", "¥"];
const FORMATS = ["General", "#,##0", "#,##0.00", "0%", "0.0%", "yyyy-mm-dd", "yyyy-mm-dd hh:mm:ss",
  ...CURRENCIES.flatMap((sign) => [`"${sign}"#,##0`, `"${sign}"#,##0.00`, `"${sign}"#,##0.0000`])];

const decimals = (cell: string) => cell.match(/\.(\d+)/)?.[1]!.length ?? 0;

/** A cell as Excel stores it, or null to keep it as text (a code such as 00420 or a 17-digit id is not a number). */
function cellNumber(cell: string, type: Column["type"]): number | null {
  const value = cell.trim();
  if (type === "number") {
    const digits = value.replace(/[^\d]/g, "");
    if (/^[-+]?0\d/.test(value) || digits.length > 15) return null;
    const number = toNumber(value);
    return Number.isFinite(number) ? value.endsWith("%") ? number / 100 : number : null;
  }
  if (type === "date") {
    // Only the unambiguous form; 03/04/2026 is two different days, so it stays as written.
    const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/)?.slice(1).map((part) => Number(part ?? 0));
    if (!parts || parts[0]! < 1901) return null;
    const at = Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!, parts[3], parts[4], parts[5]);
    return new Date(at).getUTCDate() === parts[2] ? at / 86_400_000 + 25_569 : null;
  }
  return null;
}

/** One number format per column, so a column of money lines up. */
function formatOf(column: Column, cells: string[]): number {
  const values = cells.map((cell) => cell.trim()).filter(Boolean);
  const places = values.reduce((most, cell) => Math.max(most, decimals(cell)), 0);
  if (column.type === "date") return FORMATS.indexOf(values.some((cell) => cell.includes(":")) ? "yyyy-mm-dd hh:mm:ss" : "yyyy-mm-dd");
  if (column.type !== "number" || !values.length) return 0;
  if (values.every((cell) => cell.endsWith("%"))) return FORMATS.indexOf(places ? "0.0%" : "0%");
  const sign = CURRENCIES.find((mark) => values.every((cell) => cell.replace(/^[-+]/, "").startsWith(mark)));
  if (sign) return FORMATS.indexOf(`"${sign}"#,##0${places > 2 ? ".0000" : places ? ".00" : ""}`);
  // Commas only where the text had them: 2026 is a year, not 2,026.
  if (places > 2) return 0;
  return values.some((cell) => cell.includes(",")) ? FORMATS.indexOf(places ? "#,##0.00" : "#,##0") : 0;
}

export interface Chart { kind: ChartKind; category: number; value: number; points: number; title: string; }

/** What is worth charting: each measure against the column that names the rows. */
export function chartsFor(table: NamedTable, kind?: ChartKind): Chart[] {
  const { columns, rows } = table;
  if (rows.length < 2) return [];
  const numbers = columns.map((column, c) => rows.map((row) => cellNumber(row[c]!, column.type)));
  const counting = (c: number) => numbers[c]!.every((value, i) => value !== null && value === numbers[c]![0]! + i);
  const measures = columns.flatMap((column, c) => {
    if (column.type !== "number" || /^(?:#|no\.?|nr\.?|rank|row|index|id|year)$/i.test(column.name) || /(?:^|[\s_])id$/i.test(column.name)) return [];
    const known = numbers[c]!.filter((value) => value !== null);
    // A row counter, or a column that never changes, says nothing as a chart.
    return known.length < 2 || new Set(known).size < 2 || (c === 0 && counting(c)) ? [] : [c];
  });
  const dates = columns.findIndex((column, c) => column.type === "date" && numbers[c]!.some((value) => value !== null));
  const year = columns.findIndex((column) => /^year$/i.test(column.name));
  const texts = columns.findIndex((column) => column.type === "text");
  const time = dates >= 0 ? dates : year;
  const category = time >= 0 && new Set(rows.map((row) => row[time])).size === rows.length ? time
    : texts >= 0 ? texts : time >= 0 ? time : columns.findIndex((_, c) => !measures.includes(c));
  if (category < 0) return [];
  return measures.filter((c) => c !== category).slice(0, MAX_CHARTS).map((value) => {
    // Slices are parts of a whole, so a pie of negative numbers is drawn as bars.
    const chosen = kind === "pie" && numbers[value]!.some((n) => n !== null && n < 0) ? "bar" : kind ?? (category === time ? "line" : "bar");
    const points = Math.min(rows.length, chosen === "line" ? MAX_POINTS : MAX_BARS);
    const name = `${columns[value]!.name} by ${columns[category]!.name}`;
    return { kind: chosen, category, value, points, title: points < rows.length ? `${name} (first ${points} rows)` : name };
  });
}

function sheetNames(tables: NamedTable[]): string[] {
  const used = new Set<string>(["history"]);
  return tables.map((table, i) => {
    const base = table.title.replace(/[[\]:*?/\\\u0000-\u001F]/g, " ").replace(/\s+/g, " ").trim().replace(/^'+|'+$/g, "") || `Table ${i + 1}`;
    let name = base.slice(0, 31).trim();
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 30 - String(n).length).trim()} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

function sheetXml(table: NamedTable, formats: number[], drawing: boolean): string {
  const { columns, rows } = table;
  const last = `${letterName(columns.length - 1)}${rows.length + 1}`;
  const text = (ref: string, value: string, style: number) => `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(value.slice(0, 32_767))}</t></is></c>`;
  const widths = columns.map((column, c) => {
    const longest = rows.slice(0, 1000).reduce((most, row) => Math.max(most, row[c]!.length), column.name.length + 3);
    return `<col min="${c + 1}" max="${c + 1}" width="${Math.min(60, longest + 2)}" customWidth="1"/>`;
  }).join("");
  const body = rows.map((row, r) => `<row r="${r + 2}">${row.map((cell, c) => {
    if (!cell.trim()) return "";
    const ref = `${letterName(c)}${r + 2}`;
    const number = cellNumber(cell, columns[c]!.type);
    return number === null ? text(ref, cell, 0) : `<c r="${ref}" s="${formats[c]}"><v>${number}</v></c>`;
  }).join("")}</row>`).join("");
  return `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><dimension ref="A1:${last}"/>`
    + `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + `<cols>${widths}</cols><sheetData><row r="1">${columns.map((column, c) => text(`${letterName(c)}1`, column.name, FORMATS.length)).join("")}</row>${body}</sheetData>`
    + `<autoFilter ref="A1:${last}"/>${drawing ? `<drawing r:id="rId1"/>` : ""}</worksheet>`;
}

const PALETTE = ["2563EB", "0D9488", "D97706", "7C3AED", "DC2626", "4D7C0F", "0891B2", "DB2777", "78716C", "FACC15", "1E3A8A", "FB923C"];

function chartXml(table: NamedTable, sheet: string, chart: Chart, formats: number[], index: number): string {
  const { kind, category, value, points } = chart;
  const rows = table.rows.slice(0, points);
  const quoted = `'${sheet.replace(/'/g, "''")}'`;
  const range = (c: number) => xml(`${quoted}!$${letterName(c)}$2:$${letterName(c)}$${points + 1}`);
  const color = PALETTE[index % PALETTE.length]!;
  const fill = `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
  // The values are cached in the chart too, so a preview that never opens the sheet still draws it.
  const labels = rows.map((row, i) => `<c:pt idx="${i}"><c:v>${xml(row[category]!)}</c:v></c:pt>`).join("");
  const values = rows.map((row, i) => {
    const number = cellNumber(row[value]!, table.columns[value]!.type);
    return number === null ? "" : `<c:pt idx="${i}"><c:v>${number}</c:v></c:pt>`;
  }).join("");
  const format = xml(FORMATS[formats[value]!]!);
  const dated = table.columns[category]!.type === "date" && rows.every((row) => cellNumber(row[category]!, "date") !== null);
  const cat = dated
    ? `<c:numRef><c:f>${range(category)}</c:f><c:numCache><c:formatCode>${xml(FORMATS[formats[category]!]!)}</c:formatCode><c:ptCount val="${points}"/>${rows.map((row, i) => `<c:pt idx="${i}"><c:v>${cellNumber(row[category]!, "date")}</c:v></c:pt>`).join("")}</c:numCache></c:numRef>`
    : `<c:strRef><c:f>${range(category)}</c:f><c:strCache><c:ptCount val="${points}"/>${labels}</c:strCache></c:strRef>`;
  const slices = kind === "pie" ? rows.map((_, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${PALETTE[i % PALETTE.length]}"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`).join("") : "";
  const shape = kind === "line" ? `<c:spPr><a:ln w="28575" cap="rnd">${fill}<a:round/></a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker>`
    : kind === "bar" ? `<c:spPr>${fill}</c:spPr><c:invertIfNegative val="0"/>` : slices;
  const shown = kind !== "line" && points <= 20;
  const show = (on: boolean, percent = false) => `<c:showLegendKey val="0"/><c:showVal val="${on ? 1 : 0}"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="${percent ? 1 : 0}"/><c:showBubbleSize val="0"/>`;
  const series = `<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>${xml(`${quoted}!$${letterName(value)}$1`)}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xml(table.columns[value]!.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>${shape}`
    + `<c:dLbls>${show(shown && kind === "bar", shown && kind === "pie")}</c:dLbls>`
    + `<c:cat>${cat}</c:cat><c:val><c:numRef><c:f>${range(value)}</c:f><c:numCache><c:formatCode>${format}</c:formatCode><c:ptCount val="${points}"/>${values}</c:numCache></c:numRef></c:val>${kind === "line" ? `<c:smooth val="0"/>` : ""}</c:ser>`;
  const quiet = `<a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln>`;
  // Bars lie on their side so long names stay readable, first row at the top.
  const bar = kind === "bar";
  const axes = kind === "pie" ? "" : `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${bar ? "maxMin" : "minMax"}"/></c:scaling><c:delete val="0"/><c:axPos val="${bar ? "l" : "b"}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/><c:spPr>${quiet}</c:spPr><c:crossAx val="2"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`
    + `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${bar ? "b" : "l"}"/><c:majorGridlines><c:spPr>${quiet}</c:spPr></c:majorGridlines><c:numFmt formatCode="${format}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="1"/><c:crosses val="${bar ? "max" : "autoZero"}"/><c:crossBetween val="between"/></c:valAx>`;
  const plot = kind === "pie" ? `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
    : bar ? `<c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="50"/><c:axId val="1"/><c:axId val="2"/></c:barChart>`
      : `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>`;
  return `${HEAD}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"><c:roundedCorners val="0"/><c:chart>`
    + `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:pPr><a:defRPr sz="1300" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="1300" b="1"/><a:t>${xml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    + `<c:plotArea><c:layout/>${plot}${axes}</c:plotArea>${kind === "pie" ? `<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>` : ""}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
}

/** The charts stacked to the right of the data, each as tall as its bars need. */
function drawingXml(charts: Chart[], column: number): string {
  let row = 1;
  const anchors = charts.map((chart, i) => {
    const height = chart.kind === "bar" ? Math.max(14, Math.ceil(chart.points * 1.3) + 5) : 18;
    const from = row;
    row += height + 1;
    return `<xdr:twoCellAnchor><xdr:from><xdr:col>${column}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${column + 11}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from + height}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`
      + `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}" descr="${xml(chart.title)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId${i + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
  }).join("");
  return `${HEAD}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">${anchors}</xdr:wsDr>`;
}

const rels = (items: [type: string, target: string][]) => `${HEAD}<Relationships xmlns="${PACKAGE_REL}">${items.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`;

function stylesXml(): string {
  const formats = FORMATS.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(code)}"/>`).join("");
  const cells = FORMATS.map((_, i) => `<xf numFmtId="${i ? 164 + i : 0}" fontId="0" fillId="0" borderId="0" xfId="0"${i ? ` applyNumberFormat="1"` : ""}/>`).join("");
  return `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="${FORMATS.length}">${formats}</numFmts>`
    + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font></fonts>`
    + `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill></fills>`
    + `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
    + `<cellXfs count="${FORMATS.length + 1}">${cells}<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

/** A zip archive, every file deflated, with the checksums Excel insists on. */
function zip(files: [name: string, text: string][]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    // Version, flags, method, time, date (1980-01-01), checksum, sizes, name length, extra length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(0x0800, 2);
    shared.writeUInt16LE(8, 4);
    shared.writeUInt16LE(0x21, 8);
    shared.writeUInt32LE(crc32(raw), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(raw.length, 18);
    shared.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), shared, nameBytes, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), shared, tail, nameBytes]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** The workbook, and which charts each sheet got. */
export function buildWorkbook(tables: NamedTable[], kind?: ChartKind): { bytes: Buffer; sheets: { name: string; charts: Chart[] }[] } {
  const names = sheetNames(tables);
  const files: [string, string][] = [];
  const types: string[] = [];
  const part = (path: string, type: string, text: string) => {
    files.push([path, text]);
    types.push(`<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`);
  };
  part("xl/workbook.xml", "spreadsheetml.sheet.main", `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`);
  files.push(["xl/_rels/workbook.xml.rels", rels([...names.map((_, i): [string, string] => ["worksheet", `worksheets/sheet${i + 1}.xml`]), ["styles", "styles.xml"]])]);
  part("xl/styles.xml", "spreadsheetml.styles", stylesXml());
  let count = 0;
  let drawings = 0;
  const sheets = tables.map((table, i) => {
    const charts = chartsFor(table, kind);
    const formats = table.columns.map((column, c) => formatOf(column, table.rows.map((row) => row[c]!)));
    part(`xl/worksheets/sheet${i + 1}.xml`, "spreadsheetml.worksheet", sheetXml(table, formats, charts.length > 0));
    if (charts.length) {
      drawings++;
      files.push([`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, rels([["drawing", `../drawings/drawing${drawings}.xml`]])]);
      part(`xl/drawings/drawing${drawings}.xml`, "drawing", drawingXml(charts, table.columns.length + 1));
      const targets = charts.map((chart, n): [string, string] => {
        count++;
        part(`xl/charts/chart${count}.xml`, "drawingml.chart", chartXml(table, names[i]!, chart, formats, n));
        return ["chart", `../charts/chart${count}.xml`];
      });
      files.push([`xl/drawings/_rels/drawing${drawings}.xml.rels`, rels(targets)]);
    }
    return { name: names[i]!, charts };
  });
  const bytes = zip([
    ["[Content_Types].xml", `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types.join("")}</Types>`],
    ["_rels/.rels", rels([["officeDocument", "xl/workbook.xml"]])],
    ...files,
  ]);
  return { bytes, sheets };
}

/** The file to download and the words that go with it. */
export function workbookAnswer(found: NamedTable[], question: string): { answer: string; file: WorkbookFile } {
  const tables = found.slice(0, MAX_SHEETS);
  const { bytes, sheets } = buildWorkbook(tables, chartKind(question));
  const slug = (tables[0]!.title.normalize("NFKD").toLowerCase().match(/[a-z0-9]+/g) ?? ["table"]).join("-").slice(0, 60);
  const name = `${slug}.xlsx`;
  const lines = tables.map((table, i) => {
    const charts = sheets[i]!.charts.map((chart) => chart.title);
    const rows = table.rows.length;
    return `${tables.length > 1 ? "- " : ""}${sheets[i]!.name}: ${rows.toLocaleString("en-US")} row${rows === 1 ? "" : "s"}; columns ${table.columns.map((column) => column.name).join(", ")}. ${charts.length ? `Chart${charts.length === 1 ? "" : "s"}: ${charts.join("; ")}.` : "No chart: there is no column of numbers that varies to draw."}`;
  });
  const left = found.length - tables.length;
  if (left) lines.push(`${left.toLocaleString("en-US")} more table${left === 1 ? " was" : "s were"} left out; a workbook here holds up to ${MAX_SHEETS}. Ask about one file or folder to get the rest.`);
  return { answer: `Made ${name}.\n${lines.join("\n")}`, file: { name, mime: XLSX_MIME, data: bytes.toString("base64") } };
}
