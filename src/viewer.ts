/**
 * The reader: a file browser on the left, the document on the right.
 *
 * The right pane has two modes. Reading renders the buffer through
 * `markdown.ts`; editing shows the same buffer raw, with a caret. Both read the
 * same text, so leaving edit mode is all it takes to see the change rendered —
 * there is no separate preview to keep in step.
 *
 * A CSV or TSV reads as a grid instead (src/csv.ts parses it, hqtui's data grid
 * draws it): a cell cursor, sort by column, a row filter, a row sheet and column
 * statistics, the way tabiew does it. Editing it is the same raw editor.
 */
import { isWorkbookName, readWorkbook, sheetTable } from "./xlsx.ts";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createApp, stringWidth, type Container, type Theme } from "@profullstack/hqtui";
import {
  backspace,
  breakRun,
  createEditor,
  del,
  indent,
  insert,
  killToLineEnd,
  killToLineStart,
  markSaved,
  moveDocEnd,
  moveDocStart,
  moveDown,
  moveEnd,
  moveHome,
  moveLeft,
  moveRight,
  moveUp,
  moveVertical,
  moveWordLeft,
  moveWordRight,
  newline,
  redo,
  text as bufferText,
  undo,
  type Editor,
} from "./editor.ts";
import {
  alignOf,
  columnStats,
  delimiterName,
  displayCell,
  isTableName,
  nextSort,
  parseTable,
  statsRows,
  viewRows,
  type Sort,
  type Table,
} from "./csv.ts";
import { DEFAULT_FLAVOR, type Flavor } from "./flavors.ts";
import { renderMarkdown, type Line } from "./markdown.ts";
import { colorOf } from "./roles.ts";
import {
  filterTree,
  flatten,
  indexOfPath,
  label as pathLabel,
  reveal,
  scan,
  type Entry,
  type FlatEntry,
} from "./tree.ts";

export interface ViewerOptions {
  /** Directory the browser is rooted at. */
  root: string;
  /** File to open on start. */
  open?: string | undefined;
  theme?: string | undefined;
  /** Sidebar columns. Clamped to the terminal. */
  sidebar?: number | undefined;
  mouse?: boolean | undefined;
  all?: boolean | undefined;
  /** Which markdown dialect's extras to honor. */
  flavor?: Flavor | undefined;
  /** Refuse to edit, for use as a pager. */
  readOnly?: boolean | undefined;
}

/** Files above this size are refused rather than rendered. */
const MAX_BYTES = 4 * 1024 * 1024;

/** A tab is two columns, in the buffer and on screen alike. */
const TAB = "  ";

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

const expand = (line: string): string => line.replace(/\t/g, TAB);

/** Where a caret at `col` lands once tabs are expanded. */
const displayCol = (line: string, col: number): number => expand(line.slice(0, col)).length;

