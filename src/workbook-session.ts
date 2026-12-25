/**
 * Editing a workbook: what is typed goes in, the sk33p engine (WebAssembly, on this
 * device) recalculates, and a save writes back only the cells that changed.
 *
 * A wrong number is worse than none, so the engine has to earn each formula. The file
 * carries the results Excel last calculated; on opening, the engine's are compared with
 * them, and a formula it reads differently (or not at all) keeps Excel's result. When an
 * edit then changes what such a formula depends on, it is left without a value, marked
 * `stale`, for Excel to calculate when it opens the file.
 */
import { cellName, inRange, inputText, parseCellName, parseInput, parseRange, patchWorkbook, readWorkbook, type Cell, type CellChange, type CellInput, type Range, type Sheet, type Workbook } from "./xlsx.ts";

/** @profullstack/sk33p-engine, or anything that calculates the same way. */
export interface Engine {
  fill(sheets: { name: string; cells: [row: number, col: number, value: CellInput][] }[]): [sheet: string, row: number, col: number][];
  set(sheet: string, row: number, col: number, value: CellInput): boolean;
  value(sheet: string, row: number, col: number): { kind: string; value: CellInput };
}

export interface Edit { sheet: string; row: number; col: number; text: string }
export interface Position { sheet: string; row: number; col: number }
/** What the cell grid needs of whatever it edits: a workbook, or a CSV (src/csv-session.ts). */
export interface GridSession {
  readonly workbook: Workbook;
  /** Cells are only text, and a formula is not calculated. */
  readonly plain: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly staleCount: number;
  cell(at: Position): Cell | undefined;
  input(at: Position): string;
  isStale(at: Position): boolean;
  refusal(at: Position): string | null;
  edit(edits: Edit[]): Position[];
  undo(): Position[];
  redo(): Position[];
}
interface Formula extends Position { refs: Range[] | null }
interface Step { inputs: (Position & { before?: Cell; after?: Cell })[]; before: (Position & { cell?: Cell })[]; after: (Position & { cell?: Cell })[] }

const keyOf = (at: Position) => `${at.row}:${at.col}:${at.sheet}`;
/** Newer functions carry a prefix in the file; without it Excel shows #NAME?. */
const PREFIXED = new Set("CONCAT TEXTJOIN IFS SWITCH MAXIFS MINIFS IFNA XOR DAYS NUMBERVALUE XLOOKUP XMATCH ISOWEEKNUM TEXTBEFORE TEXTAFTER ARABIC BASE DECIMAL UNICODE UNICHAR FORMULATEXT ISFORMULA SHEET SHEETS PDURATION RRI STDEV.S STDEV.P VAR.S VAR.P MODE.SNGL RANK.EQ RANK.AVG PERCENTILE.INC PERCENTILE.EXC QUARTILE.INC QUARTILE.EXC PERCENTRANK.INC PERCENTRANK.EXC NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV CEILING.MATH FLOOR.MATH".split(" "));
/** These fill neighbouring cells, which takes more in the file than a formula. */
const SPILLS = /(?<![\w.])(?:FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY|LET|LAMBDA|MAP|REDUCE|SCAN|BYROW|BYCOL|MAKEARRAY|TEXTSPLIT|VSTACK|HSTACK|TAKE|DROP|TOCOL|TOROW|WRAPROWS|WRAPCOLS|EXPAND|CHOOSECOLS|CHOOSEROWS|TRANSPOSE)\s*\(/i;
const outsideText = (formula: string, change: (part: string) => string) => formula.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/).map((part, i) => i % 2 ? part : change(part)).join("");
const withPrefixes = (formula: string) => outsideText(formula, (part) => part.replace(/(?<![\w.])([A-Za-z][\w.]*)(?=\s*\()/g, (name) => PREFIXED.has(name.toUpperCase()) ? `_xlfn.${name.toUpperCase()}` : name));
/** Brackets left open at the end are closed, as Excel does: =SUM(A1:A3 is =SUM(A1:A3). */
const closed = (formula: string): string => {
  const code = formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, "x");
  const open = (code.match(/\(/g)?.length ?? 0) - (code.match(/\)/g)?.length ?? 0);
  return open > 0 && !code.includes("\"") && /[\w)%$]\s*$/.test(code) ? formula + ")".repeat(open) : formula;
};
/** A formula as people write it: the prefixes are the file's business. */
export const shownFormula = (formula: string): string => formula.replace(/_xlfn\.|_xlws\.|_xlpm\./g, "");

