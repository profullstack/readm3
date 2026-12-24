/**
 * An Excel workbook on screen. Reading, each sheet is the same sortable, filterable grid
 * a CSV gets, with the sheet's charts under it. Editing, it is a grid of cells to type in
 *, recalculated on this device by the sk33p engine.
 */
import { cellName, columnName, displayCell, liveCharts, sheetTable, type Sheet } from "../src/xlsx.ts";
import type { Edit, WorkbookSession } from "../src/workbook-session.ts";
import { parseRecords } from "../src/csv.ts";
import { renderChart } from "./chart-view.ts";
import { renderTable, type TableActions } from "./table-view.ts";

export interface WorkbookActions extends TableActions {
  /** After each change, undo and redo. */
  changed(): void;
  notice(message: string): void;
  /** Leaves the cell grid (Escape with nothing being typed). */
  done(): void;
}

/** The sheet each file was left on. */
const lastSheet = new Map<string, string>();
const ROWS = 200;

function button(text: string, title: string, run: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  node.title = title;
  node.addEventListener("click", run);
  return node;
}

export function renderWorkbook(container: HTMLElement, session: WorkbookSession, path: string, editing: boolean, actions: WorkbookActions) {
  const { workbook } = session;
  const visible = workbook.sheets.filter((sheet) => !sheet.hidden);
  const sheets = visible.length ? visible : workbook.sheets;
  const tabs = document.createElement("div");
  tabs.className = "sheet-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Sheets");
  const body = document.createElement("div");
  body.className = "code-view table-view";
  const charts = document.createElement("div");
  charts.className = "sheet-charts";
  container.classList.add("workbook-view");
  container.replaceChildren(tabs, body, charts);

  const drawCharts = (sheet: Sheet) => {
    charts.replaceChildren(...liveCharts(sheet, workbook).map(renderChart));
    if (sheet.otherCharts.length) {
      const note = document.createElement("p");
      note.className = "media-note";
      note.textContent = `${sheet.otherCharts.length} more chart${sheet.otherCharts.length === 1 ? "" : "s"} in this sheet (${[...new Set(sheet.otherCharts)].join(", ")}) not drawn here. ${sheet.otherCharts.length === 1 ? "It stays" : "They stay"} in the file.`;
      charts.append(note);
    }
    body.classList.toggle("with-charts", sheet.charts.length > 0);
  };
  const show = (sheet: Sheet, focus = false) => {
    lastSheet.set(path, sheet.name);
    for (const tab of tabs.querySelectorAll<HTMLElement>("[role=tab]")) {
      const on = tab.dataset.sheet === sheet.name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    }
    body.replaceChildren();
    if (editing) editGrid(body, session, sheet, actions, () => drawCharts(sheet));
    else {
      if (sheet.rows.size) renderTable(body, sheetTable(sheet, workbook), `${path}/${sheet.name}`, actions);
      else {
        const empty = document.createElement("p");
        empty.className = "media-note";
        empty.textContent = sheet.charts.length ? "This sheet holds only charts." : "This sheet is empty.";
        body.append(empty);
      }
    }
    drawCharts(sheet);
  };
  sheets.forEach((sheet, i) => {
    const tab = button(sheet.name, sheet.name, () => show(sheet));
    tab.setAttribute("role", "tab");
    tab.dataset.sheet = sheet.name;
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      show(sheets[(i + (event.key === "ArrowLeft" ? -1 : 1) + sheets.length) % sheets.length]!, true);
    });
    tabs.append(tab);
  });
  const hidden = workbook.sheets.length - sheets.length;
  if (hidden) {
    const note = document.createElement("span");
    note.className = "table-count";
    note.textContent = `${hidden} hidden sheet${hidden === 1 ? "" : "s"}`;
    tabs.append(note);
  }
  show(sheets.find((sheet) => sheet.name === lastSheet.get(path)) ?? sheets[0]!);
}