export async function run(options: ViewerOptions): Promise<void> {
  const root = resolve(options.root);
  const flavor = options.flavor ?? DEFAULT_FLAVOR;
  const readOnly = options.readOnly ?? false;

  const app = await createApp({
    theme: options.theme,
    mouse: options.mouse !== false,
    // `q` is handled below so it can be typed into the filter, and into the text.
    quitKeys: [],
  });

  let entries: Entry[] = scan(root, { all: options.all ?? false });
  let filter = "";
  let filtering = false;
  let view: Entry[] = entries;
  let flat: FlatEntry[] = flatten(view);
  let selected = 0;
  let pane: "tree" | "view" = "tree";
  let help = false;
  let message = "";

  let openPath: string | null = null;
  /** The open file's text, and the caret into it. Null until a file opens. */
  let buffer: Editor | null = null;
  let mode: "read" | "edit" = "read";
  let spoilers = false;
  let doc: { path: string; width: number; stamp: number; spoilers: boolean; lines: Line[] } | null = null;
  let scroll = 0;
  /** Bumped on every edit, so the rendered document is rebuilt exactly then. */
  let stamp = 0;

  // ---- the table view, for a CSV or TSV
  /** The open file parsed, rebuilt when the text changes. */
  let grid: { stamp: number; path: string; table: Table } | null = null;
  /** Row indices shown: filtered, then sorted. */
  let gridRows: number[] = [];
  let gridKey = "";
  let rowFilter = "";
  let rowFiltering = false;
  let sort: Sort | null = null;
  let cursor = { row: 0, col: 0 };
  let gridOffset = { row: 0, col: 0 };
  /** Body rows that fit, as the grid last measured them; page keys move by this. */
  let gridPage = 10;
  /** Show the table's text rather than the grid. */
  let rawTable = false;
  /** The workbook open, its sheets as tables, and the one shown. */
  let book: { path: string; sheets: { name: string; table: Table }[]; shown: number } | null = null;
  /** The cursor row as a sheet, or the cursor column's statistics. */
  let sheet = false;
  let stats = false;

  /** A yes/no the next keypress answers. */
  let pending: { message: string; run: () => void } | null = null;

  let sidebar = options.sidebar ?? 0;
  // Last measured pane interiors; the panel header needs them a frame early.
  let viewport = { w: 80, h: 20 };
  let treeHeight = 20;
  // Owned here rather than left to the widget, so a click can be turned back
  // into an index and the view stays put when the selection moves inside it.
  let treeOffset = 0;
  // The edit pane scrolls on both axes: long lines are not wrapped, because a
  // caret in a wrapped line is a lie about where the text is.
  let editTop = 0;
  let editLeft = 0;
  // The panel header quotes numbers only the draw can measure, so a change in
  // geometry or document length schedules exactly one more frame.
  let measured = { total: -1, h: -1 };

  const dirty = (): boolean => buffer?.dirty ?? false;

  const rebuild = (keepPath?: string | null): void => {
    view = filter ? filterTree(entries, filter, root) : entries;
    flat = flatten(view);
    const at = keepPath ? indexOfPath(flat, keepPath) : -1;
    selected = at >= 0 ? at : clamp(selected, 0, Math.max(0, flat.length - 1));
  };

  const openFile = (path: string): void => {
    try {
      const info = statSync(path);
      if (info.size > MAX_BYTES) {
        message = `${basename(path)} is ${(info.size / 1024 / 1024).toFixed(1)} MB — too large to render`;
        return;
      }
      book = null;
      const workbook = isWorkbookName(path);
      buffer = createEditor(workbook ? "" : readFileSync(path, "utf8"));
      openPath = path;
      doc = null;
      grid = null;
      gridKey = "";
      rowFilter = "";
      rowFiltering = false;
      sort = null;
      cursor = { row: 0, col: 0 };
      gridOffset = { row: 0, col: 0 };
      rawTable = false;
      scroll = 0;
      editTop = 0;
      editLeft = 0;
      mode = "read";
      message = workbook ? `Opening ${basename(path)}…` : "";
      if (workbook) {
        void readWorkbook(readFileSync(path)).then((read) => {
          if (openPath !== path) return;
          const sheets = read.sheets.filter((sheet) => !sheet.hidden || read.sheets.every((other) => other.hidden));
          book = { path, sheets: sheets.map((sheet) => ({ name: sheet.name, table: sheetTable(sheet, read) })), shown: 0 };
          message = "";
        }).catch((error) => { if (openPath === path) message = error instanceof Error ? error.message : String(error); }).finally(() => app.invalidate());
      }
    } catch (error) {
      message = `Cannot read ${basename(path)}: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** Do something that would discard unsaved work, asking first if it would. */
  const guard = (what: string, run: () => void): void => {
    if (!dirty()) {
      run();
      return;
    }
    pending = { message: `${basename(openPath ?? "")} has unsaved changes. ${what} anyway?`, run };
  };

  const save = (): void => {
    if (!openPath || !buffer) return;
    try {
      writeFileSync(openPath, bufferText(buffer), "utf8");
      markSaved(buffer);
      message = "";
    } catch (error) {
      message = `Cannot save: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const enterEdit = (): void => {
    if (!buffer) return;
    if (readOnly) {
      message = "Read-only: started with --read-only.";
      return;
    }
    if (isWorkbookName(openPath)) {
      message = "Edit a workbook at readm3.com/viewer, in the desktop app, or in the terminal with sk33p.";
      return;
    }
    mode = "edit";
    pane = "view";
    breakRun(buffer);
  };

  const maxScroll = (): number => Math.max(0, (doc?.lines.length ?? 0) - viewport.h);

  /** Whether the open file is drawn as a grid right now. */
  const tableMode = (): boolean => !!openPath && (isWorkbookName(openPath) ? !!book : isTableName(openPath)) && !rawTable && mode === "read";

  const currentTable = (): Table | null => {
    if (book && openPath === book.path) {
      const { name, table } = book.sheets[book.shown]!;
      if (grid?.table !== table) { grid = { stamp, path: `${openPath}/${name}`, table }; gridKey = ""; }
      return table;
    }
    if (!openPath || !buffer || !isTableName(openPath)) return null;
    if (!grid || grid.stamp !== stamp || grid.path !== openPath) {
      grid = { stamp, path: openPath, table: parseTable(bufferText(buffer), { name: openPath }) };
      gridKey = "";
    }
    return grid.table;
  };

  /** The next or previous sheet of a workbook being read; false when that is not what is on screen. */
  const turnSheet = (by: number): boolean => {
    if (!book || pane !== "view" || !tableMode() || book.sheets.length < 2) return false;
    book.shown = (book.shown + by + book.sheets.length) % book.sheets.length;
    rowFilter = "";
    sort = null;
    cursor = { row: 0, col: 0 };
    gridOffset = { row: 0, col: 0 };
    app.invalidate();
    return true;
  };

  /** The rows shown, recomputed only when the text, the filter or the sort changed. */
  const shownRows = (): number[] => {
    const table = currentTable();
    if (!table) return [];
    const key = JSON.stringify([grid?.stamp, grid?.path, rowFilter, sort]);
    if (key !== gridKey) {
      gridRows = viewRows(table, { filter: rowFilter, sort });
      gridKey = key;
    }
    cursor.row = clamp(cursor.row, 0, Math.max(0, gridRows.length - 1));
    cursor.col = clamp(cursor.col, 0, Math.max(0, table.columns.length - 1));
    return gridRows;
  };

  /** The table's text inside a fence, so `v` shows it raw through the same renderer. */
  const fenced = (text: string): string => {
    const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    return `${fence}csv\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}\n`;
  };

  /** Keys while the grid has focus. */
  const tableKey = (key: string): void => {
    const rows = shownRows();
    const table = currentTable();
    if (!table) return;
    const last = Math.max(0, rows.length - 1);
    const page = Math.max(1, gridPage - 1);
    switch (key) {
      case "up":
      case "k":
        cursor.row = clamp(cursor.row - 1, 0, last);
        return;
      case "down":
      case "j":
        cursor.row = clamp(cursor.row + 1, 0, last);
        return;
      case "pageup":
      case "b":
        cursor.row = clamp(cursor.row - page, 0, last);
        return;
      case "pagedown":
      case "space":
        cursor.row = clamp(cursor.row + page, 0, last);
        return;
      case "home":
      case "g":
        cursor.row = 0;
        return;
      case "end":
      case "G":
      case "shift+g":
        cursor.row = last;
        return;
      case "right":
      case "l":
        cursor.col = clamp(cursor.col + 1, 0, table.columns.length - 1);
        return;
      case "left":
      case "h":
        if (cursor.col === 0) pane = "tree";
        else cursor.col--;
        return;
      case "0":
      case "^":
        cursor.col = 0;
        return;
      case "$":
        cursor.col = table.columns.length - 1;
        return;
      case "o":
        // A new order is read from its top, as in a spreadsheet.
        sort = nextSort(sort, cursor.col);
        cursor.row = 0;
        return;
      case "enter":
        if (rows.length) sheet = true;
        return;
      case "c":
        stats = true;
        return;
      default:
        return;
    }
  };

  const moveSelection = (delta: number): void => {
    if (flat.length === 0) return;
    selected = clamp(selected + delta, 0, flat.length - 1);
  };

  const activate = (): void => {
    const current = flat[selected];
    if (!current) return;
    if (current.entry.dir) {
      current.entry.expanded = !current.entry.expanded;
      rebuild(current.entry.path);
    } else {
      const path = current.entry.path;
      guard("Open another file", () => {
        openFile(path);
        pane = "view";
      });
    }
  };

  // Open whatever was asked for, or fall back to the first file in the tree.
  if (options.open) {
    openFile(resolve(options.open));
    if (openPath) {
      reveal(entries, openPath);
      rebuild(openPath);
    }
  }

  /** Keys while the caret is in the text. Returns false when unhandled. */
  const editKey = (event: { key: string; name: string; char?: string; ctrl: boolean; alt: boolean }): void => {
    const ed = buffer as Editor;
    const { key, name, char, ctrl, alt } = event;
    const page = Math.max(1, viewport.h - 2);

    switch (key) {
      case "escape":
      case "ctrl+c":
        // Never a dead key: from the text it steps out, and the next one quits.
        mode = "read";
        breakRun(ed);
        return;
      case "ctrl+s":
        save();
        return;
      case "ctrl+g":
      case "f1":
        // "?" is a character in here, so help moves to a key that is not.
        help = true;
        return;
      case "ctrl+z":
        undo(ed);
        stamp++;
        return;
      case "ctrl+y":
      case "ctrl+shift+z":
        redo(ed);
        stamp++;
        return;
      case "ctrl+k":
        killToLineEnd(ed);
        stamp++;
        return;
      case "ctrl+u":
        killToLineStart(ed);
        stamp++;
        return;
      case "ctrl+a":
        moveHome(ed);
        return;
      case "ctrl+e":
        moveEnd(ed);
        return;
      case "ctrl+home":
        moveDocStart(ed);
        return;
      case "ctrl+end":
        moveDocEnd(ed);
        return;
      case "ctrl+left":
      case "alt+left":
        moveWordLeft(ed);
        return;
      case "ctrl+right":
      case "alt+right":
        moveWordRight(ed);
        return;
      default:
        break;
    }

    switch (name) {
      case "left":
        moveLeft(ed);
        return;
      case "right":
        moveRight(ed);
        return;
      case "up":
        moveUp(ed);
        return;
      case "down":
        moveDown(ed);
        return;
      case "home":
        moveHome(ed);
        return;
      case "end":
        moveEnd(ed);
        return;
      case "pageup":
        moveVertical(ed, -page);
        return;
      case "pagedown":
        moveVertical(ed, page);
        return;
      case "enter":
        newline(ed);
        stamp++;
        return;
      case "backspace":
        backspace(ed);
        stamp++;
        return;
      case "delete":
        del(ed);
        stamp++;
        return;
      case "tab":
        indent(ed);
        stamp++;
        return;
      case "space":
        insert(ed, " ");
        stamp++;
        return;
      default:
        break;
    }

    if (char && !ctrl && !alt) {
      insert(ed, char);
      stamp++;
    }
  };

  app.on("key", (event) => {
    const { key, name, char } = event;

    if (pending) {
      const answer = pending;
      pending = null;
      if (key === "y" || key === "Y") answer.run();
      app.invalidate();
      return;
    }

    if (help || sheet || stats) {
      help = false;
      sheet = false;
      stats = false;
      app.invalidate();
      return;
    }

    if (mode === "edit" && buffer) {
      editKey(event);
      app.invalidate();
      return;
    }

    if (rowFiltering) {
      if (key === "escape") {
        rowFiltering = false;
        rowFilter = "";
      } else if (name === "enter") {
        rowFiltering = false;
      } else if (name === "backspace") {
        rowFilter = rowFilter.slice(0, -1);
      } else if (name === "up" || name === "down") {
        tableKey(name);
      } else if (char && !event.ctrl && !event.alt) {
        rowFilter += char;
        cursor.row = 0;
      }
      app.invalidate();
      return;
    }

    if (filtering) {
      if (key === "escape") {
        filtering = false;
        filter = "";
        rebuild(openPath);
      } else if (name === "enter") {
        filtering = false;
        const current = flat[selected];
        if (current && !current.entry.dir) activate();
      } else if (name === "backspace") {
        filter = filter.slice(0, -1);
        rebuild();
      } else if (name === "up") {
        moveSelection(-1);
      } else if (name === "down") {
        moveSelection(1);
      } else if (char && !event.ctrl && !event.alt) {
        filter += char;
        rebuild();
      }
      app.invalidate();
      return;
    }

    switch (key) {
      case "ctrl+c":
      case "q":
        guard("Quit", () => app.stop());
        app.invalidate();
        return;
      case "ctrl+s":
        save();
        app.invalidate();
        return;
      case "e":
      case "i":
        enterEdit();
        app.invalidate();
        return;
      case "s":
        spoilers = !spoilers;
        doc = null;
        app.invalidate();
        return;
      case "?":
        help = true;
        app.invalidate();
        return;
      case "tab":
        pane = pane === "tree" ? "view" : "tree";
        app.invalidate();
        return;
      case "r": {
        const keep = openPath;
        guard("Reload from disk", () => {
          entries = scan(root, { all: options.all ?? false });
          if (keep) reveal(entries, keep);
          rebuild(keep);
          if (keep) openFile(keep);
        });
        app.invalidate();
        return;
      }
      case "/":
        // Over a grid, `/` filters its rows; anywhere else, the file list.
        if (pane === "view" && tableMode()) rowFiltering = true;
        else {
          filtering = true;
          pane = "tree";
        }
        app.invalidate();
        return;
      case "v":
        if (openPath && isTableName(openPath)) {
          rawTable = !rawTable;
          doc = null;
          pane = "view";
        }
        app.invalidate();
        return;
      case "[":
        if (turnSheet(-1)) return;
        sidebar = clamp(sidebar - 2, 16, Math.max(16, app.width - 24));
        app.invalidate();
        return;
      case "]":
        if (turnSheet(1)) return;
        sidebar = clamp(sidebar + 2, 16, Math.max(16, app.width - 24));
        app.invalidate();
        return;
      case "escape":
        if (pane === "view" && tableMode() && rowFilter) {
          rowFilter = "";
        } else if (filter) {
          filter = "";
          rebuild(openPath);
        } else {
          pane = "tree";
        }
        app.invalidate();
        return;
      default:
        break;
    }

    if (pane === "tree") {
      switch (key) {
        case "up":
        case "k":
          moveSelection(-1);
          break;
        case "down":
        case "j":
          moveSelection(1);
          break;
        case "pageup":
          moveSelection(-Math.max(1, treeHeight - 1));
          break;
        case "pagedown":
          moveSelection(Math.max(1, treeHeight - 1));
          break;
        case "home":
        case "g":
          selected = 0;
          break;
        case "end":
        case "G":
        case "shift+g":
          selected = Math.max(0, flat.length - 1);
          break;
        case "right":
        case "l":
        case "enter":
        case "space": {
          const current = flat[selected];
          if (current?.entry.dir && current.entry.expanded && key !== "space") moveSelection(1);
          else activate();
          break;
        }
        case "left":
        case "h": {
          const current = flat[selected];
          if (current?.entry.dir && current.entry.expanded) {
            current.entry.expanded = false;
            rebuild(current.entry.path);
          } else if (current && current.parent >= 0) {
            selected = current.parent;
          }
          break;
        }
        default:
          break;
      }
      app.invalidate();
      return;
    }

    if (tableMode()) {
      tableKey(key);
      app.invalidate();
      return;
    }

    const page = Math.max(1, viewport.h - 2);
    switch (key) {
      case "up":
      case "k":
        scroll = clamp(scroll - 1, 0, maxScroll());
        break;
      case "down":
      case "j":
        scroll = clamp(scroll + 1, 0, maxScroll());
        break;
      case "pageup":
      case "b":
        scroll = clamp(scroll - page, 0, maxScroll());
        break;
      case "pagedown":
      case "space":
        scroll = clamp(scroll + page, 0, maxScroll());
        break;
      case "home":
      case "g":
        scroll = 0;
        break;
      case "end":
      case "G":
      case "shift+g":
        scroll = maxScroll();
        break;
      case "left":
      case "h":
        pane = "tree";
        break;
      default:
        break;
    }
    app.invalidate();
  });

  app.render(({ ui, theme, width }) => {
    if (sidebar === 0) sidebar = clamp(Math.round(width * 0.28), 22, 42);
    const side = clamp(sidebar, 16, Math.max(16, width - 24));
    const openRel = openPath ? pathLabel(root, openPath) : "";
    const total = doc?.lines.length ?? 0;
    const percent = total <= viewport.h ? 100 : Math.round((Math.min(scroll + viewport.h, total) / total) * 100);
    const gridding = tableMode();
    const table = gridding ? currentTable() : null;
    const rows = gridding ? shownRows() : [];

    ui.column({}, (screen) => {
      screen.row({ size: "fill" }, (panes) => {
        // ------------------------------------------------------- browser
        panes.panel(
          {
            width: side,
            title: filtering || filter ? ` /${filter}` : ` ${basename(root) || root} `,
            titleColor: filter ? theme.warning : theme.title,
            subtitle: filtering ? "▏" : `${flat.length}`,
            borderColor: pane === "tree" ? theme.borderFocused : theme.border,
            padding: [0, 1],
          },
          (p) => {
            treeHeight = p.height;
            const capacity = Math.max(1, p.height);
            if (selected < treeOffset) treeOffset = selected;
            else if (selected >= treeOffset + capacity) treeOffset = selected - capacity + 1;
            treeOffset = clamp(treeOffset, 0, Math.max(0, flat.length - capacity));
            if (flat.length === 0) {
              p.text(filter ? "No match." : "No markdown, CSV or Excel here.", { fg: theme.muted });
              return;
            }
            p.list({
              items: flat.map(({ entry, depth }) => {
                const indentation = "  ".repeat(depth);
                const glyph = entry.dir ? (entry.expanded ? "▾ " : "▸ ") : "  ";
                const mark = entry.path === openPath && dirty() ? "● " : "";
                const color = entry.dir
                  ? theme.primary
                  : entry.path === openPath
                    ? theme.accent
                    : theme.foreground;
                return { label: `${indentation}${glyph}${mark}${entry.name}`, color };
              }),
              selected,
              offset: treeOffset,
              scrollbar: true,
              onScroll: (delta) => {
                moveSelection(delta * 3);
                app.invalidate();
              },
              onSelectRow: (row) => {
                if (treeOffset + row >= flat.length) return;
                selected = clamp(treeOffset + row, 0, flat.length - 1);
                pane = "tree";
                activate();
                app.invalidate();
              },
              onFocus: () => {
                pane = "tree";
                app.invalidate();
              },
            });
          },
        );

        // -------------------------------------------------------- reader
        const editing = mode === "edit" && buffer !== null;
        panes.panel(
          {
            title: openRel ? ` ${dirty() ? "● " : ""}${openRel} ` : " readm3 ",
            titleColor: editing ? theme.warning : theme.title,
            subtitle: openPath
              ? editing
                ? "EDIT"
                : table
                  ? `${rows.length === table.rows.length ? "" : `${rows.length.toLocaleString()} of `}${table.rows.length.toLocaleString()} rows · ${table.columns.length} cols · ${book ? `${book.sheets[book.shown]!.name}${book.sheets.length > 1 ? ` (${book.shown + 1}/${book.sheets.length}, [ ] switch)` : ""}` : delimiterName(table.delimiter)}`
                  : `${percent}%`
              : undefined,
            footer:
              openPath && editing && buffer
                ? `${buffer.row + 1}:${buffer.col + 1}`
                : table
                  ? rows.length
                    ? `${cursor.row + 1}/${rows.length} · ${table.columns[cursor.col]?.name ?? ""}`
                    : "no rows"
                  : openPath && total > 0
                    ? `${Math.min(scroll + viewport.h, total)}/${total}`
                    : undefined,
            borderColor: editing ? theme.warning : pane === "view" ? theme.borderFocused : theme.border,
            padding: [0, 1],
          },
          (p) => {
            const w = p.width;
            const h = p.height;
            viewport = { w, h };
            p.ctx.hit({
              rect: p.surface.hitRect(),
              onScroll: (delta) => {
                if (editing && buffer) moveVertical(buffer, delta * 3);
                else scroll = clamp(scroll + delta * 3, 0, maxScroll());
                app.invalidate();
              },
              onClick: () => {
                pane = "view";
                app.invalidate();
              },
            });

            if (message) {
              p.text(message, { fg: theme.danger, wrap: true });
              return;
            }
            if (!openPath || !buffer) {
              p.spacer("fill");
              p.text("readm3", { fg: theme.title, bold: true, align: "center" });
              p.text("Pick a file on the left. ? for keys.", { fg: theme.muted, align: "center" });
              p.spacer("fill");
              return;
            }

            if (editing) {
              drawEditor(p, buffer, theme, w, h);
              return;
            }

            if (table) {
              if (rowFiltering || rowFilter) {
                p.row({ height: 1 }, (r) => {
                  r.text(`/${rowFilter}${rowFiltering ? "▏" : ""}`, { width: stringWidth(rowFilter) + 2, fg: theme.warning });
                  r.text(rowFiltering ? "  col:text  col>n  col=v  !term" : "  esc clears", { fg: theme.muted });
                });
              }
              if (table.columns.length === 0) {
                p.text("This file has no rows.", { fg: theme.muted });
                return;
              }
              p.dataGrid({
                columns: table.columns.map((column) => ({ title: column.name, align: alignOf(column.type) })),
                rows: table.rows,
                order: rows,
                selectedRow: rows.length ? cursor.row : -1,
                selectedColumn: cursor.col,
                rowOffset: gridOffset.row,
                columnOffset: gridOffset.col,
                sort,
                zebra: true,
                scrollbar: true,
                onLayout: (frame) => {
                  gridOffset = { row: frame.rowOffset, col: frame.columnOffset };
                  gridPage = Math.max(1, frame.capacity);
                },
                onScroll: (delta) => {
                  cursor.row = clamp(cursor.row + delta * 3, 0, Math.max(0, rows.length - 1));
                  pane = "view";
                  app.invalidate();
                },
                onSelectCell: (row, column) => {
                  cursor = { row, col: column >= 0 ? column : cursor.col };
                  pane = "view";
                  app.invalidate();
                },
                onActivateCell: () => {
                  sheet = true;
                  app.invalidate();
                },
                onHeaderClick: (column) => {
                  cursor.col = column;
                  tableKey("o");
                  pane = "view";
                  app.invalidate();
                },
              });
              return;
            }

            if (!doc || doc.path !== openPath || doc.width !== w || doc.stamp !== stamp || doc.spoilers !== spoilers) {
              doc = {
                path: openPath,
                width: w,
                stamp,
                spoilers,
                lines: renderMarkdown(isTableName(openPath) ? fenced(bufferText(buffer)) : bufferText(buffer), w, { flavor, spoilers }),
              };
            }
            scroll = clamp(scroll, 0, Math.max(0, doc.lines.length - h));
            if (measured.total !== doc.lines.length || measured.h !== h) {
              measured = { total: doc.lines.length, h };
              app.invalidate();
            }

            for (const line of doc.lines.slice(scroll, scroll + h)) {
              const spans = line.spans;
              const only = spans[0];
              if (spans.length <= 1) {
                p.text(only?.text ?? "", {
                  height: 1,
                  fg: only ? colorOf(only, theme) : theme.foreground,
                  bold: only?.bold ?? false,
                  italic: only?.italic ?? false,
                  underline: only?.underline ?? false,
                  dim: only?.dim ?? false,
                });
                continue;
              }
              p.row({ height: 1 }, (row) => {
                for (const span of spans) {
                  row.text(span.text, {
                    width: stringWidth(span.text),
                    fg: colorOf(span, theme),
                    bold: span.bold ?? false,
                    italic: span.italic ?? false,
                    underline: span.underline ?? false,
                    dim: span.dim ?? false,
                  });
                }
                row.spacer("fill");
              });
            }
          },
        );
      });

      screen.statusBar({
        items:
          mode === "edit"
            ? [
                { key: "esc", label: "preview" },
                { key: "^s", label: "save" },
                { key: "^z", label: "undo" },
                { key: "^k", label: "kill" },
                { key: "^g", label: "keys" },
              ]
            : rowFiltering
              ? [
                  { key: "type", label: "filter rows" },
                  { key: "↵", label: "keep" },
                  { key: "esc", label: "clear" },
                ]
            : filtering
              ? [
                  { key: "type", label: "filter" },
                  { key: "↵", label: "open" },
                  { key: "esc", label: "clear" },
                ]
              : pane === "view" && gridding
                ? [
                    { key: "←↑↓→", label: "move" },
                    { key: "o", label: "sort" },
                    { key: "/", label: "filter" },
                    { key: "↵", label: "row" },
                    { key: "c", label: "stats" },
                    { key: "v", label: "text" },
                    { key: "e", label: "edit" },
                    { key: "?", label: "keys" },
                    { key: "q", label: "quit" },
                  ]
              : pane === "tree"
                ? [
                    { key: "↑↓", label: "move" },
                    { key: "↵", label: "open" },
                    { key: "←→", label: "fold" },
                    { key: "/", label: "find" },
                    { key: "tab", label: "reader" },
                    { key: "?", label: "keys" },
                    { key: "q", label: "quit" },
                  ]
                : [
                    { key: "↑↓", label: "scroll" },
                    { key: "spc", label: "page" },
                    { key: "e", label: "edit" },
                    { key: "g/G", label: "ends" },
                    { key: "tab", label: "files" },
                    { key: "?", label: "keys" },
                    { key: "q", label: "quit" },
                  ],
        right: [
          { label: openPath ? (dirname(openRel) === "." ? basename(root) : dirname(openRel)) : basename(root) },
          { label: flavor, color: theme.muted },
          { label: theme.name, color: theme.muted },
        ],
      });

      if (pending) {
        screen.modal({ title: " unsaved changes ", width: 56, height: 9 }, (m) => {
          m.spacer(1);
          m.text(pending?.message ?? "", { fg: theme.foreground, align: "center", wrap: true });
          m.spacer(1);
          m.text("y to continue, any other key to stay", { fg: theme.muted, align: "center" });
          m.spacer("fill");
        });
      } else if (sheet && table && rows.length) {
        const record = table.rows[rows[cursor.row]!] ?? [];
        const height = clamp(table.columns.length + 6, 8, Math.max(8, app.height - 2));
        const labelWidth = clamp(Math.max(...table.columns.map((c) => stringWidth(c.name))) + 2, 8, 28);
        const valueWidth = Math.max(...record.map((cell) => stringWidth(displayCell(cell))), 12);
        // As wide as the row needs, so a short value sits beside its name, not across the screen.
        const width = clamp(labelWidth + valueWidth + 6, 40, Math.max(40, app.width - 8));
        screen.modal({ title: ` row ${(rows[cursor.row] ?? 0) + 1} `, width, height }, (m) => {
          m.keyValues(
            table.columns.map((column, i) => ({ label: column.name, value: displayCell(record[i] ?? "") })),
            { labelColor: theme.accent, labelWidth },
          );
          m.spacer("fill");
          m.text("Any key closes.", { fg: theme.muted, align: "center" });
        });
      } else if (stats && table) {
        const lines = statsRows(columnStats(table, cursor.col, rows));
        screen.modal({ title: ` ${table.columns[cursor.col]?.name ?? ""} `, width: 56, height: clamp(lines.length + 6, 10, Math.max(10, app.height - 2)) }, (m) => {
          m.keyValues(lines.map((line) => ({ label: line.label, value: displayCell(line.value) })), { labelColor: theme.accent, labelWidth: 12 });
          m.spacer("fill");
          m.text(rowFilter ? "Over the filtered rows. Any key closes." : "Any key closes.", { fg: theme.muted, align: "center" });
        });
      } else if (help) {
        screen.modal({ title: " readm3 — keys ", width: 56, height: 24 }, (m) => {
          m.keyValues(
            mode !== "edit" && gridding
                ? [
                    { label: "← ↑ ↓ → h j k l", value: "move the cell cursor" },
                    { label: "0 / $", value: "first / last column" },
                    { label: "g / G  space b", value: "top / bottom, page" },
                    { label: "o", value: "sort by column ▲ ▼ off" },
                    { label: "/", value: "filter: text col:x col>n !x" },
                    { label: "enter", value: "the row as a sheet" },
                    { label: "c", value: "column statistics" },
                    { label: "v", value: "grid / raw text" },
                    { label: "[ ]", value: "sheet, in a workbook" },
                    { label: "e / i", value: "edit the file" },
                    { label: "esc", value: "clear the filter" },
                    { label: "tab", value: "switch pane" },
                    { label: "q / ctrl+c", value: "quit" },
                  ]
                : mode === "edit"
              ? [
                  { label: "esc", value: "back to the preview" },
                  { label: "ctrl+g", value: "this help" },
                  { label: "ctrl+s", value: "save" },
                  { label: "ctrl+z / ctrl+y", value: "undo / redo" },
                  { label: "ctrl+k / ctrl+u", value: "kill to end / start" },
                  { label: "ctrl+a / ctrl+e", value: "line start / end" },
                  { label: "ctrl+← →", value: "by word" },
                  { label: "ctrl+home/end", value: "top / bottom" },
                  { label: "enter", value: "split, continuing a list" },
                  { label: "tab", value: "indent two spaces" },
                ]
              : [
                  { label: "↑ ↓  j k", value: "move / scroll" },
                  { label: "→ ← l h", value: "expand / collapse" },
                  { label: "enter", value: "open file" },
                  { label: "e / i", value: "edit this file" },
                  { label: "ctrl+s", value: "save" },
                  { label: "tab", value: "switch pane" },
                  { label: "space / b", value: "page down / up" },
                  { label: "g / G", value: "top / bottom" },
                  { label: "/", value: "filter files" },
                  { label: "s", value: "reveal spoilers" },
                  { label: "esc", value: "clear filter" },
                  { label: "r", value: "rescan and reload" },
                  { label: "[ ]", value: "sidebar width" },
                  { label: "?", value: "this help" },
                  { label: "q / ctrl+c", value: "quit" },
                ],
            { labelColor: theme.accent, labelWidth: 16 },
          );
          m.spacer(1);
          m.text("Any key closes.", { fg: theme.muted, align: "center" });
        });
      }
    });
  });

  /**
   * The raw buffer with a caret.
   *
   * Long lines scroll sideways rather than wrap: a caret inside a wrapped line
   * cannot say honestly which column of the file it is in.
   */
  function drawEditor(p: Container, ed: Editor, theme: Theme, w: number, h: number): void {
    const gutter = Math.max(3, String(ed.lines.length).length + 1);
    const textWidth = Math.max(8, w - gutter - 1);

    // Keep the caret on screen on both axes.
    if (ed.row < editTop) editTop = ed.row;
    else if (ed.row >= editTop + h) editTop = ed.row - h + 1;
    editTop = clamp(editTop, 0, Math.max(0, ed.lines.length - 1));

    const caretCol = displayCol(ed.lines[ed.row] ?? "", ed.col);
    if (caretCol < editLeft) editLeft = caretCol;
    else if (caretCol >= editLeft + textWidth) editLeft = caretCol - textWidth + 1;
    editLeft = Math.max(0, editLeft);

    for (let i = 0; i < h; i++) {
      const row = editTop + i;
      if (row >= ed.lines.length) {
        p.text("", { height: 1 });
        continue;
      }
      const line = expand(ed.lines[row] as string);
      const shown = line.slice(editLeft, editLeft + textWidth);
      const onCaretRow = row === ed.row;
      const caretAt = caretCol - editLeft;

      p.row({ height: 1 }, (r) => {
        r.text(`${String(row + 1).padStart(gutter - 1)} `, {
          width: gutter,
          fg: onCaretRow ? theme.accent : theme.border,
        });
        if (!onCaretRow) {
          r.text(shown, { width: textWidth, fg: theme.foreground });
          return;
        }
        // Split the line so the caret cell can be painted on its own.
        const before = shown.slice(0, caretAt);
        const under = shown.slice(caretAt, caretAt + 1) || " ";
        const after = shown.slice(caretAt + 1);
        if (before) r.text(before, { width: stringWidth(before), fg: theme.foreground });
        r.text(under, { width: Math.max(1, stringWidth(under)), fg: theme.background, bg: theme.cursor });
        if (after) r.text(after, { width: stringWidth(after), fg: theme.foreground });
        r.spacer("fill");
      });
    }
  }

  await app.start();
}
