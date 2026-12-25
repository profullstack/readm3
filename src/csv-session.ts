/**
 * A CSV or TSV edited cell by cell. Its cells are text and stay text: 00420 keeps its
 * zeros and "=A1" is three characters, because that is all a CSV can hold. Lines nobody
 * touched are written back exactly as they were, quotes, blank lines, line endings and all.
 */
import { parseRecords, quoteField, sniffDelimiter, type Delimiter } from "./csv.ts";
import type { Cell, Sheet, Workbook } from "./xlsx.ts";
import type { Edit, GridSession, Position } from "./workbook-session.ts";

/** A record as it is in the file (without its line ending) and as cells. */
interface Line { raw: string; end: string; read: string[]; cells: string[] }
interface Change { row: number; col: number; before: string; after: string }

function splitLines(text: string, delimiter: Delimiter): Line[] {
  const lines: Line[] = [];
  let start = 0;
  let quoted = false;
  let fresh = true;
  const push = (to: number, end: string) => {
    const raw = text.slice(start, to);
    const read = parseRecords(raw, delimiter)[0] ?? [];
    lines.push({ raw, end, read, cells: [...read] });
    start = to + end.length;
    fresh = true;
  };
  // The same rules as parseRecords: a quote opens a field only at its start.
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) { if (ch === "\"") { if (text[i + 1] === "\"") i++; else quoted = false; } continue; }
    if (ch === "\"" && fresh) { quoted = true; fresh = false; continue; }
    if (ch === "\n" || ch === "\r") { const end = ch === "\r" && text[i + 1] === "\n" ? "\r\n" : ch; push(i, end); i += end.length - 1; continue; }
    fresh = ch === delimiter;
  }
  if (start < text.length) push(text.length, "");
  return lines;
}

export class CsvSession implements GridSession {
  readonly plain = true;
  readonly staleCount = 0;
  readonly delimiter: Delimiter;
  readonly workbook: Workbook;
  private bom: string;
  private lines: Line[];
  private newline: string;
  /** How many lines the file came with, and how the last one ended. */
  private kept: number;
  private firstEnd: string;
  private past: Change[][] = [];
  private future: Change[][] = [];

  constructor(source: string, name?: string) {
    this.bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const text = source.slice(this.bom.length);
    this.delimiter = sniffDelimiter(text, name);
    this.lines = splitLines(text, this.delimiter);
    this.kept = this.lines.length;
    this.firstEnd = this.lines.at(-1)?.end ?? "";
    this.newline = this.lines.find((line) => line.end)?.end ?? "\n";
    const sheet: Sheet = { name: "", path: "", hidden: false, protected: false, rows: new Map(), lastRow: this.lines.length, lastCol: 0, charts: [], otherCharts: [], merges: [], tableHeaders: [] };
    this.workbook = { sheets: [sheet], formats: ["General"], date1904: false };
    this.lines.forEach((line, i) => {
      const cells = new Map<number, Cell>();
      line.cells.forEach((value, c) => { if (value) cells.set(c + 1, { value, style: 0 }); });
      if (cells.size) sheet.rows.set(i + 1, cells);
      sheet.lastCol = Math.max(sheet.lastCol, line.cells.length);
    });
  }

  get sheet(): Sheet { return this.workbook.sheets[0]!; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  cell(at: Position): Cell | undefined { return this.sheet.rows.get(at.row)?.get(at.col); }
  input(at: Position): string { return this.lines[at.row - 1]?.cells[at.col - 1] ?? ""; }
  isStale(): boolean { return false; }
  refusal(at: Position): string | null { return at.row < 1 || at.col < 1 || at.row > 1_048_576 || at.col > 16_384 ? "That is past the edge of the sheet." : null; }
  /** The file's rows that hold anything, in order: what a table of it calls its records. */
  filledRows(): number[] { return this.lines.flatMap((line, i) => line.read.length > 1 || line.read[0] ? [i + 1] : []); }

  private put(row: number, col: number, text: string) {
    while (this.lines.length < row) {
      const last = this.lines.at(-1);
      if (last && !last.end) last.end = this.newline;
      this.lines.push({ raw: "", end: this.newline, read: [], cells: [] });
    }
    const { cells } = this.lines[row - 1]!;
    while (cells.length < col) cells.push("");
    cells[col - 1] = text;
    const line = this.sheet.rows.get(row) ?? new Map<number, Cell>();
    if (text) line.set(col, { value: text, style: 0 }); else line.delete(col);
    if (line.size) this.sheet.rows.set(row, line); else this.sheet.rows.delete(row);
    this.sheet.lastRow = Math.max(this.sheet.lastRow, row);
    this.sheet.lastCol = Math.max(this.sheet.lastCol, col);
  }

  edit(edits: Edit[]): Position[] {
    const step: Change[] = [];
    for (const at of edits) {
      const refused = this.refusal(at);
      if (refused) throw new Error(refused);
      const before = this.input(at);
      if (before !== at.text) step.push({ row: at.row, col: at.col, before, after: at.text });
    }
    if (!step.length) return [];
    this.past.push(step);
    this.future = [];
    return this.apply(step, "after");
  }
  private apply(step: Change[], which: "before" | "after"): Position[] {
    for (const change of which === "before" ? [...step].reverse() : step) this.put(change.row, change.col, change[which]);
    return step.map(({ row, col }) => ({ sheet: "", row, col }));
  }
  undo(): Position[] { const step = this.past.pop(); if (!step) return []; this.future.push(step); return this.apply(step, "before"); }
  redo(): Position[] { const step = this.future.pop(); if (!step) return []; this.past.push(step); return this.apply(step, "after"); }

  /** The file with the changes in it. */
  text(): string {
    const width = this.lines[0]?.read.length ?? 0;
    const out = this.lines.map((line) => {
      const { raw, read, cells } = line;
      // Cells typed past the end of a line and cleared again leave nothing behind.
      let count = cells.length;
      while (count > read.length && !cells[count - 1]) count--;
      if (count === read.length && read.every((cell, i) => cell === cells[i])) return { text: raw, end: line.end };
      // A row that is new gets as many cells as the first has, so every row has the same number.
      const full = read.length ? count : Math.max(count, width);
      const text = Array.from({ length: full }, (_, i) => quoteField(cells[i] ?? "", this.delimiter)).join(this.delimiter);
      return { text, end: line.end };
    });
    // Rows added under the end and emptied again go too; blank lines the file had stay.
    let last = out.length;
    while (last && !this.lines[last - 1]!.read.length && !this.lines[last - 1]!.raw && !out[last - 1]!.text && last > this.kept) last--;
    if (last === this.kept && last && this.lines[last - 1]!.end !== this.firstEnd) out[last - 1]!.end = this.firstEnd;
    return this.bom + out.slice(0, last).map((line) => line.text + line.end).join("");
  }
}