/** The cells to type in: a formula bar, letters and numbers along the edges, blank rows to grow into. */
function editGrid(container: HTMLElement, session: WorkbookSession, sheet: Sheet, actions: WorkbookActions, redrawCharts: () => void) {
  const { workbook } = session;
  let width = Math.min(16_384, Math.max(8, sheet.lastCol + 3));
  let height = Math.max(30, Math.min(ROWS, sheet.lastRow + 20));
  /** The cell typed in, and the far corner of what is selected. */
  let row = 1;
  let col = 1;
  let endRow = 1;
  let endCol = 1;
  let typing: HTMLInputElement | null = null;

  const bar = document.createElement("div");
  bar.className = "table-tools formula-bar";
  const where = document.createElement("output");
  where.className = "cell-name";
  const formula = document.createElement("input");
  formula.className = "table-filter";
  formula.setAttribute("aria-label", "Cell contents");
  formula.placeholder = "Value or =formula";
  formula.spellcheck = false;
  formula.autocomplete = "off";
  const undo = button("Undo", "Undo (Ctrl+Z)", () => travel(session.undo()));
  const redo = button("Redo", "Redo (Ctrl+Shift+Z)", () => travel(session.redo()));
  bar.append(where, formula, undo, redo);
  const scroller = document.createElement("div");
  scroller.className = "table-scroll";
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "grid");
  scroller.setAttribute("aria-label", `${sheet.name}, editable cells`);
  const table = document.createElement("table");
  table.className = "data-table cell-grid";
  const head = document.createElement("thead");
  const body = document.createElement("tbody");
  table.append(head, body);
  scroller.append(table);
  const more = button("", "Draw more rows", () => { height = Math.min(1_048_576, height + ROWS * 5); drawRows(); });
  more.className = "table-more";
  const note = document.createElement("p");
  note.className = "media-note";
  container.append(bar, scroller, more, note);

  const cellAt = (r: number, c: number): HTMLTableCellElement | undefined => body.rows[r - 1]?.cells[c] as HTMLTableCellElement | undefined;
  function paint(r: number, c: number) {
    const node = cellAt(r, c);
    if (!node || node.contains(typing)) return;
    const at = { sheet: sheet.name, row: r, col: c };
    const cell = session.cell(at);
    const stale = session.isStale(at);
    const text = stale ? "in Excel" : displayCell(cell, workbook);
    node.textContent = text;
    node.className = [typeof cell?.value === "number" ? "num" : "", stale ? "stale" : "", cell?.error ? "error" : "", cell?.formula !== undefined ? "calculated" : ""].filter(Boolean).join(" ");
    node.title = stale ? "Excel calculates this cell when it opens the file" : text.length > 24 ? text : "";
  }
  function drawHead() {
    const line = document.createElement("tr");
    const corner = document.createElement("th");
    corner.className = "rownum";
    line.append(corner);
    for (let c = 1; c <= width; c++) {
      const letter = document.createElement("th");
      letter.scope = "col";
      letter.textContent = columnName(c);
      line.append(letter);
    }
    head.replaceChildren(line);
  }
  function drawRows() {
    const fragment = document.createDocumentFragment();
    const from = body.rows.length + 1;
    for (let r = from; r <= height; r++) {
      const line = document.createElement("tr");
      const number = document.createElement("th");
      number.scope = "row";
      number.className = "rownum";
      number.textContent = String(r);
      line.append(number);
      for (let c = 1; c <= width; c++) line.append(document.createElement("td"));
      fragment.append(line);
    }
    body.append(fragment);
    for (let r = from; r <= height; r++) for (const c of sheet.rows.get(r)?.keys() ?? []) if (c <= width) paint(r, c);
    const left = Math.max(0, sheet.lastRow - height);
    more.hidden = height >= 1_048_576;
    more.textContent = left ? `Show more rows (${left.toLocaleString()} left)` : "Add blank rows";
  }
  /** Makes room for a cell past the ones drawn. */
  function reach(r: number, c: number) {
    if (c > width) { width = Math.min(16_384, c + 4); body.replaceChildren(); drawHead(); drawRows(); }
    if (r > height) { height = Math.min(1_048_576, r + 30); drawRows(); }
  }

  const area = () => ({ top: Math.min(row, endRow), bottom: Math.max(row, endRow), left: Math.min(col, endCol), right: Math.max(col, endCol) });
  let marked: Element[] = [];
  function select(r: number, c: number, extend = false) {
    endRow = Math.max(1, Math.min(1_048_576, r));
    endCol = Math.max(1, Math.min(16_384, c));
    if (!extend) { row = endRow; col = endCol; }
    reach(endRow, endCol);
    for (const node of marked) { node.classList.remove("in-range", "active-cell"); node.removeAttribute("aria-selected"); }
    const { top, bottom, left, right } = area();
    marked = [];
    for (let y = top; y <= Math.min(bottom, height); y++) for (let x = left; x <= Math.min(right, width); x++) {
      const node = cellAt(y, x);
      if (!node) continue;
      node.setAttribute("aria-selected", "true");
      node.classList.add(y === row && x === col ? "active-cell" : "in-range");
      marked.push(node);
    }
    const active = cellAt(row, col);
    if (active) { active.id = "active-sheet-cell"; for (const other of body.querySelectorAll("#active-sheet-cell")) if (other !== active) other.removeAttribute("id"); scroller.setAttribute("aria-activedescendant", "active-sheet-cell"); }
    where.textContent = top === bottom && left === right ? cellName(row, col) : `${cellName(top, left)}:${cellName(bottom, right)}`;
    formula.value = session.input({ sheet: sheet.name, row, col });
    keepInView(cellAt(endRow, endCol));
    status();
  }
  function keepInView(node: HTMLElement | undefined) {
    if (!node) return;
    // The letters and numbers stay put over the grid, so a cell under them is not in view.
    const top = node.offsetTop - head.offsetHeight;
    const left = node.offsetLeft - (body.rows[0]?.cells[0] as HTMLElement).offsetWidth;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (node.offsetTop + node.offsetHeight > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = node.offsetTop + node.offsetHeight - scroller.clientHeight;
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    else if (node.offsetLeft + node.offsetWidth > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = node.offsetLeft + node.offsetWidth - scroller.clientWidth;
  }
  function status() {
    undo.disabled = !session.canUndo;
    redo.disabled = !session.canRedo;
    const { top, bottom, left, right } = area();
    const numbers: number[] = [];
    if (top !== bottom || left !== right) for (const [r, line] of sheet.rows) if (r >= top && r <= bottom) for (const [c, cell] of line) if (c >= left && c <= right && typeof cell.value === "number") numbers.push(cell.value);
    const sum = numbers.reduce((total, value) => total + value, 0);
    note.textContent = [
      numbers.length ? `Sum ${Number(sum.toPrecision(12)).toLocaleString("en-US", { maximumFractionDigits: 4 })} · Average ${(sum / numbers.length).toLocaleString("en-US", { maximumFractionDigits: 4 })} · Count ${numbers.length}` : "Type to replace a cell, Enter or F2 to edit it, = for a formula. Formatting, charts and everything else in the file stay as they are",
      session.staleCount ? `${session.staleCount} cell${session.staleCount === 1 ? "" : "s"} marked “in Excel” will be calculated when Excel opens the file` : "",
    ].filter(Boolean).join(" · ") + ".";
  }
  function after(touched: { sheet: string; row: number; col: number }[]) {
    for (const at of touched) if (at.sheet === sheet.name) paint(at.row, at.col);
    // A cell with no value anywhere may be waiting on one just changed.
    for (const node of body.querySelectorAll<HTMLTableCellElement>("td.stale")) paint((node.parentElement as HTMLTableRowElement).sectionRowIndex + 1, node.cellIndex);
    if (!touched.length) return;
    redrawCharts();
    actions.changed();
  }
  function travel(touched: { sheet: string; row: number; col: number }[]) { after(touched); select(row, col); scroller.focus(); }
  /** Types text into cells; says why and changes nothing when it cannot. */
  function commit(edits: Edit[]): boolean {
    try { after(session.edit(edits)); return true; }
    catch (error) { actions.notice(error instanceof Error ? error.message : "That cell could not be changed."); return false; }
  }
  const editsOver = (text: (r: number, c: number) => string): Edit[] => {
    const { top, bottom, left, right } = area();
    const edits: Edit[] = [];
    for (let r = top; r <= bottom; r++) for (let c = left; c <= right; c++) edits.push({ sheet: sheet.name, row: r, col: c, text: text(r, c) });
    return edits;
  };

  /** Puts an input in the active cell; `start` replaces what is there, as typing over a cell does. */
  function type(start?: string) {
    const refused = session.refusal({ sheet: sheet.name, row, col });
    if (refused) { actions.notice(refused); return; }
    select(row, col);
    const node = cellAt(row, col)!;
    const input = document.createElement("input");
    input.className = "cell-input";
    input.setAttribute("aria-label", `${cellName(row, col)} contents`);
    input.spellcheck = false;
    input.value = start ?? session.input({ sheet: sheet.name, row, col });
    typing = input;
    node.replaceChildren(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    const [r, c] = [row, col];
    const finish = (keep: boolean): boolean => {
      if (typing !== input) return true;
      if (keep && !commit([{ sheet: sheet.name, row: r, col: c, text: input.value }])) { input.focus(); return false; }
      typing = null;
      paint(r, c);
      return true;
    };
    input.addEventListener("input", () => { formula.value = input.value; });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      const move = event.key === "Enter" ? [event.shiftKey ? -1 : 1, 0] : event.key === "Tab" ? [0, event.shiftKey ? -1 : 1] : null;
      if (move || event.key === "Escape") {
        event.preventDefault();
        if (!finish(!!move)) return;
        select(r + (move?.[0] ?? 0), c + (move?.[1] ?? 0));
        scroller.focus({ preventScroll: true });
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { if (finish(true)) { select(r, c); scroller.focus({ preventScroll: true }); scroller.dispatchEvent(new KeyboardEvent("keydown", event)); } event.preventDefault(); }
    });
    input.addEventListener("blur", () => { if (typing === input && !finish(true)) { typing = null; paint(r, c); } });
  }

  formula.addEventListener("focus", () => { const refused = session.refusal({ sheet: sheet.name, row, col }); formula.readOnly = !!refused; if (refused) actions.notice(refused); });
  formula.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { commit([{ sheet: sheet.name, row, col, text: formula.value }]); return; }
    event.stopPropagation();
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); if (commit([{ sheet: sheet.name, row, col, text: formula.value }])) { select(row + 1, col); scroller.focus({ preventScroll: true }); } }
    if (event.key === "Escape") { event.preventDefault(); select(row, col); scroller.focus({ preventScroll: true }); }
  });
  formula.addEventListener("change", () => { if (document.activeElement !== formula && formula.value !== session.input({ sheet: sheet.name, row, col })) commit([{ sheet: sheet.name, row, col, text: formula.value }]); });

  scroller.addEventListener("keydown", (event) => {
    if (typing || event.isComposing) return;
    const control = event.ctrlKey || event.metaKey;
    const key = event.key;
    if (control && !event.altKey) {
      const letter = key.toLowerCase();
      if (letter === "z" || letter === "y") travel(letter === "y" || event.shiftKey ? session.redo() : session.undo());
      else if (letter === "a") { row = col = 1; select(Math.max(1, sheet.lastRow), Math.max(1, sheet.lastCol), true); }
      else if (key === "Home") select(1, 1);
      else if (key === "End") select(Math.max(1, sheet.lastRow), Math.max(1, sheet.lastCol));
      else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const page = Math.max(1, Math.floor(scroller.clientHeight / 28) - 2);
    const steps: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-page, 0], PageDown: [page, 0] };
    if (steps[key]) event.shiftKey ? select(endRow + steps[key][0], endCol + steps[key][1], true) : select(row + steps[key][0], col + steps[key][1]);
    else if (key === "Home") select(row, 1);
    else if (key === "Tab" && !(event.shiftKey ? col === 1 : col >= width)) select(row, col + (event.shiftKey ? -1 : 1));
    else if (key === "Enter" || key === "F2") type();
    else if (key === "Delete" || key === "Backspace") { commit(editsOver(() => "")); select(endRow, endCol, true); }
    else if (key === "Escape") actions.done();
    else if (key.length === 1 && !event.altKey) type(key);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  const place = (event: Event): [number, number] | null => {
    const node = (event.target as Element).closest("td");
    return node ? [(node.parentElement as HTMLTableRowElement).sectionRowIndex + 1, node.cellIndex] : null;
  };
  scroller.addEventListener("pointerdown", (event) => {
    const at = place(event);
    if (!at || event.button || (event.target as Element).closest("input")) return;
    if (typing) typing.blur();
    select(at[0], at[1], event.shiftKey);
    if (event.pointerType !== "mouse") return;
    const drag = (moved: PointerEvent) => { const to = place(moved); if (to && (to[0] !== endRow || to[1] !== endCol)) select(to[0], to[1], true); };
    scroller.addEventListener("pointermove", drag);
    window.addEventListener("pointerup", () => scroller.removeEventListener("pointermove", drag), { once: true });
  });
  scroller.addEventListener("dblclick", (event) => { if (place(event) && !(event.target as Element).closest("input")) type(); });
  const copy = (event: ClipboardEvent) => {
    if (typing) return;
    const { top, bottom, left, right } = area();
    const lines: string[] = [];
    for (let r = top; r <= Math.min(bottom, Math.max(top, sheet.lastRow)); r++) lines.push(Array.from({ length: right - left + 1 }, (_, i) => displayCell(session.cell({ sheet: sheet.name, row: r, col: left + i }), workbook).replace(/[\t\r\n]+/g, " ")).join("\t"));
    event.clipboardData?.setData("text/plain", lines.join("\n"));
    event.preventDefault();
  };
  scroller.addEventListener("copy", copy);
  scroller.addEventListener("cut", (event) => { if (typing) return; copy(event); commit(editsOver(() => "")); });
  scroller.addEventListener("paste", (event) => {
    if (typing) return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    event.preventDefault();
    if (!text) return;
    const { top, left, bottom, right } = area();
    const records = text.replace(/\r?\n$/, "").split(/\r?\n/).length === 1 && !text.includes("\t") ? [[text.replace(/\r?\n$/, "")]] : parseRecords(text, "\t");
    if (records.length * Math.max(...records.map((record) => record.length)) > 200_000) { actions.notice("That is more than 200,000 cells; paste it in smaller pieces."); return; }
    // One value fills the whole selection; a block goes in as it is.
    const single = records.length === 1 && records[0]!.length === 1;
    const edits = single ? editsOver(() => records[0]![0]!) : records.flatMap((record, r) => record.map((value, c) => ({ sheet: sheet.name, row: top + r, col: left + c, text: value })));
    reach(Math.max(bottom, top + records.length - 1), Math.max(right, left + Math.max(...records.map((record) => record.length)) - 1));
    if (commit(edits) && !single) { select(top, left); select(top + records.length - 1, left + Math.max(...records.map((record) => record.length)) - 1, true); }
  });

  drawHead();
  drawRows();
  // Under the letters first, so typing starts where the data does.
  select(1, 1);
  scroller.focus({ preventScroll: true });
}