/** The ranges a formula reads, or null when that cannot be told from its text. */
export function formulaRefs(formula: string, sheet: string): Range[] | null {
  const text = formula.replace(/"(?:[^"]|"")*"/g, "\"\"");
  if (/\[|(?<![\w.])(?:INDIRECT|OFFSET)\s*\(/i.test(text)) return null;
  const refs: Range[] = [];
  const rest = text.replace(/((?:'(?:[^']|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!)?(\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d{1,7}:\$?\d{1,7})(?![\p{L}\p{N}_.(!])/gu, (whole, on: string | undefined, cells: string, at: number) => {
    if (/[\p{L}\p{N}_.]/u.test(text[at - 1] ?? "")) return whole;
    const name = on ? on.slice(0, -1).replace(/^'|'$/g, "").replace(/''/g, "'") : sheet;
    const [from, to] = cells.replace(/\$/g, "").split(":");
    if (/^\d+$/.test(from!)) refs.push({ sheet: name, top: Math.min(+from!, +to!), bottom: Math.max(+from!, +to!), left: 1, right: 16_384 });
    else if (/^[A-Za-z]+$/.test(from!)) {
      const cols = [from!, to!].map((letters) => parseCellName(`${letters}1`)!.col).sort((a, b) => a - b);
      refs.push({ sheet: name, top: 1, bottom: 1_048_576, left: cols[0]!, right: cols[1]! });
    } else { const range = parseRange(cells, name); if (range) refs.push(range); }
    return " ";
  });
  // What is left besides functions and constants is a name, which could stand for anything.
  return [...rest.matchAll(/[\p{L}_\\][\p{L}\p{N}_.\\]*(?!\s*[(\p{L}\p{N}_.])/gu)].some((match) => !/^(?:TRUE|FALSE|E)$/i.test(match[0])) ? null : refs;
}

const sameValue = (excel: CellInput, engine: { kind: string; value: CellInput }): boolean => {
  if (engine.kind === "empty") return excel === "" || excel === 0 || excel === null;
  if (typeof excel === "number" && typeof engine.value === "number") return Math.abs(excel - engine.value) <= 1e-9 * Math.max(1, Math.abs(excel));
  return excel === engine.value;
};

export class WorkbookSession implements GridSession {
  readonly plain = false;
  /** Cells waiting for Excel to calculate them, by keyOf. */
  private stale = new Set<string>();
  private external = new Set<string>();
  private formulas = new Map<string, Formula>();
  private single = new Map<string, Formula[]>();
  private wide: { range: Range; formula: Formula }[] = [];
  private anything: Formula[] = [];
  private indexed = false;
  /** Every cell that differs from the file, with what the file had. */
  private original = new Map<string, Position & { cell?: Cell }>();
  private basedOn = new Map<number, number>();
  private derived = new Map<string, number>();
  private past: Step[] = [];
  private future: Step[] = [];
  private engine: Engine | null = null;

  readonly bytes: Uint8Array;
  readonly workbook: Workbook;
  private constructor(bytes: Uint8Array, workbook: Workbook) { this.bytes = bytes; this.workbook = workbook; }
  static async open(bytes: Uint8Array): Promise<WorkbookSession> { return new WorkbookSession(bytes, await readWorkbook(bytes)); }

  sheet(name: string): Sheet {
    const sheet = this.workbook.sheets.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!sheet) throw new Error(`There is no sheet named ${name}.`);
    return sheet;
  }
  cell(at: Position): Cell | undefined { return this.sheet(at.sheet).rows.get(at.row)?.get(at.col); }
  input(at: Position): string { const cell = this.cell(at); return cell?.formula !== undefined ? `=${shownFormula(cell.formula)}` : inputText(cell, this.workbook); }
  isStale(at: Position): boolean { return this.stale.has(keyOf(at)); }
  get changed(): boolean { return this.original.size > 0; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  /** How many cells Excel will have to calculate. */
  get staleCount(): number { return this.stale.size; }

  private put(at: Position, cell: Cell | undefined) {
    const sheet = this.sheet(at.sheet);
    const line = sheet.rows.get(at.row);
    if (cell) {
      if (line) line.set(at.col, cell); else sheet.rows.set(at.row, new Map([[at.col, cell]]));
      sheet.lastRow = Math.max(sheet.lastRow, at.row);
      sheet.lastCol = Math.max(sheet.lastCol, at.col);
    } else if (line) { line.delete(at.col); if (!line.size) sheet.rows.delete(at.row); }
  }

  /** Hands the workbook to the engine and keeps Excel's result wherever the two disagree. */
  startEditing(engine: Engine) {
    if (this.engine) return;
    if (this.workbook.date1904) throw new Error("This workbook counts dates from 1904, so it opens read-only here.");
    this.engine = engine;
    const filled = this.workbook.sheets.map((sheet) => ({ name: sheet.name, cells: [] as [number, number, CellInput][] }));
    this.workbook.sheets.forEach((sheet, i) => {
      for (const [row, line] of sheet.rows) for (const [col, cell] of line) {
        const at = { sheet: sheet.name, row, col };
        let trusted = cell.formula !== undefined && !cell.locked;
        if (cell.formula !== undefined || cell.locked) {
          const refs = cell.formula === undefined ? null : formulaRefs(cell.formula, sheet.name);
          this.formulas.set(keyOf(at), { ...at, refs });
          // Named ranges, OFFSET, table columns: what they read is Excel's to say.
          if (!refs || cell.locked) { trusted = false; this.external.add(keyOf(at)); if (cell.value === null) this.stale.add(keyOf(at)); }
        }
        // Text that begins with "=" is text, not a formula.
        const value = trusted ? `=${cell.formula}` : cell.value;
        if (value !== null && !(cell.formula === undefined && typeof value === "string" && value.startsWith("="))) filled[i]!.cells.push([row, col, value]);
      }
    });
    let suspects = new Map<string, Formula>();
    for (const [sheet, row, col] of engine.fill(filled)) { const formula = this.formulas.get(keyOf({ sheet, row, col })); if (formula) suspects.set(keyOf(formula), formula); }
    const wrong = (formula: Formula) => { const cell = this.cell(formula)!; return cell.value !== null && !sameValue(cell.value, engine.value(formula.sheet, formula.row, formula.col)); };
    for (const [key, formula] of this.formulas) if (!this.external.has(key) && wrong(formula)) suspects.set(key, formula);
    // One misread formula spoils all that use it. Settle the first in line, then look at the rest again.
    for (let round = 0; suspects.size; round++) {
      const list = [...suspects.values()];
      const roots = round < 25 && list.length < 5_000 ? list.filter((formula) => formula.refs && !formula.refs.some((ref) => list.some((other) => other !== formula && ref.sheet.toLowerCase() === other.sheet.toLowerCase() && inRange(ref, other.row, other.col)))) : [];
      for (const formula of roots.length ? roots : list) {
        const cell = this.cell(formula)!;
        this.external.add(keyOf(formula));
        if (cell.value === null) this.stale.add(keyOf(formula));
        engine.set(formula.sheet, formula.row, formula.col, typeof cell.value === "string" && cell.value.startsWith("=") ? null : cell.value);
        suspects.delete(keyOf(formula));
      }
      suspects = new Map([...suspects].filter(([, formula]) => wrong(formula)));
    }
    for (const key of this.dependents([...this.formulas].filter(([key]) => this.stale.has(key)).map(([, formula]) => formula)).keys()) this.stale.add(key);
    // A file written by a program carries no results at all: the engine's are the first.
    for (const [key, formula] of this.formulas) {
      const cell = this.cell(formula)!;
      if (cell.value === null && !this.stale.has(key)) this.put(formula, this.calculated(formula, cell));
    }
  }

  private calculated(at: Position, cell: Cell): Cell {
    const { kind, value } = this.engine!.value(at.sheet, at.row, at.col);
    const { error: _, ...rest } = cell;
    // An empty result is "" from a formula, and 0 from a plain reference to an empty cell.
    if (kind === "empty") return { ...rest, value: /^[^"(]*$/.test(cell.formula ?? "") ? 0 : "" };
    return { ...rest, value, ...kind === "error" ? { error: true as const } : {} };
  }

  private index() {
    if (this.indexed) return;
    this.indexed = true;
    this.single.clear();
    this.wide = [];
    this.anything = [];
    for (const formula of this.formulas.values()) {
      if (!formula.refs) { this.anything.push(formula); continue; }
      for (const range of formula.refs) {
        if (range.top !== range.bottom || range.left !== range.right) { this.wide.push({ range: { ...range, sheet: range.sheet.toLowerCase() }, formula }); continue; }
        const key = keyOf({ sheet: range.sheet.toLowerCase(), row: range.top, col: range.left });
        const list = this.single.get(key);
        if (list) list.push(formula); else this.single.set(key, [formula]);
      }
    }
  }
  /** Every formula that depends on these cells, directly or through others. */
  private dependents(from: Position[]): Map<string, Formula> {
    this.index();
    const found = new Map<string, Formula>();
    const queue = [...from];
    const reach = (formula: Formula) => { const key = keyOf(formula); if (!found.has(key)) { found.set(key, formula); queue.push(formula); } };
    if (from.length) this.anything.forEach(reach);
    for (let i = 0; i < queue.length; i++) {
      const at = queue[i]!;
      const sheet = at.sheet.toLowerCase();
      this.single.get(keyOf({ ...at, sheet }))?.forEach(reach);
      for (const { range, formula } of this.wide) if (range.sheet === sheet && inRange(range, at.row, at.col)) reach(formula);
    }
    return found;
  }

  /** Why a cell cannot be typed into, or null. */
  refusal(at: Position): string | null {
    const sheet = this.sheet(at.sheet);
    if (at.row < 1 || at.col < 1 || at.row > 1_048_576 || at.col > 16_384) return "That is past the edge of the sheet.";
    if (sheet.protected) return `${sheet.name} is protected. Remove the protection in Excel to change it.`;
    if (this.cell(at)?.locked) return `${cellName(at.row, at.col)} is part of an array formula, which only Excel can change.`;
    if (sheet.merges.some((merge) => inRange(merge, at.row, at.col) && (merge.top !== at.row || merge.left !== at.col))) return `${cellName(at.row, at.col)} is inside a merged cell; type in its first cell.`;
    if (sheet.tableHeaders.some((header) => inRange(header, at.row, at.col))) return `${cellName(at.row, at.col)} names a column of an Excel table, which formulas may use. Rename it in Excel.`;
    return null;
  }

  private styleFor(at: Position, value: CellInput, format: string | undefined): number {
    const above = this.cell({ ...at, row: at.row - 1 });
    // A new cell under a filled one of the same kind carries on its look.
    let style = this.cell(at)?.style ?? (above && value !== null && typeof above.value === typeof value ? above.style : 0);
    const now = this.workbook.formats[style] ?? "General";
    if (format && now === "General") {
      const key = `${style}|${format}`;
      let index = this.derived.get(key);
      if (index === undefined) {
        // At least one format is in the file even when it lists none.
        if (!this.workbook.formats.length) this.workbook.formats.push("General");
        index = this.workbook.formats.push(format) - 1;
        this.derived.set(key, index);
        this.basedOn.set(index, style);
      }
      style = index;
    }
    return style;
  }

  /** Types into some cells as one step. Throws, changing nothing, when one of them cannot be changed. */
  edit(edits: Edit[]): Position[] {
    if (!this.engine) throw new Error("The workbook is not open for editing.");
    const inputs: Step["inputs"] = [];
    for (const { text, ...at } of edits) {
      const before = this.cell(at);
      if (text === this.input(at)) continue;
      const refused = this.refusal(at);
      if (refused) throw new Error(refused);
      const plainText = this.workbook.formats[before?.style ?? 0] === "@" && !text.startsWith("=");
      const { value, formula, format } = plainText ? { value: text || null } as ReturnType<typeof parseInput> : parseInput(text);
      if (formula !== undefined && SPILLS.test(formula.replace(/"[^"]*"/g, ""))) throw new Error("A formula that fills several cells can only be written in Excel.");
      const after: Cell | undefined = value === null && formula === undefined ? undefined
        : { value, style: this.styleFor(at, value, format), ...formula !== undefined ? { formula: withPrefixes(closed(formula)) } : {} };
      inputs.push({ ...at, before, after });
    }
    if (!inputs.length) return [];
    // A formula that cannot be read is never written: Excel calls a file with one in it damaged.
    for (const { after, before, ...at } of inputs) {
      if (after?.formula === undefined) continue;
      const read = this.engine.set(at.sheet, at.row, at.col, `=${after.formula}`);
      this.feed(at, before);
      if (!read) throw new Error(`readm3 could not read =${shownFormula(after.formula)}. Check it, or type it in Excel.`);
    }
    const step: Step = { inputs, before: [], after: [] };
    const staleBefore = new Set(this.stale);
    const touched = this.apply(inputs.map(({ before: _, after, ...at }) => ({ ...at, cell: after })), step);
    this.steps.set(step, { before: staleBefore, after: new Set(this.stale) });
    this.past.push(step);
    this.future = [];
    return touched;
  }
  private steps = new WeakMap<Step, { before: Set<string>; after: Set<string> }>();

  private feed(at: Position, cell: Cell | undefined) {
    const key = keyOf(at);
    this.external.delete(key);
    this.stale.delete(key);
    if (this.formulas.delete(key)) this.indexed = false;
    if (cell?.formula === undefined) { this.engine!.set(at.sheet, at.row, at.col, typeof cell?.value === "string" && cell.value.startsWith("=") ? null : cell?.value ?? null); return; }
    const refs = formulaRefs(cell.formula, at.sheet);
    this.formulas.set(key, { ...at, refs });
    this.indexed = false;
    const read = this.engine!.set(at.sheet, at.row, at.col, `=${cell.formula}`);
    const result = this.engine!.value(at.sheet, at.row, at.col);
    // Put back by undo, a formula has Excel's result with it, and has to earn its place again.
    if (read && refs && result.value !== "#NAME?" && (cell.value === null || sameValue(cell.value, result))) return;
    this.engine!.set(at.sheet, at.row, at.col, typeof cell.value === "string" && cell.value.startsWith("=") ? null : cell.value);
    this.external.add(key);
  }

  private apply(changes: (Position & { cell?: Cell })[], step: Step): Position[] {
    const remember = (at: Position, cell: Cell | undefined) => {
      const { sheet, row, col } = at;
      const now = this.cell(at);
      if (!this.original.has(keyOf(at))) this.original.set(keyOf(at), { sheet, row, col, cell: now });
      step.before.push({ sheet, row, col, cell: now });
      step.after.push({ sheet, row, col, cell });
      this.put(at, cell);
    };
    for (const { cell, ...at } of changes) { this.feed(at, cell); remember(at, cell); }
    const affected = this.dependents(changes);
    for (const at of changes) { const formula = this.formulas.get(keyOf(at)); if (formula) affected.set(keyOf(at), formula); }
    // What the engine does not read stops here, and so does all that is built on it.
    const lost = [...affected.values()].filter((formula) => this.external.has(keyOf(formula)) || (this.stale.has(keyOf(formula))));
    for (const formula of lost) this.stale.add(keyOf(formula));
    for (const key of this.dependents(lost).keys()) this.stale.add(key);
    for (const [key, formula] of affected) {
      const cell = this.cell(formula)!;
      if (this.stale.has(key)) { if (cell.value !== null && !cell.locked) { const { error: _, ...rest } = cell; remember(formula, { ...rest, value: null }); } continue; }
      const next = this.calculated(formula, cell);
      if (next.value !== cell.value || next.error !== cell.error) remember(formula, next);
    }
    // Formulas reached only through a lost one.
    for (const key of this.stale) if (!affected.has(key)) { const formula = this.formulas.get(key); const cell = formula && this.cell(formula); if (formula && cell && cell.value !== null && !cell.locked) remember(formula, { ...cell, value: null }); }
    return step.after.map(({ cell: _, ...at }) => at);
  }

  private travel(from: Step[], to: Step[], back: boolean): Position[] {
    const step = from.pop();
    if (!step) return [];
    to.push(step);
    for (const { before, after, ...at } of step.inputs) this.feed(at, back ? before : after);
    const cells = back ? [...step.before].reverse() : step.after;
    for (const { cell, ...at } of cells) this.put(at, cell);
    this.stale = new Set(this.steps.get(step)![back ? "before" : "after"]);
    return cells.map(({ cell: _, ...at }) => at);
  }
  undo(): Position[] { return this.travel(this.past, this.future, true); }
  redo(): Position[] { return this.travel(this.future, this.past, false); }

  /** The file with the changes in it; the file itself when nothing differs from it. */
  async save(): Promise<Uint8Array> {
    const changes: CellChange[] = [];
    const used = new Set<number>();
    for (const { cell: before, ...at } of this.original.values()) {
      const now = this.cell(at);
      if (now === before || (now && before && now.value === before.value && now.formula === before.formula && now.style === before.style && now.error === before.error)) continue;
      changes.push({ ...at, cell: now ?? (before?.style ? { value: null, style: before.style } : null) });
      if (now) used.add(now.style);
    }
    // Formats are numbered by position, so every one up to the last used is written.
    const last = Math.max(-1, ...used);
    return patchWorkbook(this.bytes, this.workbook, changes, new Map([...this.basedOn].filter(([index]) => index <= last)));
  }
}
