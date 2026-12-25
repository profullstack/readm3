import { action, ApiError, request, signInHref, type CloudDocument, type CloudUser } from "./cloud.ts";
import * as stored from "./blobs.ts";
import { refreshUsage, showUsage } from "./usage.ts";
import { createFilesBrowser } from "./files-browser.ts";
import * as publicSync from "./public-sync.ts";
import { formatStorage, INLINE_MAX_BYTES, MAX_ACCOUNT_FILES, MAX_BLOB_BYTES, MAX_SHARED_BINARY_SOURCE, newBlobRef } from "../src/blob-store.ts";
import { pasteDialog, publish, sharing, history as versionHistory } from "./sharing.ts";
import { showSync } from "./sync.ts";
import { askPassphrase, autoSyncEnabled, DEFAULT_SYNC_LIMIT_MB, forgetPassphrase, schedule as scheduleSync, setAutoSync, setSyncLimitMb, startAutoSync, syncLimitMb, syncNow } from "./autosync.ts";
import { renderMarkdown } from "../src/markdown.ts";
import type { Flavor } from "../src/flavors.ts";
import { syncablePath, type ReaderSettings } from "../src/sync-schema.ts";
import { toHtml } from "./html.ts";
import { renderCode, type CodeView } from "./code-view.ts";
import { canPretty, pretty } from "../src/pretty.ts";
import { renderTable } from "./table-view.ts";
import { parseTable, TABLE_LANGUAGE } from "../src/csv.ts";
import { isWorkbookName } from "../src/xlsx.ts";
import { WorkbookSession, type Engine } from "../src/workbook-session.ts";
import { CsvSession } from "../src/csv-session.ts";
import { placeCursor, renderCells, renderWorkbook, type WorkbookActions } from "./workbook-view.ts";
import type { SourceEditor } from "./code-editor.ts";
import * as disk from "./disk.ts";
import * as fileHistory from "./history.ts";
import { awaitTopUp, openCheckout, showHistory } from "./history-panel.ts";
import { showSummary } from "./summary-panel.ts";
import { showAsk } from "./ask-panel.ts";
import { openPalette, rank, type PaletteItem } from "./palette.ts";
import { binaryType, detectLanguage, isPlayable, languageForName, looksBinary, MARKDOWN, type BinaryType } from "../src/code.ts";
import { createPlayer, type PlayerHandle } from "@profullstack/player";
import { accepts, bytesOf, comparePaths, kindOf, MAX_FILE_BYTES, MAX_FILES, MAX_WORKSPACE_BYTES, persist, rawUrl, restore, toBase64, type Document, type Workspace } from "./workspace.ts";

/** The starter workspace's content-addressed URL, defined by the build. */
declare const __SEED_URL__: string;
declare const __ENGINE_WASM__: string;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const reader = element("reader");
const content = element("document-content");
const editor = element("editor");
const filter = element<HTMLInputElement>("filter");
const fileList = element("file-list");
const theme = element<HTMLSelectElement>("theme");
const flavor = element<HTMLSelectElement>("flavor");
const saveStatus = element("save-status");
const filesInput = element<HTMLInputElement>("files-input");
const folderInput = element<HTMLInputElement>("folder-input");
const helpDialog = element<HTMLDialogElement>("help-dialog");
const urlDialog = element<HTMLDialogElement>("url-dialog");
const encoder = new TextEncoder();
let workspace: Workspace;
let cloudDocument: CloudDocument | null = null;
const shareToken = location.pathname.match(/^\/s\/([A-Za-z0-9_-]{43})$/)?.[1];
const cloudId = new URLSearchParams(location.search).get("doc");
const pasteToken = location.pathname.match(/^\/p\/([A-Za-z0-9_-]{43})$/)?.[1];
/** readm3.com/c/437301: a share link's voice code, read-only. */
const shareCode = location.pathname.match(/^\/c\/(\d{6})$/)?.[1];
interface PasteView { id: string; title: string; source: string; bytes: number; language: string; mime: string; file?: boolean; createdAt: string; expiresAt: string; }
let pasteDocument: PasteView | null = null;
let cloudSaving = false;
const codeContent = element("code-content");
const mediaContent = element("media-content");
let codeView: CodeView | null = null;
/** CodeMirror, downloaded the first time anything is edited, then kept for every file. */
let sourceEditor: SourceEditor | null = null;
let editorLoading: Promise<SourceEditor> | undefined;
let editorPath = "";
/** Files opened from disk that Ctrl+S writes back to, by workspace path. */
let diskEntries = new Map<string, disk.DiskEntry>();
/**
 * A large file, PDF or image the desktop app opened is read from disk, never copied into
 * browser storage, and its reader lasts one session. After a restart (handles restored by
 * disk.loadEntries) or a sync, each one gets its reader back, so it opens, and sync can
 * upload it, without opening the folder again.
 */
function reattachDisk() {
  for (const doc of workspace.documents) {
    const entry = diskEntries.get(doc.path);
    if (doc.blob && entry) stored.fromDisk(doc.blob, () => entry.handle.getFile());
  }
}
/** Whether the file has a place on disk and differs from what was last read or written there. */
let diskSynced = new Map<string, number>();
/** A copy that holds nothing the disk lacks: the same text, or unedited since it was last read or saved. */
const matchesDisk = (doc: Document) => diskEntries.has(doc.path) ? !unsavedOnDisk(doc) : diskSynced.get(doc.path) === disk.fingerprint(doc.source);
const unsavedOnDisk = (doc: Document) => { const entry = diskEntries.get(doc.path); return !!entry && disk.fingerprint(doc.source) !== entry.saved; };
/**
 * Disk files typed in here since they were last read from or written to disk. Only these
 * hold edits a change on disk must not replace: a copy that differs from disk because sync
 * brought another device's version is not an edit, and a save in another editor wins over it
 * (both versions stay in History). Kept across restarts so unsaved typing survives one.
 */
const typedHere = new Set<string>(((): string[] => { try { return JSON.parse(localStorage.getItem("readm3:typed") ?? "[]"); } catch { return []; } })());
/**
 * Straight to disk (the default): an edit to a file from disk is written to it as you type,
 * and a file is read from disk again whenever it is opened. Off, readm3 keeps your edits on
 * this device until Ctrl+S, as before.
 */
const diskDirect = (): boolean => { try { return localStorage.getItem("readm3:disk-direct") !== "0"; } catch { return true; } };
let diskWriteTimer: ReturnType<typeof setTimeout> | undefined;
let diskWritePath = "";
function writeThrough(path: string) {
  // Files in the readm3 folder are always written through: the folder is the account.
  if ((!diskDirect() && !mirrorFile(path)) || !diskEntries.has(path)) return;
  if (diskWritePath && diskWritePath !== path) void flushToDisk();
  diskWritePath = path;
  clearTimeout(diskWriteTimer);
  diskWriteTimer = setTimeout(() => void flushToDisk(), 400);
}
async function flushToDisk() {
  clearTimeout(diskWriteTimer);
  const path = diskWritePath;
  diskWritePath = "";
  const doc = workspace.documents.find((candidate) => candidate.path === path);
  const entry = diskEntries.get(path);
  if (!doc || !entry || doc.blob || (binaryType(path) && !isWorkbookName(path)) || !unsavedOnDisk(doc)) return;
  const source = doc.source;
  try {
    await disk.write(entry.handle, binaryType(path) ? bytesOf(doc) : source);
    entry.saved = disk.fingerprint(source);
    if (doc.source === source) typed(path, false);
    void disk.storeEntries(diskEntries);
    if (workspace.active === path) { markUnsaved(); saveStatus.textContent = `Saved to disk · ${path.split("/").at(-1)}`; }
  } catch (error) {
    notice(`${error instanceof Error ? error.message : "Could not write the file."} Your edits are kept here; Ctrl+S tries again.`);
  }
}
window.addEventListener("beforeunload", () => { if (diskWritePath) void flushToDisk(); });
async function syncedToDisk(path: string) {
  const doc = workspace.documents.find((candidate) => candidate.path === path);
  const entry = diskEntries.get(path);
  if (!doc || !entry) return;
  let text: string;
  try { text = await (await entry.handle.getFile()).text(); } catch { return; }
  if (disk.fingerprint(text) !== entry.saved || text === doc.source) return;
  try {
    await disk.write(entry.handle, doc.source);
    entry.saved = disk.fingerprint(doc.source);
    void disk.storeEntries(diskEntries);
    void fileHistory.record(path, text, "replaced by disk");
    if (workspace.active === path) markUnsaved();
  } catch { /* The copy stays here, marked unsaved; Ctrl+S writes it. */ }
}
function typed(path: string, on = true) {
  if (on === typedHere.has(path)) return;
  if (on) typedHere.add(path); else typedHere.delete(path);
  try { localStorage.setItem("readm3:typed", JSON.stringify([...typedHere])); } catch { /* This session only. */ }
}
let mediaUrl: string | null = null;
/** What the active document is on screen: Markdown, code in some language, or a PDF or image. */
const kind = () => kindOf(current());
const isCode = () => kind().kind === "code";
const isBinary = () => kind().kind === "binary";
const isMarkdown = () => kind().kind === "markdown";
/** A CSV or TSV: text like code (edited the same way), but read as a table. */
const isTable = () => { const active = kind(); return active.kind === "code" && active.language.id === TABLE_LANGUAGE; };
/** An Excel workbook: read as a grid with its charts, and edited cell by cell. */
const isWorkbook = () => !pasteDocument?.file && isWorkbookName(workspace.active);
/** The largest workbook edited here: a changed file is kept in the workspace, like any other edit. */
const MAX_EDITED_WORKBOOK = Math.floor(4 * 1024 * 1024 * 3 / 4);
/**
 * Signed in, the free tier has no file count and files up to 5 GB (src/blob-store.ts);
 * signed out, the workspace keeps its small local limits.
 */
let signedIn = false;
const ACCOUNT_LIMITS = "Sign in (free) for files up to 5 GB and up to 1,000,000 files.";
/** A stored file too large for the workspace (not a spilled small one): shown read-only. */
const isLarge = (doc = current()) => !!doc.blob && !doc.blob.digest;
const PREVIEW_BYTES = 1024 * 1024;
const formatBytes = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Shows the controls that make sense for the active document's kind. */
function applyKind() {
  const current = kind();
  element("flavor-label").hidden = current.kind !== "markdown";
  element("spoilers").hidden = current.kind !== "markdown";
  // A spreadsheet is always there to be typed in; its other view sorts and filters.
  const sheet = isWorkbook() || isTable();
  element("read-mode").textContent = sheet ? "Sort & filter" : "Read";
  element("code-tools").hidden = current.kind !== "code" || isTable();
  element("pretty").hidden = current.kind !== "code" || !canPretty(current.language.id, workspace.active);
  element("copy").hidden = current.kind === "binary" || isLarge();
  // Any file can be summarized but text too large to open here (a large PDF or image still can).
  // Audio and video have nothing to read.
  element("summarize").hidden = (isLarge() && current.kind !== "binary") || (current.kind === "binary" && isPlayable(current.binary)) || !!pasteDocument?.file;
  element("file-mark").textContent = current.kind === "markdown" ? "M↓" : current.kind === "code" ? current.language.extensions[0]!.toUpperCase()
    : current.binary.kind === "document" ? workspace.active.split(".").at(-1)!.toUpperCase() : current.binary.label.split(" ")[0]!.toUpperCase();
  element<HTMLButtonElement>("edit-mode").disabled = (isWorkbook() ? workbookSize() > MAX_EDITED_WORKBOOK : current.kind === "binary" || isLarge()) || !!pasteDocument || (!!cloudDocument && !cloudDocument.canEdit);
  if (!cloudDocument && !pasteDocument) element("history").hidden = current.kind === "binary" || isLarge();
  element("reload-disk").hidden = !!cloudDocument || !!pasteDocument;
  element("disk-direct").hidden = !!cloudDocument || !!pasteDocument || !disk.supported();
}

/** Whether the active file may be edited here: not a paste, not a view-only link, not a PDF, image or file over 4 MB. */
function canEdit(): boolean {
  return !pasteDocument && !isBinary() && !isLarge() && (!cloudDocument || cloudDocument.canEdit);
}

const workbookSize = () => { const doc = current(); return doc.blob ? doc.blob.size : Math.floor(doc.source.length * 3 / 4); };

function cloudControls() {
  element("sync-workspace").hidden = !!cloudDocument;
  element("cloud-save").hidden = !cloudDocument?.canEdit;
  element("history").hidden = !cloudDocument?.canManage;
  element("share").hidden = !!cloudDocument && !cloudDocument.canManage;
  element<HTMLButtonElement>("edit-mode").disabled = !!cloudDocument && !cloudDocument.canEdit;
  if (cloudDocument) {
    element("file-pane").querySelectorAll<HTMLElement>(".open-actions,.extra-actions,.filter-label,.local-note").forEach(el => el.hidden = true);
    saveStatus.textContent = cloudDocument.pinned ? "Viewing a saved version" : cloudDocument.canEdit ? "Saved online · opens in read mode" : "View only";
  }
}

function adoptCloud(doc: CloudDocument) {
  cloudDocument = doc;
  workspace = { name: "Shared Markdown", active: doc.title, documents: [{ path: doc.title, source: doc.version.source }] };
  pendingSave = false;
  saveFailed = false;
  openDocument(doc.title);
  cloudControls();
}

/** A paste is somebody's private link: shown read-only, never written into this device's workspace. */
function adoptPaste(paste: PasteView) {
  pasteDocument = paste;
  // The server decided the language once, on create; the title alone might not carry it.
  workspace = { name: "Private link", active: paste.title, documents: [{ path: paste.title, source: paste.source, language: paste.language }] };
  pendingSave = false;
  saveFailed = false;
  openDocument(paste.title);
  element("sync-workspace").hidden = true;
  element("share").hidden = true;
  element("history").hidden = true;
  element("cloud-save").hidden = true;
  element("paste-delete").hidden = false;
  element("paste-share").hidden = true;
  element("new-paste").hidden = false;
  const raw = element<HTMLAnchorElement>("raw-link");
  raw.href = `/p/${pasteToken}/raw`;
  raw.hidden = false;
  element<HTMLButtonElement>("edit-mode").disabled = true;
  element("file-pane").querySelectorAll<HTMLElement>(".open-actions,.extra-actions,.filter-label,.local-note").forEach(el => el.hidden = true);
  saveStatus.textContent = `Private link · expires ${new Date(paste.expiresAt).toLocaleString()}`;
  if (paste.file) for (const name of ["copy", "summarize", "history"]) element(name).hidden = true;
}

async function saveCloud() {
  if (!cloudDocument?.canEdit || !pendingSave || cloudSaving) return;
  cloudSaving = true;
  const button = element<HTMLButtonElement>("cloud-save");
  button.disabled = true;
  const savingRevision = revision;
  try {
    const body = { source: current().source, baseVersion: cloudDocument.currentVersion };
    const saved = shareToken ? await request<CloudDocument>(`shared/${shareToken}`, "PATCH", body)
      : await action<CloudDocument>("documents_update", { documentId: cloudDocument.id, ...body });
    cloudDocument = saved;
    if (revision === savingRevision) { pendingSave = false; saveFailed = false; saveStatus.textContent = "Version saved online"; }
    else saveStatus.textContent = "Unsaved changes · save a new version";
  } catch (error) {
    saveFailed = true;
    const message = error instanceof Error ? error.message : "Could not save this version.";
    saveStatus.textContent = "Not saved · your draft is still open";
    notice(message);
  } finally { cloudSaving = false; button.disabled = false; }
}
let editing = false;
let spoilers = false;
let pendingSave = false;
let revision = 0;
let saveTimer: ReturnType<typeof setTimeout>;
let noticeTimer: ReturnType<typeof setTimeout>;
let importBusy = false;
let saveFailed = false;
const collapsed = new Set<string>();
/**
 * A workspace of thousands of files (a whole ~/Desktop) shows its top folders with every
 * folder below them folded, except the way to the open file; a small one shows everything.
 */
function foldLarge(open: string) {
  collapsed.clear();
  if (workspace.documents.length <= 2000) return;
  const parts = open.split("/");
  const keep = new Set(parts.slice(0, -1).map((_, depth) => parts.slice(0, depth + 1).join("/")));
  for (const doc of workspace.documents) {
    const folders = doc.path.split("/");
    for (let depth = 1; depth < folders.length - 1; depth++) {
      const path = folders.slice(0, depth + 1).join("/");
      if (!keep.has(path)) collapsed.add(path);
    }
  }
}

function notice(message: string) {
  element("notice").textContent = message;
  element("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element("notice").hidden = true; }, 6500);
}

function current(): Document { return workspace.documents.find((doc) => doc.path === workspace.active)!; }

/**
 * With nothing else open, an empty Untitled document is on screen, as in any editor. It is
 * kept nowhere (not this device's storage, not sync, not disk) until something is typed in
 * it; then it is a note like any other, and Ctrl+S picks where it goes on disk.
 */
let blankPath = "";
const isBlank = (doc: Document) => !!blankPath && doc.path === blankPath && doc.source === "";
/** The workspace as stored and synced: the untouched blank document left out. */
function keptWorkspace(): Workspace {
  if (!blankPath) return workspace;
  const documents = workspace.documents.filter((doc) => !isBlank(doc));
  if (!documents.length || documents.length === workspace.documents.length) return workspace;
  const active = documents.some((doc) => doc.path === workspace.active) ? workspace.active : documents[0]!.path;
  return { ...workspace, active, documents };
}
function openBlank() {
  if (!(blankPath && workspace.documents.some(isBlank))) {
    const taken = new Set(workspace.documents.map((doc) => doc.path));
    let path = "Untitled.md";
    for (let n = 2; taken.has(path); n++) path = `Untitled ${n}.md`;
    workspace.documents = [...workspace.documents, { path, source: "" }].sort((a, b) => comparePaths(a.path, b.path));
    blankPath = path;
  }
  tabs = [blankPath];
  openDocument(blankPath);
  setMode(true, true);
}
/** Leaving the blank document untouched drops it. */
function dropBlank(next: string) {
  if (!blankPath || next === blankPath) return;
  if (workspace.documents.some(isBlank)) workspace.documents = workspace.documents.filter((doc) => !isBlank(doc));
  blankPath = "";
}

async function save() {
  if (pasteDocument) return;
  if (cloudDocument) { await saveCloud(); return; }
  clearTimeout(saveTimer);
  const savingRevision = revision;
  pendingSave = true;
  try {
    await persist(keptWorkspace());
    if (revision === savingRevision) {
      // Every saved edit reaches the account a few seconds later, unless it came from sync.
      if (!applyingSync) scheduleSync();
      pendingSave = false;
      saveFailed = false;
      const unsaved = unsavedOnDisk(current());
      saveStatus.textContent = unsaved ? "Saved on this device · Ctrl+S writes it to disk" : diskEntries.has(current().path) ? "Saved to disk" : "Saved on this device";
      markUnsaved();
      updateUsage();
    }
  } catch {
    saveFailed = true;
    saveStatus.textContent = "Browser storage unavailable — download to keep your files";
  }
}

let applyingSync = false;
/** A workspace and settings from the account (Sync dialog or automatic sync) replace this device's. */
async function applySynced(incoming: Workspace | undefined, settings: ReaderSettings | undefined) {
  applyingSync = true;
  try {
    clearTimeout(saveTimer);
    if (incoming) {
      // Straight to disk: a file another device changed is written to its file here too,
      // unless the file changed on disk meanwhile (then the disk wins, as everywhere else).
      const before = new Map(workspace.documents.map((doc) => [doc.path, doc]));
      const toDisk = incoming.documents.filter((doc) => {
        const old = before.get(doc.path);
        return (diskDirect() || !!mirrorFile(doc.path)) && !!old && diskEntries.has(doc.path) && !doc.blob && !binaryType(doc.path) && doc.source !== old.source && !unsavedOnDisk(old);
      }).map((doc) => doc.path);
      // The readm3 folder follows: deleted elsewhere goes to the trash here (if unchanged on disk).
      const keepFromFolder = await mirrorBeforeSync(before, incoming);
      await persist(incoming);
      workspace = incoming;
      reattachDisk();
      for (const path of toDisk) void queueDisk(() => syncedToDisk(path));
      if (keepFromFolder.length) {
        void disk.fromDesktop(keepFromFolder).then((picked) => importFiles(picked, workspace.name, true, true)).then((count) => {
          if (count) notice(`${count} file(s) deleted on another device had changed in your readm3 folder, so they were kept.`);
        });
      }
      scheduleMirror(500);
      filter.value = "";
      foldLarge(workspace.active);
    }
    if (settings?.theme && [...theme.options].some((option) => option.value === settings.theme)) theme.value = settings.theme;
    if (settings?.flavor) flavor.value = settings.flavor;
    storePreference("theme", theme.value);
    storePreference("flavor", flavor.value);
    document.documentElement.dataset.theme = theme.value;
    openDocument(workspace.documents.some((doc) => doc.path === workspace.active) ? workspace.active : workspace.documents[0]!.path, false);
    await save();
  } finally { applyingSync = false; }
}

function changed() {
  revision++;
  pendingSave = true;
  if (cloudDocument) { saveStatus.textContent = "Unsaved changes · save a new version"; return; }
  saveStatus.textContent = "Saving on this device…";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void save(), 300);
  // A file inside something made world readable is sent again a few seconds later.
  publicSync.schedule();
  scheduleMirror();
  if (filesBrowser && !filesPane.hidden) filesBrowser.render();
}

/** The dot on the active file's row, tab and heading when its disk copy is behind. */
function markUnsaved() {
  const unsaved = unsavedOnDisk(current());
  element("document-name").classList.toggle("unsaved", unsaved);
  fileList.querySelector(`[aria-current="page"]`)?.classList.toggle("unsaved", unsaved);
  tabBar.querySelector(`[aria-selected="true"]`)?.classList.toggle("unsaved", unsaved);
}

/** Files opened this session, left to right, as in any editor; closing a tab keeps the file. */
const tabBar = element("tabs");
let tabs: string[] = [];
function renderTabs() {
  const local = !cloudDocument && !pasteDocument;
  tabs = tabs.filter((path) => workspace.documents.some((doc) => doc.path === path));
  if (local && !tabs.includes(workspace.active)) tabs.push(workspace.active);
  tabBar.hidden = !local;
  tabBar.replaceChildren(...tabs.map((path) => {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(path === workspace.active));
    tab.title = path;
    if (unsavedOnDisk(workspace.documents.find((doc) => doc.path === path)!)) tab.classList.add("unsaved");
    const open = document.createElement("button");
    open.className = "tab-name";
    open.textContent = path.split("/").at(-1)!;
    open.onclick = () => { if (path !== workspace.active) openDocument(path); };
    open.onauxclick = (event) => { if (event.button === 1) closeTab(path); };
    tab.oncontextmenu = (event) => { event.preventDefault(); showTabMenu(path, event.clientX, event.clientY); };
    const close = document.createElement("button");
    close.className = "tab-close";
    close.textContent = "×";
    close.setAttribute("aria-label", `Close ${path}`);
    close.disabled = path === blankPath && tabs.length === 1 && workspace.documents.some(isBlank);
    close.onclick = () => closeTab(path);
    tab.append(open, close);
    return tab;
  }));
  tabBar.querySelector(`[aria-selected="true"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  // The active file goes with the tabs: the workspace record saves 300 ms later, and a
  // quick reload would otherwise reopen the old file and bring back a closed tab.
  if (local) storePreference("tabs", JSON.stringify({ tabs, active: workspace.active }));
}

function closeTab(path: string) {
  // The last tab gives way to another file: one file is always on screen.
  // The last tab closes to an empty Untitled document, unless that is what is closing.
  if (tabs.length < 2) {
    if (path === blankPath && workspace.documents.some(isBlank)) return;
    openBlank();
    return;
  }
  const index = tabs.indexOf(path);
  tabs = tabs.filter((tab) => tab !== path);
  if (path === workspace.active) openDocument(tabs[Math.min(index, tabs.length - 1)]!);
  else renderTabs();
}

function closeOtherTabs(path: string) {
  tabs = [path];
  if (path === workspace.active) renderTabs(); else openDocument(path);
}

/** Every tab closes, and an empty Untitled document takes their place. */
function closeAllTabs() { openBlank(); }

/** Right-click on a tab: reload it from disk, or close it, the others, or all of them. */
const tabMenu = element("tab-menu");
function hideTabMenu() { tabMenu.hidden = true; tabMenu.replaceChildren(); }
/*
 * Open in another app (desktop): the system's default app, or one the person picks ("Open with…",
 * Photoshop, Sublime), remembered per file type. A file read from disk opens itself, so a save
 * there comes back here like any other editor's; a file with no copy on this computer opens as a
 * temporary copy (with the readm3 folder on, every file has one).
 */
const OPEN_COPY_MAX = 512 * 1024 * 1024;
export interface ElsewhereItem { label: string; run: () => void }
async function elsewhereSource(path: string): Promise<{ file?: string; name: string; data?: string | Uint8Array }> {
  if (diskWritePath === path) await flushToDisk();
  const name = path.split("/").at(-1)!;
  const entry = diskEntries.get(path);
  const file = entry && disk.desktopPath(entry.handle);
  if (file) return { file, name };
  const doc = workspace.documents.find((candidate) => candidate.path === path);
  if (!doc) throw new Error(`${name} is not in this workspace.`);
  if (doc.blob && !doc.source) {
    if (doc.blob.size > OPEN_COPY_MAX) throw new Error(`${name} is too large to open as a copy. Turn on the readm3 folder in Files and open it from there.`);
    return { name, data: new Uint8Array(await (await stored.bytes(doc.blob)).arrayBuffer()) };
  }
  return { name, data: binaryType(path) ? bytesOf(doc) : doc.source };
}
async function openElsewhere(path: string, app?: string) {
  const bridge = disk.desktop!;
  try {
    const source = await elsewhereSource(path);
    const result = app === undefined ? await bridge.openPath!(source.file, source.name, source.data)
      : await bridge.openWith!(source.file, source.name, source.data, app === "" ? undefined : app);
    if (result?.copy) notice(`${source.name} opened as a copy: edits made there stay in that copy. Turn on the readm3 folder (Files) to edit in other apps and keep them in sync.`);
  } catch (error) { notice(`Could not open ${path.split("/").at(-1)}: ${error instanceof Error ? error.message : "unknown error"}.`); }
}
/** "Open in default app", the apps chosen before for this kind of file, "Open with…", "Show in folder". */
async function elsewhereItems(path: string): Promise<ElsewhereItem[]> {
  const bridge = disk.desktop;
  if (!bridge?.openPath || !workspace.documents.some((doc) => doc.path === path)) return [];
  const name = path.split("/").at(-1)!;
  let apps: { path: string; name: string }[] = [];
  try { apps = await bridge.openWithList?.(name) ?? []; } catch { /* None remembered. */ }
  const entry = diskEntries.get(path);
  const file = entry && disk.desktopPath(entry.handle);
  return [
    { label: "Open in default app", run: () => void openElsewhere(path) },
    ...apps.map((app) => ({ label: `Open with ${app.name}`, run: () => void openElsewhere(path, app.path) })),
    ...bridge.openWith ? [{ label: "Open with…", run: () => void openElsewhere(path, "") }] : [],
    ...file && bridge.showPath ? [{ label: "Show in folder", run: () => void bridge.showPath!(file).catch(() => notice("Could not show the file.")) }] : [],
  ];
}

function showTabMenu(path: string, x: number, y: number) {
  const item = (label: string, run: () => void, disabled = false) => {
    const button = document.createElement("button");
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.disabled = disabled;
    button.onclick = () => { hideTabMenu(); run(); };
    return button;
  };
  const isTab = tabs.includes(path) || path === workspace.active;
  const render = (elsewhere: ElsewhereItem[]) => tabMenu.replaceChildren(
    ...elsewhere.map((entry) => item(entry.label, entry.run)),
    ...elsewhere.length ? [document.createElement("hr")] : [],
    item("Reload from disk", () => void reloadFromDisk(path)),
    ...isTab ? [
      document.createElement("hr"),
      item("Close tab", () => closeTab(path), path === blankPath && tabs.length === 1),
      item("Close all but this tab", () => closeOtherTabs(path), tabs.length < 2),
      item("Close all tabs", closeAllTabs, path === blankPath && tabs.length === 1),
    ] : [],
  );
  render([]);
  tabMenu.hidden = false;
  // The remembered apps come from the desktop app; the menu fills in as soon as they are known.
  void elsewhereItems(path).then((elsewhere) => {
    if (tabMenu.hidden || !elsewhere.length) return;
    render(elsewhere);
    const { width, height } = tabMenu.getBoundingClientRect();
    tabMenu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
    tabMenu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  });
  const { width, height } = tabMenu.getBoundingClientRect();
  tabMenu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
  tabMenu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  tabMenu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
}
document.addEventListener("pointerdown", (event) => { if (!tabMenu.hidden && !tabMenu.contains(event.target as Node)) hideTabMenu(); });
document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !tabMenu.hidden) { event.stopPropagation(); hideTabMenu(); } }, true);
window.addEventListener("blur", hideTabMenu);
window.addEventListener("resize", hideTabMenu);

function showPalette(initial: string) {
  const files = (): PaletteItem[] => workspace.documents.map((doc) => ({ label: doc.path, detail: kindOf(doc).kind === "binary" ? "view" : undefined, run: () => openDocument(doc.path) }));
  openPalette({
    placeholder: "Go to file… (type > for commands)",
    initial,
    items: (query) => query.startsWith(">") ? rank(query.slice(1), commands()) : cloudDocument || pasteDocument ? [] : rank(query, files()),
  });
}

/** Everything the toolbar and keys do, by name, for the command palette. */
function commands(): PaletteItem[] {
  const command = (label: string, run: () => void, detail?: string): PaletteItem => ({ label, run, detail });
  const local = !cloudDocument && !pasteDocument;
  const withEditor = (run: (ready: SourceEditor) => void) => () => { if (!canEdit()) { notice("This file is read-only here."); return; } setMode(true, true, false, true); void loadEditor().then(run); };
  return [
    ...local ? [
      command("Files: Browse, upload and share files", () => showFiles(true)),
      command("File: Open folder…", () => void openFromDisk(true)),
      command("File: Open files…", () => void openFromDisk(false)),
      command("File: Open URL…", () => urlDialog.showModal()),
      command("File: New note", () => element("new-file").click()),
      command("File: Save", () => void saveFile(), "Ctrl+S"),
      command("File: Save As…", () => void saveFile(true), "Ctrl+Shift+S"),
      command("File: Reload from disk", () => void reloadFromDisk(), disk.desktop ? "Ctrl+Shift+R" : undefined),
      command(`File: ${diskDirect() ? "Turn off" : "Turn on"} auto-save to disk`, () => element("disk-direct").click()),
      command("File: Close tab", () => closeTab(workspace.active)),
      command("File: Close all but this tab", () => closeOtherTabs(workspace.active)),
      command("File: Close all tabs", closeAllTabs),
      command("File: History", openHistory),
      command("Billing: Add funds", () => openCheckout("palette")),
      command("Billing: Usage and limits", showUsage),
      command("Sync: Sync this workspace to your account", () => element("sync-workspace").click()),
    ] : [],
    ...cloudDocument?.canEdit ? [command("File: Save version", () => void saveCloud(), "Ctrl+S")] : [],
    command("File: Download", download),
    ...isLarge() && !isBinary() ? [] : [command("File: Summarize with AI", summarize)],
    command("AI: Ask about these files", askAi),
    command("View: Read", () => setMode(false), "Esc"),
    ...canEdit() ? [command("View: Edit", () => setMode(true), "e")] : [],
    command("View: Toggle sidebar", () => document.body.classList.toggle("sidebar-hidden")),
    command("View: Toggle word wrap", () => element("wrap").click()),
    command("Edit: Find and replace", withEditor((ready) => ready.find()), "Ctrl+F"),
    command("Edit: Pretty (format this file)", () => element("pretty").click()),
    command("Edit: Fold all", () => element("fold-all").click()),
    command("Edit: Unfold all", () => element("unfold-all").click()),
    ...[...theme.options].map((option) => command(`Theme: ${option.text}`, () => { theme.value = option.value; theme.dispatchEvent(new Event("change")); })),
    command("Help: Keyboard shortcuts", () => helpDialog.showModal(), "?"),
  ];
}

function setFilesOpen(open: boolean) {
  document.body.classList.toggle("files-open", open);
  element("toggle-files").setAttribute("aria-expanded", String(open));
}

function renderFiles(focusPath?: string) {
  const query = filter.value.toLocaleLowerCase().trim();
  const docs = workspace.documents.filter((doc) => doc.path.toLocaleLowerCase().includes(query));
  fileList.replaceChildren();
  const directories = new Set<string>();
  for (const doc of docs) {
    const parts = doc.path.split("/");
    let hidden = false;
    for (let depth = 0; depth < parts.length - 1; depth++) {
      const path = parts.slice(0, depth + 1).join("/");
      if (!directories.has(path)) {
        directories.add(path);
        const row = fileRow(path, parts[depth], depth, true);
        row.setAttribute("aria-expanded", String(query !== "" || !collapsed.has(path)));
        fileList.append(row);
      }
      if (!query && collapsed.has(path)) { hidden = true; break; }
    }
    if (!hidden) fileList.append(fileRow(doc.path, parts.at(-1)!, parts.length - 1, false, doc));
  }
  if (!docs.length) {
    const empty = document.createElement("p");
    empty.className = "empty-files";
    empty.textContent = "No files match your filter.";
    fileList.append(empty);
  }
  element("file-count").textContent = String(workspace.documents.length).padStart(2, "0");
  element("workspace-name").textContent = workspace.name;
  if (focusPath) Array.from(fileList.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.dataset.path === focusPath)?.focus();
}

function fileRow(path: string, name: string, depth: number, directory: boolean, doc?: Document) {
  const row = document.createElement("button");
  row.className = `file-row${directory ? " folder-row" : ""}`;
  row.dataset.path = path;
  row.style.paddingLeft = `${10 + depth * 15}px`;
  row.title = path;
  if (!directory && path === workspace.active) row.setAttribute("aria-current", "page");
  if (doc && unsavedOnDisk(doc)) row.classList.add("unsaved");
  const icon = document.createElement("span");
  icon.className = "file-icon";
  icon.setAttribute("aria-hidden", "true");
  const fileKind = doc ? kindOf(doc) : null;
  icon.textContent = directory ? (filter.value || !collapsed.has(path) ? "▾" : "▸") : fileKind!.kind === "markdown" ? "M↓" : fileKind!.kind === "code" ? (fileKind!.language.id === TABLE_LANGUAGE ? "▦" : "{}") : "▣";
  const label = document.createElement("span");
  label.className = "row-name";
  label.textContent = name;
  row.append(icon, label);
  if (!directory) row.addEventListener("contextmenu", (event) => { event.preventDefault(); showTabMenu(path, event.clientX, event.clientY); });
  row.addEventListener("click", () => {
    if (directory) {
      if (collapsed.has(path)) collapsed.delete(path); else collapsed.add(path);
      renderFiles(path);
    } else openDocument(path);
  });
  return row;
}

function progress() {
  const pane = editing && sourceEditor ? sourceEditor.view.scrollDOM : reader;
  const range = pane.scrollHeight - pane.clientHeight;
  element("reading-progress").textContent = `${range <= 0 ? 100 : Math.round(pane.scrollTop / range * 100)}%`;
}

let previousRender = "";
/**
 * A PDF or image: the browser's own viewer on a blob URL, which is revoked when the next
 * one is made. An office document or e-book the browser cannot show gets a card instead.
 */
function renderMedia(mime: string, media: BinaryType["kind"], label: string) {
  const key = JSON.stringify(["media", workspace.active, current().source.length]);
  if (key === previousRender) return;
  previousRender = key;
  showMedia(new Blob([bytesOf(current()).buffer as ArrayBuffer], { type: mime }), media, label);
}

/** The one media player on screen, and the file it plays; any other file shown ends it. */
let player: PlayerHandle | null = null;
let playerFor: string | null = null;
function stopPlayer() {
  player?.destroy();
  player = null;
  playerFor = null;
}

/**
 * Audio or video in @profullstack/player: one control bar for every format, keyboard
 * control, a remembered volume and speed, and a resume position per file. `src` is a
 * blob URL for a file in the editor, or the streamed raw link of a file paste.
 */
function mountPlayer(src: string, media: "audio" | "video", mime: string, mediaId: string) {
  stopPlayer();
  const stage = document.createElement("div");
  stage.className = `media-player media-player-${media}`;
  mediaContent.append(stage);
  player = createPlayer(stage, {
    src,
    mimeType: mime,
    kind: media === "audio" ? "audio" : "mp4",
    audio: media === "audio",
    mediaId: `readm3:${mediaId}`,
    unplayableAdvice: "Download it and open it in your own player.",
  });
  playerFor = workspace.active;
}

/** What stands in for a file the browser cannot show. */
function documentCard(blob: Blob, label: string, why: string) {
  const card = document.createElement("div");
  card.className = "media-card";
  const title = document.createElement("strong");
  title.textContent = current().path.split("/").at(-1)!;
  const summarizeButton = document.createElement("button");
  summarizeButton.type = "button";
  summarizeButton.className = "primary-action";
  summarizeButton.textContent = "Summarize with AI";
  summarizeButton.onclick = summarize;
  const downloadButton = document.createElement("button");
  downloadButton.type = "button";
  downloadButton.className = "ghost";
  downloadButton.textContent = "Download";
  downloadButton.onclick = download;
  const line = document.createElement("p");
  line.textContent = `${label} · ${formatBytes(blob.size)}. ${why} Summarize reads it for you, and Download opens it in your own app.`;
  card.append(title, line, summarizeButton, " ", downloadButton);
  mediaContent.replaceChildren(card);
}

function showMedia(blob: Blob, media: BinaryType["kind"], label: string) {
  content.hidden = true;
  codeContent.hidden = true;
  mediaContent.hidden = false;
  codeView = null;
  stopPlayer();
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = URL.createObjectURL(blob);
  mediaContent.replaceChildren();
  mediaContent.classList.remove("workbook-view");
  if (media === "document" && isWorkbook()) { void showWorkbook(blob, label); return; }
  if (media === "audio" || media === "video") {
    mountPlayer(mediaUrl, media, blob.type, current().path);
    const note = document.createElement("p");
    note.className = "media-note";
    note.textContent = `${label} · ${formatBytes(blob.size)}. Space plays and pauses, the arrows seek; Download keeps a copy.`;
    mediaContent.append(note);
    return;
  }
  if (media === "document") { documentCard(blob, label, "Browsers cannot show this file."); return; }
  if (media === "image") {
    const image = document.createElement("img");
    image.src = mediaUrl;
    image.alt = current().path;
    mediaContent.append(image);
  } else {
    const embed = document.createElement("embed");
    embed.type = blob.type;
    embed.src = mediaUrl;
    embed.title = current().path;
    mediaContent.append(embed);
  }
  const note = document.createElement("p");
  note.className = "media-note";
  const link = document.createElement("a");
  link.href = mediaUrl;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Open in a new tab";
  note.append(`${label}, shown by your browser. `, link, ", or Download to keep a copy.");
  mediaContent.append(note);
}

/** The workbook on screen, kept while its bytes are the ones it was read from, or the ones it last wrote. */
let sheetSession: { path: string; bytes: string; session: WorkbookSession } | null = null;
let sheetEditing = false;
let sheetEngine: Promise<Engine> | undefined;
/** What identifies the bytes shown now: a stored file's id, or the text of the base64. */
const sheetBytes = (doc = current()) => doc.blob ? `blob:${doc.blob.id}` : doc.source;

/** sk33p's engine, fetched the first time a workbook is edited; a new one each time, as each holds one workbook. */
async function loadEngine(): Promise<Engine> {
  const { loadEngine: load } = await import("@profullstack/sk33p-engine");
  return load({ locateFile: () => __ENGINE_WASM__ });
}

/** Whether the open spreadsheet's cells can be typed in here. */
const canEditCells = () => !pasteDocument && (!cloudDocument || cloudDocument.canEdit) && (isWorkbook() ? workbookSize() <= MAX_EDITED_WORKBOOK : isTable() && !isLarge());
/** Set for one drawing of the grid: a file reloaded behind what someone is doing does not take the keyboard. */
let sheetFocus = true;
/** What both kinds of spreadsheet ask of the page around them. */
const sheetActions = (changed: () => void): WorkbookActions => ({
  copy: (text) => navigator.clipboard.writeText(text).then(() => notice("Copied the rows shown as CSV."), () => notice("The browser refused clipboard access. Use Download view instead.")),
  save: (text, name) => saveBlob(new Blob([text], { type: "text/csv;charset=utf-8" }), name),
  notice,
  done: () => setMode(false),
  changed,
  ...canEditCells() && { edit: () => setMode(true) },
});

/** The CSV on screen as cells, kept with its undo while the file is what it last wrote. */
let csvSession: { path: string; source: string; session: CsvSession } | null = null;
const tableKey = () => JSON.stringify(["code", workspace.active, current().source, TABLE_LANGUAGE]);
function cellsOf(path: string, source: string): CsvSession {
  if (csvSession?.path !== path || csvSession.source !== source) csvSession = { path, source, session: new CsvSession(source, path) };
  return csvSession.session;
}
function showCsv() {
  const path = workspace.active;
  // One grid in the page at a time.
  if (mediaContent.classList.contains("workbook-view")) mediaContent.replaceChildren();
  const actions = sheetActions(() => {
    const doc = current();
    if (workspace.active !== path || csvSession?.path !== path) return;
    doc.source = csvSession.source = csvSession.session.text();
    previousRender = tableKey();
    if (diskEntries.has(path)) { typed(path); writeThrough(path); }
    documentInfo();
    markUnsaved();
    changed();
  });
  if (sheetEditing) { renderCells(codeContent, cellsOf(path, current().source), path, { ...actions, asText: () => setMode(true, true, false, true) }, sheetFocus); return; }
  renderTable(codeContent, current().source, path, { ...actions, ...actions.edit && { edit: (row: number, col: number) => {
    const session = cellsOf(path, current().source);
    const rows = session.filledRows();
    // The table counts its records without the header; the file's rows count everything.
    placeCursor(path, "", rows[row + rows.length - parseTable(current().source, { name: path }).rows.length]!, col + 1);
    setMode(true);
  } } });
}

async function showWorkbook(blob: Blob, label: string) {
  const path = workspace.active;
  const bytes = sheetBytes();
  const still = () => workspace.active === path && sheetBytes() === bytes;
  mediaContent.classList.add("workbook-view");
  if (sheetSession?.path !== path || sheetSession.bytes !== bytes) {
    const opening = document.createElement("p");
    opening.className = "media-note";
    opening.textContent = "Opening the workbook…";
    mediaContent.replaceChildren(opening);
    try {
      const session = await WorkbookSession.open(new Uint8Array(await blob.arrayBuffer()));
      if (!still()) return;
      sheetSession = { path, bytes, session };
    } catch (error) {
      if (!still()) return;
      sheetEditing = false;
      mediaContent.classList.remove("workbook-view");
      documentCard(blob, label, error instanceof Error ? error.message : "This workbook could not be opened.");
      return;
    }
  }
  codeContent.replaceChildren();
  const { session } = sheetSession!;
  if (sheetEditing) {
    try {
      const engine = await (sheetEngine ??= loadEngine());
      if (!still() || !sheetEditing) return;
      sheetEngine = undefined;
      session.startEditing(engine);
    } catch (error) {
      sheetEngine = undefined;
      if (!still()) return;
      sheetEditing = false;
      applyMode();
      notice(error instanceof Error && /1904/.test(error.message) ? error.message : "The spreadsheet engine could not load. Check your connection and try again.");
    }
  }
  renderWorkbook(mediaContent, session, path, sheetEditing, sheetActions(() => { void keepWorkbook(path); }), sheetFocus);
  progress();
}

/** Writes the edited workbook into the workspace, one save at a time; the last change always gets one. */
let keeping: Promise<void> | null = null;
let keepAgain = false;
function keepWorkbook(path: string): Promise<void> {
  if (keeping) { keepAgain = true; return keeping; }
  return keeping = (async () => {
    try {
      do {
        keepAgain = false;
        const held = sheetSession;
        const doc = workspace.documents.find((candidate) => candidate.path === path);
        if (!doc || held?.path !== path) return;
        // Another copy arrived meanwhile (disk, sync): that one stands, and these edits were to the old one.
        if (sheetBytes(doc) !== held.bytes) return;
        const source = toBase64(await held.session.save());
        if (sheetBytes(doc) !== held.bytes) return;
        if (source.length > MAX_FILE_BYTES) { notice("This workbook has grown past 3 MB, the most edited here. Undo the last change, or download it."); return; }
        // A file read straight from disk becomes an ordinary edited file, written back the same way as text.
        if (doc.blob) { void stored.forget(doc.blob); delete doc.blob; }
        doc.source = source;
        held.bytes = source;
        if (workspace.active === path) previousRender = JSON.stringify(["media", path, source.length]);
        if (diskEntries.has(path)) { typed(path); writeThrough(path); }
        if (workspace.active === path) { documentInfo(); markUnsaved(); }
        changed();
      } while (keepAgain);
    } catch (error) {
      notice(`${error instanceof Error ? error.message : "The workbook could not be saved."} Your changes are still on screen.`);
    } finally { keeping = null; }
  })();
}

/**
 * A file paste (an MP3, a video, an archive, anything too large for the database): its
 * bytes stay on the server and are streamed from the raw link, so audio and video play
 * and seek without downloading the whole file first.
 */
function showFilePaste(paste: PasteView) {
  if (previousRender === "paste-file") return;
  previousRender = "paste-file";
  content.hidden = true;
  codeContent.hidden = true;
  mediaContent.hidden = false;
  codeView = null;
  mediaContent.replaceChildren();
  const raw = `/p/${pasteToken}/raw`;
  const kind = paste.mime.split("/")[0];
  if (kind === "audio" || kind === "video") {
    mountPlayer(raw, kind, paste.mime, `paste:${paste.id}`);
  } else if (kind === "image" && paste.mime !== "image/svg+xml") {
    const image = document.createElement("img");
    image.src = raw;
    image.alt = paste.title;
    mediaContent.append(image);
  }
  const note = document.createElement("p");
  note.className = "media-note";
  const open = document.createElement("a");
  open.href = raw;
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = "Open";
  const save = document.createElement("a");
  save.href = `${raw}?download=1`;
  save.textContent = "Download";
  note.append(`${paste.title} · ${formatBytes(paste.bytes)}. `, open, " or ", save, ".");
  mediaContent.append(note);
}

/**
 * A stored file (site/blobs.ts), read from this device or fetched from the account. A
 * small one spilled from the synced copy turns back into an ordinary file; a large one
 * is a PDF or image the browser shows, or text shown as a read-only first megabyte.
 */
/** Stored files already looked for on disk this session, so one that cannot be read is not looked for in a loop. */
const lookedFor = new Set<string>();
function renderStored() {
  const doc = current();
  const ref = doc.blob!;
  const key = JSON.stringify(["stored", doc.path, ref.id]);
  if (key === previousRender) return;
  previousRender = key;
  const active = kind();
  content.hidden = true;
  mediaContent.hidden = true;
  codeContent.hidden = false;
  codeView = null;
  const status = document.createElement("p");
  status.className = "media-note";
  status.textContent = `Opening ${formatStorage(ref.size)}…`;
  codeContent.replaceChildren(status);
  const still = () => workspace.active === doc.path && current().blob?.id === ref.id;
  stored.bytes(ref, active.kind === "binary" ? active.binary.mime : "", (done) => { status.textContent = `Downloading from your account… ${Math.floor(done / Math.max(1, ref.size) * 100)}%`; })
    .then(async (blob) => {
      if (!still()) return;
      if (ref.digest) {
        doc.source = await blob.text();
        delete doc.blob;
        previousRender = "";
        applyKind();
        documentInfo();
        renderDocument();
        void save();
        return;
      }
      if (active.kind === "binary") { showMedia(blob, active.binary.kind, active.binary.label); return; }
      const pre = document.createElement("pre");
      pre.className = "large-preview";
      pre.textContent = await blob.slice(0, PREVIEW_BYTES).text();
      if (!still()) return;
      status.textContent = `This file is ${formatStorage(ref.size)}, too large to edit here. Showing the first 1 MB, read-only; Download gives the whole file.`;
      codeContent.replaceChildren(status, pre);
    })
    .catch((error) => {
      if (!still()) return;
      previousRender = "";
      if (!cameFromDisk(doc.path)) {
        status.textContent = `${error instanceof Error ? error.message : "This file could not be opened."}${signedIn ? "" : " Sign in to fetch it from your account."}`;
        return;
      }
      // Read from disk, with no copy on the account yet. Nobody is asked to open a folder:
      // the file is looked for where it was and through the home folder, and read again if
      // it is there; if the disk no longer has it, it leaves the list.
      const gone = `${doc.path.split("/").at(-1)} was read from disk and is not there any more (moved, renamed or deleted).${disk.desktop && !disk.desktop.checkFiles ? " Install the latest readm3 desktop app and files like this leave the list by themselves." : ""}`;
      if (lookedFor.has(ref.id)) { status.textContent = gone; return; }
      lookedFor.add(ref.id);
      status.textContent = "Looking for this file on disk…";
      void reconcileDisk().then(() => {
        if (!still()) return;
        if (diskEntries.has(doc.path)) renderDocument();
        else status.textContent = gone;
      });
    });
}

function renderDocument() {
  if (!workspace || editing) return;
  // A file paste's bytes are on the server, never in the workspace copy: always its own view.
  if (pasteDocument?.file) { showFilePaste(pasteDocument); return; }
  // Switching to another file ends the player; re-rendering the same one keeps it playing.
  if (playerFor !== null && playerFor !== workspace.active) stopPlayer();
  if (current().blob) { renderStored(); progress(); return; }
  const active = kind();
  if (active.kind === "code") {
    const key = JSON.stringify(["code", workspace.active, current().source, active.language.id]);
    if (key !== previousRender && isTable()) {
      content.hidden = true;
      mediaContent.hidden = true;
      codeContent.hidden = false;
      codeView = null;
      showCsv();
      previousRender = key;
    } else if (key !== previousRender) {
      content.hidden = true;
      mediaContent.hidden = true;
      codeContent.hidden = false;
      codeContent.classList.remove("table-view");
      codeView = renderCode(codeContent, current().source, active.language.id);
      element("pretty").setAttribute("aria-pressed", "false");
      previousRender = key;
      if (codeView.formatted) notice("Minified JSON shown formatted. Download gives the file exactly as it is.");
    }
    progress();
    return;
  }
  if (active.kind === "binary") {
    renderMedia(active.binary.mime, active.binary.kind, active.binary.label);
    progress();
    return;
  }
  content.hidden = false;
  codeContent.hidden = true;
  mediaContent.hidden = true;
  codeView = null;
  const styles = getComputedStyle(reader);
  const probe = document.createElement("span");
  probe.textContent = "0000000000";
  content.append(probe);
  const charWidth = probe.getBoundingClientRect().width / 10 || 8.4;
  probe.remove();
  const width = Math.max(20, Math.min(110, Math.floor((reader.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight)) / charWidth)));
  const key = JSON.stringify([workspace.active, current().source, width, flavor.value, spoilers]);
  if (key !== previousRender) {
    content.innerHTML = toHtml(renderMarkdown(current().source, width, { flavor: flavor.value as Flavor, spoilers }));
    previousRender = key;
  }
  progress();
}

function loadEditor(): Promise<SourceEditor> {
  return editorLoading ??= import("./code-editor.ts").then(({ createEditor }) => {
    sourceEditor = createEditor(editor, (text) => { current().source = text; if (diskEntries.has(workspace.active)) { typed(workspace.active); writeThrough(workspace.active); } documentInfo(); changed(); });
    sourceEditor.view.scrollDOM.addEventListener("scroll", progress);
    return sourceEditor;
  });
}

/** Puts the active file in the editor, keeping its undo history when it is already there. */
async function showEditor(focus: boolean, atEnd: boolean) {
  const path = workspace.active;
  let ready: SourceEditor;
  try { ready = await loadEditor(); }
  catch { editorLoading = undefined; notice("The editor could not load. Check your connection and try again."); setMode(false); return; }
  if (!editing || workspace.active !== path) return;
  if (editorPath !== path || ready.text() !== current().source) {
    ready.load(current().source, path, current().language);
    editorPath = path;
  }
  ready.setWrap(kind().kind === "markdown" || element("wrap").getAttribute("aria-pressed") === "true");
  if (atEnd) ready.view.dispatch({ selection: { anchor: ready.view.state.doc.length }, scrollIntoView: true });
  if (focus) ready.focus();
  progress();
}

function applyMode() {
  const edit = editing || sheetEditing;
  element("read-mode").setAttribute("aria-pressed", String(!edit));
  element("edit-mode").setAttribute("aria-pressed", String(edit));
}

/** `asText` opens a CSV in the text editor instead of as cells. */
function setMode(edit: boolean, focus = true, atEnd = false, asText = false) {
  if (edit && cloudDocument && !cloudDocument.canEdit) { notice("You have view-only access to this document."); return; }
  if (edit && pasteDocument) { notice("A private link is read-only. Copy or download the file to edit it."); return; }
  if (isWorkbook() || (isTable() && !asText && !isLarge())) {
    if (edit && isWorkbook() && workbookSize() > MAX_EDITED_WORKBOOK) { notice("A workbook over 3 MB opens read-only. Download it to change it elsewhere."); return; }
    if (editing) { editing = false; editor.hidden = true; reader.hidden = false; }
    sheetEditing = edit;
    applyMode();
    previousRender = "";
    sheetFocus = focus;
    renderDocument();
    if (focus && !edit) reader.focus();
    progress();
    return;
  }
  sheetEditing = false;
  if (edit && isBinary()) { notice("Only text is edited here. Download this file to change it elsewhere."); return; }
  if (edit && isLarge()) { notice("A file over 4 MB opens read-only. Download it to change it elsewhere."); return; }
  editing = edit;
  editor.hidden = !edit;
  reader.hidden = edit;
  applyMode();
  if (edit) void showEditor(focus, atEnd);
  else {
    renderDocument();
    if (focus) reader.focus();
  }
  progress();
}

function documentInfo() {
  const active = kind();
  // A file paste's bytes are on the server; the workspace copy is empty, so say its real size.
  if (pasteDocument?.file) {
    const label = active.kind === "binary" ? active.binary.label : pasteDocument.mime;
    element("document-info").textContent = `${label} · ${formatStorage(pasteDocument.bytes)}`;
    return;
  }
  const ref = current().blob;
  if (ref) {
    const label = active.kind === "binary" ? active.binary.label : active.kind === "code" ? active.language.label : "Markdown";
    element("document-info").textContent = `${label} · ${formatStorage(ref.size)}${ref.digest ? "" : " · read-only"}`;
    return;
  }
  if (active.kind === "binary") {
    element("document-info").textContent = `${active.binary.label} · ${formatBytes(bytesOf(current()).length)}`;
    return;
  }
  if (active.kind === "code") {
    const source = current().source;
    const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
    element("document-info").textContent = `${active.language.label} · ${lines.toLocaleString()} lines · ${formatBytes(encoder.encode(source).length)}`;
    return;
  }
  const words = current().source.trim().split(/\s+/).filter(Boolean).length;
  element("document-info").textContent = `${words.toLocaleString()} words · ${Math.max(1, Math.ceil(words / 220))} min read`;
}

function openDocument(path: string, focus = true) {
  dropBlank(path);
  workspace.active = path;
  element("document-name").textContent = path;
  document.title = `${path.split("/").at(-1)} — readm3`;
  renderFiles();
  renderTabs();
  applyKind();
  documentInfo();
  // Code opens ready to type, as in any text editor, and a spreadsheet as cells to type in; Markdown opens rendered, as in a reader.
  setMode(isWorkbook() || isTable() ? canEditCells() : isCode() && canEdit(), focus);
  reader.scrollTop = 0;
  progress();
  setFilesOpen(false);
  if (!cloudDocument) changed();
  // Straight to disk: what is on screen is what is on disk, read again on every open.
  if (diskDirect() && !cloudDocument && !pasteDocument && diskEntries.has(path)) void queueDisk(() => checkDiskFile(path, true));
}

/** Adds files, renaming any that would replace an open draft; returns them in the order given. */
function addDocuments(incoming: Document[], name?: string, open = true): Document[] {
  const map = new Map(workspace.documents.map((doc) => [doc.path, doc]));
  let total = workspace.documents.reduce((sum, doc) => sum + encoder.encode(doc.source).length, 0);
  const added: Document[] = [];
  for (const doc of incoming) {
    const size = encoder.encode(doc.source).length;
    if (size > MAX_FILE_BYTES || (!signedIn && (total + size > MAX_WORKSPACE_BYTES || map.size >= MAX_FILES))) {
      notice(signedIn ? "A file over 4 MB could not be stored apart. Try opening it again." : `Workspace limit reached: 4 MB per file, 20 MB total, and 1,000 files without an account. ${ACCOUNT_LIMITS}`);
      break;
    }
    if (signedIn && map.size >= MAX_ACCOUNT_FILES && !map.has(doc.path)) {
      notice(`Workspace limit reached: ${MAX_ACCOUNT_FILES.toLocaleString()} files. ${incoming.length - added.length} file(s) were not added.`);
      break;
    }
    // Reopening a file refreshes the copy that matches disk (`readm3 edit .` every morning),
    // but must never silently replace an edited draft: that one keeps its place.
    let path = doc.path;
    let copy = 2;
    const existing = map.get(path);
    if (existing && (existing.source === doc.source || matchesDisk(existing))) {
      total -= encoder.encode(existing.source).length;
      if (existing.blob && existing.blob.id !== doc.blob?.id) void stored.forget(existing.blob);
    }
    else while (map.has(path)) {
      const dot = doc.path.lastIndexOf(".");
      path = dot >= 0 ? `${doc.path.slice(0, dot)} (${copy++})${doc.path.slice(dot)}` : `${doc.path} (${copy++})`;
    }
    const next = { ...doc, path };
    map.set(path, next);
    added.push(next);
    total += size;
  }
  if (!added.length) return added;
  workspace.documents = [...map.values()].sort((a, b) => comparePaths(a.path, b.path));
  if (name) workspace.name = name;
  // Files a folder gained on disk join the list where they belong; what is being read stays open.
  if (!open) { renderFiles(); changed(); return added; }
  filter.value = "";
  const first = added.find((doc) => /^readme\b/i.test(doc.path.split("/").at(-1)!)) ?? added[0];
  foldLarge(first.path);
  openDocument(first.path);
  return added;
}

/**
 * `folder` is a whole folder walked at once: there a large audio or video file is left
 * out unless it stays on disk, so opening a project never copies a media library into
 * the account. One picked or dropped by itself always opens.
 */
async function importFiles(files: disk.Picked[], name: string | undefined = "Your workspace", folder = false, quiet = false, stay = false): Promise<number> {
  if (importBusy) return 0;
  importBusy = true;
  let count = 0;
  try {
    const incoming: Document[] = [];
    const handles: (FileSystemFileHandle | undefined)[] = [];
    let bytes = 0;
    let skipped = 0;
    let needAccount = 0;
    let overCount = 0;
    let unreadable = 0;
    let media = 0;
    const existing = new Map(workspace.documents.map((doc) => [doc.path, doc]));
    for (const { file, path, handle, size = file.size, onDisk } of files) {
      if (!accepts(path)) continue;
      // Past the account's file count nothing more is read.
      if (signedIn && incoming.length >= MAX_ACCOUNT_FILES) { overCount++; continue; }
      // A PDF or image is kept as base64, a third larger than the file; the limits apply to what is stored.
      const cost = binaryType(path) ? Math.ceil(size * 4 / 3) : size;
      // A large file, PDF or image the desktop app opened stays on disk and is read from there: no copy.
      const readFromDisk = !!onDisk && !!handle && (cost > MAX_FILE_BYTES || !!binaryType(path));
      if (folder && !readFromDisk && cost > MAX_FILE_BYTES && isPlayable(binaryType(path))) { media++; continue; }
      if (cost > MAX_FILE_BYTES || readFromDisk) {
        // Larger files are stored apart as they are (site/blobs.ts), which needs an account.
        if (!signedIn && (!readFromDisk || incoming.length >= MAX_FILES)) { needAccount++; continue; }
        if (size > MAX_BLOB_BYTES) { skipped++; continue; }
        if (!binaryType(path) && looksBinary(await file.slice(0, 8192).text())) { unreadable++; continue; }
        // Opening the folder again keeps a file's stored reference, so sync does not upload it again.
        const before = readFromDisk ? existing.get(path)?.blob : undefined;
        const known = before && before.size === size && !before.digest ? before : undefined;
        const doc: Document = { path, source: "", blob: known ?? newBlobRef(size) };
        if (!binaryType(path) && !languageForName(path)) {
          const language = detectLanguage(path, await file.slice(0, 65536).text());
          if (language !== MARKDOWN) doc.language = language;
        }
        if (readFromDisk) stored.fromDisk(doc.blob!, () => handle!.getFile());
        else await stored.keep(doc.blob!, file);
        incoming.push(doc);
        handles.push(handle);
        continue;
      }
      if (!signedIn && (bytes + cost > MAX_WORKSPACE_BYTES || incoming.length >= MAX_FILES)) { needAccount++; continue; }
      if (binaryType(path)) {
        incoming.push({ path, source: toBase64(new Uint8Array(await file.arrayBuffer())) });
        handles.push(handle);
        bytes += cost;
        continue;
      }
      const text = await file.text();
      if (looksBinary(text)) { unreadable++; continue; }
      const doc: Document = { path, source: text };
      // A name without a known extension is sniffed once here, and the answer travels with the file.
      if (!languageForName(path)) {
        const language = detectLanguage(path, text);
        if (language !== MARKDOWN) doc.language = language;
      }
      incoming.push(doc);
      handles.push(handle);
      bytes += cost;
    }
    if (incoming.length) {
      const added = addDocuments(incoming, name, !quiet && !stay);
      count = added.length;
      added.forEach((doc, i) => { const handle = handles[i]; if (handle) diskEntries.set(doc.path, { handle, saved: disk.fingerprint(doc.source) }); });
      for (const doc of added) if (!binaryType(doc.path) && !doc.blob) void fileHistory.record(doc.path, doc.source, "opened");
      if (handles.some(Boolean)) { void disk.storeEntries(diskEntries); renderFiles(); void save(); }
    }
    if (quiet) return count;
    if (!incoming.length && !needAccount && !media) notice(`No readable files found. Open text files (Markdown, JSON, code, config), PDFs or images up to ${signedIn ? "5 GB" : "4 MB"}.`);
    if (needAccount) notice(`${needAccount} file(s) skipped: over 4 MB, or past 20 MB and 1,000 files, without an account. ${ACCOUNT_LIMITS}`);
    if (skipped) notice(`${skipped} file(s) skipped: larger than 5 GB.`);
    if (overCount) notice(`${overCount} file(s) skipped: a workspace holds up to ${MAX_ACCOUNT_FILES.toLocaleString()} files.`);
    if (unreadable) notice(`${unreadable} file(s) skipped: not text, a PDF, an image, audio, video or an office document.`);
    if (media) notice(`${media} audio or video file(s) over 4 MB left out of the folder. Open one by itself to play it.`);
  } catch (error) {
    notice(error instanceof DOMException && error.name === "QuotaExceededError"
      ? "This device's browser storage is full. Free some space, or open fewer large files."
      : "A file could not be read. Try selecting it again.");
  }
  finally { importBusy = false; filesInput.value = ""; folderInput.value = ""; }
  return count;
}

/** Ask AI about the open file, a folder it is in, or the workspace: text as it reads now. */
function askAi() { void showAsk(() => workspace.documents, workspace.active, () => openCheckout("ask")); }

/** An AI summary of the open document: text as it reads now (unsaved edits included), or the file itself. */
function summarize() {
  const doc = current();
  const active = kind();
  const topUp = () => openCheckout("summary");
  if (active.kind !== "binary") {
    if (!isLarge()) void showSummary(doc.path, { text: doc.source }, topUp);
    return;
  }
  const { mime } = active.binary;
  const ref = doc.blob;
  const file = ref ? () => stored.bytes(ref, mime) : async () => new Blob([bytesOf(doc).buffer as ArrayBuffer], { type: mime });
  void showSummary(doc.path, { mime, size: ref ? ref.size : bytesOf(doc).length, file }, topUp);
}

function openHistory() {
  if (cloudDocument || pasteDocument || isBinary()) return;
  const path = workspace.active;
  void showHistory(path, (source) => {
    if (workspace.active !== path) return;
    current().source = source;
    if (diskEntries.has(path)) typed(path);
    previousRender = "";
    documentInfo();
    setMode(editing || sheetEditing, false, false, editing);
    changed();
    void fileHistory.record(path, source, "restored");
    notice("Restored. Save to write it back to disk; the version you left is in History too.");
  }, () => openCheckout("history"));
}

/** When each disk file was last seen to change, so the watcher reads it only when it moves. */
const diskSeen = new Map<string, number>();
/** Where the round of the other disk files stopped; the open file is checked every time. */
let sweepFrom = 0;
let checking = false;
const SWEEP_BATCH = 100;
/** One disk check at a time, in order: a poll round and a change the desktop reported never overlap. */
let diskWork: Promise<void> = Promise.resolve();
const queueDisk = (work: () => Promise<void>) => (diskWork = diskWork.then(work).catch(() => { /* The next change or poll tries again. */ }));

/**
 * The desktop app (0.20.0 on) watches the files it opened and names the ones that change,
 * so a save in Sublime or vim shows here at once, even with this window in the background.
 */
function watchDesktopFiles() {
  if (!disk.desktop?.onFilesChanged) return;
  disk.desktop.onFilesChanged((paths) => {
    const wanted = new Set(paths);
    const changedHere: string[] = [];
    for (const [path, entry] of diskEntries) {
      const onDisk = disk.desktopPath(entry.handle);
      if (onDisk && wanted.has(onDisk)) changedHere.push(path);
    }
    if (!changedHere.length || !workspace || cloudDocument || pasteDocument) return;
    // The active file first, so what is on screen updates before the rest.
    changedHere.sort((a, b) => Number(b === workspace.active) - Number(a === workspace.active));
    void queueDisk(async () => { for (const path of changedHere) await checkDiskFile(path, true); });
  });
}

/**
 * Every file from disk is watched, not only the open one: a file saved in another editor
 * (or regenerated, or checked out) is reloaded here so sync carries it to the account.
 * The open file is checked on each tick; the rest in rounds of SWEEP_BATCH, all of them
 * when the window comes back into focus.
 */
async function checkDisk(all = false) {
  if (!workspace || cloudDocument || pasteDocument || document.hidden || checking) return;
  checking = true;
  await queueDisk(async () => {
    try {
      const others = [...diskEntries.keys()].filter((path) => path !== workspace.active);
      const batch = all ? others : others.slice(sweepFrom, sweepFrom + SWEEP_BATCH);
      sweepFrom = all || sweepFrom + SWEEP_BATCH >= others.length ? 0 : sweepFrom + SWEEP_BATCH;
      for (const path of [workspace.active, ...batch]) await checkDiskFile(path);
    } finally { checking = false; }
  });
}

/**
 * A workspace file with no link to disk (opened before desktop 0.19.0, or brought by sync)
 * is linked again to the file the desktop app opened at that path, so it is read from disk.
 * With `ask`, and nothing or more than one found, the person points at it in a dialog.
 */
async function relink(paths: string[], ask = false, search = ask): Promise<string[]> {
  const bridge = disk.desktop;
  if (!bridge?.findOpened || !paths.length) return [];
  const linked: string[] = [];
  let found: Record<string, disk.DesktopFile[]> = {};
  // Searching (Reload, or a file known to have come from disk), the desktop app also looks through the home folder.
  try { found = await bridge.findOpened(paths, search); } catch { /* An older desktop build. */ }
  for (const path of paths) {
    let file = found[path]?.length === 1 ? found[path]![0] : undefined;
    if (!file && ask && bridge.locate) file = await bridge.locate(path.split("/").at(-1)!) ?? undefined;
    if (!file) continue;
    // No fingerprint is -1, so the next check reads the file.
    const entry = { handle: disk.linkDesktop(file), saved: -1 };
    diskEntries.set(path, entry);
    // A large file, PDF or image is read from disk: it has its reader back, so it opens and syncs.
    const doc = workspace.documents.find((candidate) => candidate.path === path);
    if (doc?.blob) stored.fromDisk(doc.blob, () => entry.handle.getFile());
    linked.push(path);
  }
  if (linked.length) { void disk.storeEntries(diskEntries); renderFiles(); }
  return linked;
}

/** A file this device read from disk at some point, whether or not it still has its link there. */
const cameFromDisk = (path: string) => diskEntries.has(path) || diskSynced.has(path) || disk.lostDesktop().has(path);

/**
 * Files that are gone from disk leave the list: the disk is the folder, and a row that
 * opens nothing is only in the way. A file typed in here and not yet on disk is the one
 * exception, since this copy is the only one: it stays, as a note kept on this device.
 */
function dropGone(paths: Iterable<string>) {
  const drop = new Set<string>();
  let held = 0;
  for (const path of new Set(paths)) {
    const doc = workspace.documents.find((candidate) => candidate.path === path);
    if (!doc) continue;
    diskEntries.delete(path);
    diskSeen.delete(path);
    if (!doc.blob && !binaryType(path) && typedHere.has(path)) { held++; continue; }
    drop.add(path);
    // The text is not lost with the row: History on this device keeps the last version.
    if (doc.blob) void stored.forget(doc.blob);
    else if (!binaryType(path)) void fileHistory.record(path, doc.source, "gone from disk");
    typed(path, false);
  }
  if (!drop.size && !held) return;
  void disk.forget([...drop, ...paths]);
  void disk.storeEntries(diskEntries);
  if (drop.size) {
    const wasActive = drop.has(workspace.active);
    workspace.documents = workspace.documents.filter((doc) => !drop.has(doc.path));
    tabs = tabs.filter((path) => !drop.has(path));
    previousRender = "";
    if (!workspace.documents.length) openBlank();
    else if (wasActive) openDocument(tabs.at(-1) ?? workspace.documents[0]!.path, false);
    else { renderFiles(); renderTabs(); }
    changed();
  }
  const removed = drop.size === 1 ? `${[...drop][0]!.split("/").at(-1)} is no longer on disk and left the list.` : drop.size ? `${drop.size.toLocaleString()} files no longer on disk left the list.` : "";
  notice(`${removed}${held ? ` ${held} file(s) gone from disk hold edits typed here, so they stay as notes on this device.` : ""}`.trim());
}

/** Deleted in the Files browser: gone from the workspace (and so from the account), never from disk. */
function removeDocuments(paths: string[]) {
  const drop = new Set(paths.filter((path) => workspace.documents.some((doc) => doc.path === path)));
  if (!drop.size) return;
  // Files in the readm3 folder go to the system trash with it; files opened from elsewhere stay on disk.
  for (const path of drop) { const file = mirrorFile(path); if (file) void disk.desktop?.mirrorTrash?.(file).catch(() => notice(`${path.split("/").at(-1)} could not be moved to the trash.`)); }
  for (const path of drop) {
    const doc = workspace.documents.find((candidate) => candidate.path === path)!;
    diskEntries.delete(path);
    diskSeen.delete(path);
    // The text is not lost at once: History on this device keeps the last version.
    if (doc.blob) void stored.forget(doc.blob);
    else if (!binaryType(path)) void fileHistory.record(path, doc.source, "deleted");
    typed(path, false);
  }
  void disk.forget(drop);
  void disk.storeEntries(diskEntries);
  const wasActive = drop.has(workspace.active);
  workspace.documents = workspace.documents.filter((doc) => !drop.has(doc.path));
  tabs = tabs.filter((path) => !drop.has(path));
  previousRender = "";
  if (!workspace.documents.length) openBlank();
  else if (wasActive) openDocument(tabs.at(-1) ?? workspace.documents[0]!.path, false);
  else { renderFiles(); renderTabs(); }
  changed();
}

/** Renamed or moved in the Files browser. Files read from disk keep the disk's name. */
async function moveDocuments(from: string, to: string): Promise<string | null> {
  const moving = workspace.documents.filter((doc) => doc.path === from || doc.path.startsWith(`${from}/`));
  if (!moving.length) return `${from.split("/").at(-1)} is not in this workspace.`;
  if (moving.some((doc) => diskEntries.has(doc.path) && !mirrorFile(doc.path))) return "Files read from elsewhere on this computer keep their own names and folders; rename or move them on disk.";
  const target = (path: string) => to + path.slice(from.length);
  const others = workspace.documents.filter((doc) => !moving.includes(doc)).map((doc) => doc.path);
  const taken = new Set(others);
  const clash = moving.find((doc) => taken.has(target(doc.path)) || others.some((path) => path.startsWith(`${target(doc.path)}/`) || target(doc.path).startsWith(`${path}/`)));
  if (clash) return `${target(clash.path).split("/").at(-1)} already exists there.`;
  const renamed = new Map(moving.map((doc) => [doc.path, target(doc.path)]));
  // In the readm3 folder the files move on disk too, before the workspace changes.
  for (const doc of moving) {
    const file = mirrorFile(doc.path);
    if (!file) continue;
    try {
      const moved = await disk.desktop!.mirrorMove!(file, renamed.get(doc.path)!);
      const entry = diskEntries.get(doc.path)!;
      diskEntries.delete(doc.path);
      diskEntries.set(renamed.get(doc.path)!, { handle: disk.linkDesktop(moved), saved: entry.saved });
    } catch (error) { return error instanceof Error ? error.message : "The file could not be moved in the readm3 folder."; }
  }
  void disk.storeEntries(diskEntries);
  for (const doc of moving) doc.path = renamed.get(doc.path)!;
  for (const [before, after] of renamed) if (typedHere.has(before)) { typed(before, false); typed(after, true); }
  const activeMoved = renamed.has(workspace.active);
  if (activeMoved) workspace.active = renamed.get(workspace.active)!;
  tabs = tabs.map((path) => renamed.get(path) ?? path);
  workspace.documents.sort((a, b) => comparePaths(a.path, b.path));
  previousRender = "";
  if (activeMoved) openDocument(workspace.active, false);
  else { renderFiles(); renderTabs(); }
  changed();
  return null;
}

const filesPane = element("files-browser");
let filesBrowser: ReturnType<typeof createFilesBrowser> | undefined;
/** The Files browser over the document pane; the editor comes back with Done, Esc or opening a file. */
function showFiles(open: boolean, folder?: string) {
  if (cloudDocument || pasteDocument) return;
  filesBrowser ??= createFilesBrowser(filesPane, {
    documents: () => workspace.documents,
    open: (path) => { showFiles(false); openDocument(path); },
    add: (files, folder) => importFiles(files.map((picked) => ({ ...picked, path: folder ? `${folder}/${picked.path}` : picked.path })), workspace.name, false, false, true),
    move: moveDocuments,
    remove: removeDocuments,
    onDisk: (path) => workspace.documents.some((doc) => (doc.path === path || doc.path.startsWith(`${path}/`)) && diskEntries.has(doc.path) && !mirrorFile(doc.path)),
    signedIn: () => signedIn,
    elsewhere: elsewhereItems,
    folder: () => mirrorAvailable() && signedIn ? { on: mirrorOn(), root: mirrorRoot, set: setMirror, show: () => void disk.desktop?.mirrorShow?.() } : null,
    notice,
    close: () => showFiles(false),
  });
  document.body.classList.toggle("browsing-files", open);
  element("files-browser-toggle").setAttribute("aria-pressed", String(open));
  if (open) filesBrowser.show(folder); else { filesBrowser.hide(); reader.focus(); }
}

/*
 * The readm3 folder (desktop app, signed in, turned on): ~/readm3 holds the account's files as
 * a real folder, both ways. Its files are ordinary disk-linked documents, so everything the
 * editor already does for files from disk applies: saves elsewhere are read in, edits here are
 * written through, files added to the folder join (rescan), files deleted from it leave.
 * What this adds:
 *  - a file the account has and this computer does not is written into the folder;
 *  - a file deleted on another device goes to the trash here, only if it is unchanged on disk
 *    (changed, it stays and is sent back up as a file of its own: nothing is lost);
 *  - rename, move and delete in Files do the same in the folder (delete = trash).
 */
const MIRROR_KEY = "readm3:mirror";
const MIRROR_BATCH_FILES = 200;
const MIRROR_BATCH_BYTES = 256 * 1024 * 1024;
const MIRROR_PIECE = 8 * 1024 * 1024;
let mirrorRoot: string | undefined;
let mirrorSep = "/";
let mirrorTimer: ReturnType<typeof setTimeout> | undefined;
let mirrorRunning = false;
let mirrorAgain = false;
/** Files whose newer version (from another device) replaces the one in the folder on the next pass. */
const mirrorReplace = new Set<string>();
const mirrorAvailable = () => !!disk.desktop?.mirrorStart;
const mirrorSetting = (): boolean => { try { return localStorage.getItem(MIRROR_KEY) === "on"; } catch { return false; } };
const mirrorOn = () => !!mirrorRoot;
function mirrorFile(path: string): string | undefined {
  const entry = diskEntries.get(path);
  const file = entry && disk.desktopPath(entry.handle);
  return mirrorRoot && file && file.startsWith(`${mirrorRoot}${mirrorSep}`) ? file : undefined;
}

async function setMirror(on: boolean) {
  try { localStorage.setItem(MIRROR_KEY, on ? "on" : "off"); } catch { /* Session only. */ }
  if (on) await startMirror();
  else {
    clearTimeout(mirrorTimer);
    try { await disk.desktop?.mirrorStop?.(); } catch { /* Already off. */ }
    mirrorRoot = undefined;
    notice("The readm3 folder is off. Its files stay where they are on this computer.");
  }
  filesBrowser?.render();
}

async function startMirror() {
  if (!mirrorAvailable() || !signedIn || !mirrorSetting() || cloudDocument || pasteDocument) return;
  try {
    const started = await disk.desktop!.mirrorStart!();
    mirrorRoot = started.root;
    mirrorSep = started.sep;
    // What the folder already holds: a file the workspace has at that path is linked (the disk
    // copy wins, the editor's is kept in History); anything else joins the workspace.
    const have = new Map(workspace.documents.map((doc) => [doc.path, doc]));
    const join: disk.DesktopFile[] = [];
    for (const file of started.files) {
      if (!file.relative) continue;
      const doc = have.get(file.relative);
      if (!doc) { join.push(file); continue; }
      const entry = diskEntries.get(file.relative);
      if (entry && disk.desktopPath(entry.handle) !== file.path) continue; // Linked to a file elsewhere: that one stays its source.
      if (!entry) {
        const linked = { handle: disk.linkDesktop(file), saved: -1 };
        diskEntries.set(file.relative, linked);
        if (doc.blob) stored.fromDisk(doc.blob, () => linked.handle.getFile());
      }
    }
    void disk.storeEntries(diskEntries);
    if (join.length) await importFiles(await disk.fromDesktop(join), workspace.name, true, true);
    void checkDisk(true);
    scheduleMirror(300);
  } catch (error) {
    mirrorRoot = undefined;
    notice(`The readm3 folder could not start: ${error instanceof Error ? error.message : "unknown error"}.`);
  }
}

function scheduleMirror(delay = 2000) {
  if (!mirrorRoot) return;
  clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => void mirrorPass(), delay);
}

/** One file of the account into the folder; returns false when it has to wait (not uploaded yet, offline). */
async function writeMirror(doc: Document): Promise<boolean> {
  const bridge = disk.desktop!;
  const replace = mirrorReplace.has(doc.path);
  let data: Blob | string;
  if (doc.blob && !doc.source) {
    try { data = await stored.bytes(doc.blob); } catch { return false; }
  } else data = binaryType(doc.path) ? new Blob([bytesOf(doc).buffer as ArrayBuffer]) : doc.source;
  let result: Awaited<ReturnType<NonNullable<typeof bridge.mirrorWrite>>>;
  if (typeof data === "string") result = await bridge.mirrorWrite!(doc.path, data, 0, true, replace);
  else {
    result = {};
    if (data.size === 0) result = await bridge.mirrorWrite!(doc.path, new Uint8Array(), 0, true, replace);
    for (let start = 0; start < data.size; start += MIRROR_PIECE) {
      const end = Math.min(data.size, start + MIRROR_PIECE);
      result = await bridge.mirrorWrite!(doc.path, new Uint8Array(await data.slice(start, end).arrayBuffer()), start, end >= data.size, replace);
      if (result.exists) break;
    }
  }
  if (!result.file) return false;
  mirrorReplace.delete(doc.path);
  // Already there (the person's own file): linked, read on the next check, and the disk copy wins.
  const saved = result.exists || doc.blob || binaryType(doc.path) ? -1 : disk.fingerprint(doc.source);
  const entry = { handle: disk.linkDesktop(result.file), saved };
  diskEntries.set(doc.path, entry);
  if (doc.blob) stored.fromDisk(doc.blob, () => entry.handle.getFile());
  return true;
}

/** Writes what the account has and the folder does not, a batch at a time. */
async function mirrorPass() {
  if (!mirrorRoot || !disk.desktop?.mirrorWrite) return;
  if (mirrorRunning) { mirrorAgain = true; return; }
  mirrorRunning = true;
  let written = 0;
  let waiting = false;
  try {
    let bytes = 0;
    const todo = workspace.documents.filter((doc) => (!diskEntries.has(doc.path) || mirrorReplace.has(doc.path)) && !disk.lostDesktop().has(doc.path) && syncablePath(doc.path));
    for (const doc of todo) {
      if (written >= MIRROR_BATCH_FILES || bytes >= MIRROR_BATCH_BYTES) { waiting = true; break; }
      try {
        if (await writeMirror(doc)) { written++; bytes += doc.blob?.size ?? doc.source.length; }
        else waiting = true;
      } catch (error) { console.warn("readm3 folder:", doc.path, error instanceof Error ? error.message : error); waiting = true; }
    }
    if (written) { void disk.storeEntries(diskEntries); renderFiles(); void checkDisk(true); }
  } finally {
    mirrorRunning = false;
    if (mirrorAgain) { mirrorAgain = false; scheduleMirror(500); }
    else if (waiting) scheduleMirror(written ? 500 : 60_000);
  }
}

/**
 * Before another device's workspace replaces this one: files it no longer has go to the trash
 * if the folder's copy is the one last synced. A copy changed on disk is kept and comes back as
 * a file of its own once the new workspace is in. Files whose newer version came from another
 * device are rewritten. Returns what to bring back.
 */
async function mirrorBeforeSync(before: Map<string, Document>, incoming: Workspace): Promise<disk.DesktopFile[]> {
  if (!mirrorRoot || !disk.desktop?.mirrorTrash) return [];
  const next = new Map(incoming.documents.map((doc) => [doc.path, doc]));
  const keep: disk.DesktopFile[] = [];
  for (const [path, old] of before) {
    const file = mirrorFile(path);
    if (!file) continue;
    const entry = diskEntries.get(path)!;
    const now = next.get(path);
    if (now) {
      // A large file, PDF or image another device replaced: the folder gets the new one, unless it changed here too.
      if ((now.blob?.id ?? now.source) !== (old.blob?.id ?? old.source) && (now.blob || binaryType(path))) {
        const info = await disk.stat(entry.handle);
        if (info && info.size === (old.blob?.size ?? Math.floor(old.source.length * 3 / 4))) mirrorReplace.add(path);
      }
      continue;
    }
    let unchanged = false;
    try {
      if (old.blob || binaryType(path)) { const info = await disk.stat(entry.handle); unchanged = !!info && info.size === (old.blob?.size ?? Math.floor(old.source.length * 3 / 4)); }
      else unchanged = (await (await entry.handle.getFile()).text()) === old.source;
    } catch { unchanged = false; }
    if (unchanged && !typedHere.has(path)) {
      try { await disk.desktop.mirrorTrash(file); } catch { continue; }
      diskEntries.delete(path);
      diskSeen.delete(path);
      void disk.forget([path]);
    } else {
      diskEntries.delete(path);
      keep.push({ path: file, name: file.split(mirrorSep).at(-1)!, relative: path });
    }
  }
  void disk.storeEntries(diskEntries);
  return keep;
}

/** Paths the folder rescan already offered this session, so a file the limits refuse is not read again every time. */
const rescanned = new Set<string>();
let reconciling = false;
let lastRescan = 0;
const RELINK_BATCH = 500;
/**
 * The list follows the disk, without anyone opening a folder again:
 *  - a file that came from disk and lost its link is found again and read from there;
 *  - a file the disk no longer has leaves the list;
 *  - a file added to a folder that was opened here joins it (desktop 0.35.0 on).
 * Runs when the editor starts, when its window gets focus, and when the desktop app sees
 * an opened folder change.
 */
/** A reconcile asked for while one runs: it runs once more when that one ends, never dropped. */
let reconcileAgain: boolean | undefined;
async function reconcileDisk(rescan = false) {
  if (reconciling || importBusy) { reconcileAgain = (reconcileAgain ?? false) || rescan; return; }
  if (!workspace || cloudDocument || pasteDocument) return;
  reconciling = true;
  try {
    const bridge = disk.desktop;
    /** Files that appeared on disk under the opened folders (and every new file in the readm3 folder) join. */
    const rescanNow = async () => {
      if (!bridge?.rescan) return;
      lastRescan = Date.now();
      const have = new Set(workspace.documents.map((doc) => doc.path));
      // Only files that appeared since the folder was last listed: never the ones an earlier open left out.
      const listed = await bridge.rescan();
      // The readm3 folder is the account: any file in it the workspace does not have is new.
      const inFolder = (file: disk.DesktopFile) => !!mirrorRoot && file.path.startsWith(`${mirrorRoot}${mirrorSep}`);
      const fresh = [...listed.filter((file) => inFolder(file) && file.relative && !have.has(file.relative)),
        ...(await disk.newSince(listed.filter((file) => !inFolder(file)))).filter((file) => file.relative && !have.has(file.relative) && !rescanned.has(file.relative))];
      for (const file of fresh) rescanned.add(file.relative!);
      if (fresh.length) {
        const added = await importFiles(await disk.fromDesktop(fresh), undefined, true, true);
        if (added) notice(added === 1 ? `${fresh.find((file) => workspace.documents.some((doc) => doc.path === file.relative))?.name ?? "A file"} was added on disk and joined the list.` : `${added.toLocaleString()} files added on disk joined the list.`);
      }
    };
    if (rescan || Date.now() - lastRescan > 60_000) await rescanNow();
    // Lost links first, so a file that is still there is never taken for one that is gone.
    const unlinked = workspace.documents.filter((doc) => !diskEntries.has(doc.path) && cameFromDisk(doc.path)).map((doc) => doc.path);
    let relinked = 0;
    for (let from = 0; from < unlinked.length; from += RELINK_BATCH) {
      const batch = unlinked.slice(from, from + RELINK_BATCH);
      const linked = new Set(await relink(batch));
      relinked += linked.size + (await relink(batch.filter((path) => !linked.has(path)), false, true)).length;
    }
    if (relinked) {
      if (current().blob && diskEntries.has(workspace.active)) { previousRender = ""; renderDocument(); }
      void checkDisk(true);
      // Finding lost files can tell the desktop app which folder they came from: what else is in it now joins in this same pass.
      await rescanNow();
    }
    const gone: string[] = [];
    if (bridge?.checkFiles) {
      // The desktop app says which paths are deleted, as against on a drive that is not plugged in.
      const onDisk = new Map<string, string>();
      for (const [path, entry] of diskEntries) { const file = disk.desktopPath(entry.handle); if (file) onDisk.set(file, path); }
      for (const [path, file] of disk.lostDesktop()) if (!diskEntries.has(path)) onDisk.set(file, path);
      const states = onDisk.size ? await bridge.checkFiles([...onDisk.keys()]) : {};
      for (const [file, state] of Object.entries(states)) if (state === "gone") gone.push(onDisk.get(file)!);
    }
    // A stored file read from disk whose bytes are nowhere now (not on disk, not kept here,
    // not on the account) cannot be opened by anything: it leaves too.
    const orphans = workspace.documents.filter((doc) => doc.blob && !doc.blob.digest && !diskEntries.has(doc.path) && cameFromDisk(doc.path) && !gone.includes(doc.path));
    if (orphans.length && signedIn) {
      let complete: Set<string> | undefined;
      try { complete = new Set((await stored.account()).blobs.filter((blob) => blob.complete).map((blob) => blob.id)); } catch { /* Offline: nothing is dropped on a guess. */ }
      if (complete) for (const doc of orphans) if (!complete.has(doc.blob!.id) && !await stored.local(doc.blob!)) gone.push(doc.path);
    }
    if (gone.length) dropGone(gone);
  } catch { /* The next focus tries again. */ }
  finally {
    reconciling = false;
    if (reconcileAgain !== undefined) { const again = reconcileAgain; reconcileAgain = undefined; void reconcileDisk(again); }
  }
}
/** A file from disk could not be read: a browser handle says so itself, the desktop app is asked. */
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
let lastUnreadable = 0;
function unreadable(path: string, error?: unknown) {
  const entry = diskEntries.get(path);
  if (!entry) return;
  if (!disk.desktopPath(entry.handle)) { if (disk.notFound(error)) dropGone([path]); return; }
  // The poll comes round every few seconds; a drive that is not plugged in is not asked about each time.
  if (Date.now() - lastUnreadable < 30_000) return;
  lastUnreadable = Date.now();
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => void reconcileDisk(), 500);
}

/** Reads a file again from disk now, whatever this copy holds; unsaved typing is asked about first. */
async function reloadFromDisk(path = workspace.active) {
  if (cloudDocument || pasteDocument) return;
  const doc = workspace.documents.find((candidate) => candidate.path === path);
  if (!doc) return;
  const name = path.split("/").at(-1)!;
  if (!diskEntries.has(path)) {
    if (!disk.desktop?.findOpened) {
      notice(disk.desktop
        ? `${name} is not linked to a file on disk, and this desktop build cannot find it. Install the latest readm3 desktop app.`
        : `${name} is kept in this browser, not linked to a file on disk. Open the file once with Open files and readm3 reads and saves it on disk from then on.`);
      return;
    }
    saveStatus.textContent = `Looking for ${name} on disk…`;
    if (!(await relink([path], true)).length) { notice(`${name} was not found on disk.`); markUnsaved(); return; }
  }
  if (typedHere.has(path) && unsavedOnDisk(doc)) {
    if (!confirm(`Replace your unsaved edits to ${name} with the version on disk? Your edits stay in History.`)) return;
    await fileHistory.record(path, doc.source, "replaced by disk");
    typed(path, false);
  }
  const before = doc.source;
  diskSeen.delete(path);
  await queueDisk(() => checkDiskFile(path, true, true));
  if (doc.source === before && workspace.active === path) notice(`${name} already matches the file on disk.`);
}

/**
 * A file from disk that changes underneath the editor (regenerated output, a git
 * checkout, another editor) gets a version in History. With no local edits it is
 * reloaded; with local edits it is left alone and the disk version waits in History.
 */
async function checkDiskFile(path: string, reported = false, force = false) {
  const doc = workspace.documents.find((candidate) => candidate.path === path);
  const entry = diskEntries.get(path);
  if (!doc || !entry) return;
  const name = path.split("/").at(-1);
  const active = () => workspace.active === path && !cloudDocument && !pasteDocument;
  if (doc.blob) {
    // A large file is never read to be checked: its size and time come from a stat.
    const seen = await disk.stat(entry.handle);
    if (!seen) { unreadable(path); return; }
    const before = diskSeen.get(path);
    diskSeen.set(path, seen.modified);
    if (before === undefined ? seen.size === doc.blob.size : before === seen.modified) return;
    const ref = newBlobRef(seen.size);
    stored.fromDisk(ref, () => entry.handle.getFile());
    doc.blob = ref;
    if (active()) { previousRender = ""; openDocument(path, false); notice(`${name} changed on disk and was reloaded.`); }
    changed();
    return;
  }
  let file: File;
  try { file = await entry.handle.getFile(); } catch (error) { unreadable(path, error); return; }
  if (!reported && !force && diskSeen.get(path) === file.lastModified) return;
  diskSeen.set(path, file.lastModified);
  if (binaryType(path)) {
    const source = toBase64(new Uint8Array(await file.arrayBuffer()));
    if (source === doc.source || Math.ceil(file.size * 4 / 3) > MAX_FILE_BYTES) return;
    doc.source = source;
    entry.saved = disk.fingerprint(source);
    void disk.storeEntries(diskEntries);
    if (active()) { previousRender = ""; openDocument(path, false); }
    changed();
    return;
  }
  const text = await file.text();
  // The disk is the file. A copy here that differs from it without anyone typing (another
  // device's version from sync, a copy from before its link to disk was lost) is replaced;
  // only typing here holds a change on disk back, and both versions stay in History.
  const fingerprint = disk.fingerprint(text);
  const diskMoved = fingerprint !== entry.saved;
  if (doc.source === text) {
    if (diskMoved) { entry.saved = fingerprint; typed(path, false); void disk.storeEntries(diskEntries); if (active()) markUnsaved(); }
    return;
  }
  const edited = !force && unsavedOnDisk(doc) && typedHere.has(path);
  if (edited) {
    if (!diskMoved) return;
    entry.saved = fingerprint;
    void disk.storeEntries(diskEntries);
    await fileHistory.record(path, text, "changed on disk");
    if (active()) { markUnsaved(); notice(`${name} changed on disk. Your unsaved edits are kept; the disk version is in History. Reload from disk to take it.`); }
    return;
  }
  if (unsavedOnDisk(doc)) await fileHistory.record(path, doc.source, "replaced by disk");
  if (diskMoved) await fileHistory.record(path, text, "changed on disk");
  entry.saved = disk.fingerprint(text);
  typed(path, false);
  void disk.storeEntries(diskEntries);
  doc.source = text;
  if (active()) {
    previousRender = "";
    documentInfo();
    setMode(editing || sheetEditing, false, false, editing);
    notice(`${name} changed on disk and was reloaded. History has both versions.`);
  }
  changed();
}

/** What an input or a drop hands over: files with their relative paths, no way back to disk. */
const copies = (files: Iterable<File>): disk.Picked[] => [...files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

/** Progress while the desktop app reads a folder of thousands of files. */
const reading: disk.Progress = (done, total) => {
  if (total >= 200) saveStatus.textContent = done < total ? `Reading files from disk… ${done.toLocaleString()} of ${total.toLocaleString()}` : "Opening…";
};

async function openFromDisk(folder: boolean) {
  if (!disk.supported()) { (folder ? folderInput : filesInput).click(); return; }
  try {
    if (folder) { const picked = await disk.pickFolder(reading); if (picked) await importFiles(picked.files, picked.name, true); }
    else { const picked = await disk.pickFiles(reading); if (picked) await importFiles(picked); }
  } catch (error) { notice(error instanceof Error ? error.message : "Could not open from disk."); }
}

/**
 * Ctrl+S: a shared document saves a version; a file from disk is written back to it; a file
 * that has no place on disk yet asks where to put it (Save As), or downloads where the
 * browser cannot write files at all.
 */
async function saveFile(saveAs = false) {
  if (keeping) await keeping;
  if (cloudDocument) { await saveCloud(); return; }
  if (pasteDocument || !disk.supported() || current().blob) { download(); return; }
  const doc = current();
  let handle = saveAs ? undefined : diskEntries.get(doc.path)?.handle;
  try {
    handle ??= await disk.saveAs(doc.path.split("/").at(-1)!) ?? undefined;
    if (!handle) return;
    await disk.write(handle, isBinary() ? bytesOf(doc) : doc.source);
    diskEntries.set(doc.path, { handle, saved: disk.fingerprint(doc.source) });
    typed(doc.path, false);
    await disk.storeEntries(diskEntries);
    markUnsaved();
    saveStatus.textContent = `Saved to disk · ${handle.name}`;
    if (!isBinary()) void fileHistory.record(doc.path, doc.source, "saved");
  } catch (error) {
    notice(`${error instanceof Error ? error.message : "Could not write the file."} Use Download to keep a copy.`);
  }
}

function download() {
  const active = kind();
  const doc = current();
  const name = doc.path.split("/").at(-1)!;
  const mime = active.kind === "binary" ? active.binary.mime : `${active.language.mime};charset=utf-8`;
  if (doc.blob) {
    notice(`Preparing ${name} (${formatStorage(doc.blob.size)})…`);
    stored.bytes(doc.blob, mime).then((blob) => saveBlob(blob, name)).catch((error) => notice(error instanceof Error ? error.message : "The file could not be downloaded."));
    return;
  }
  saveBlob(active.kind === "binary" ? new Blob([bytesOf(doc).buffer as ArrayBuffer], { type: mime }) : new Blob([doc.source], { type: mime }), name);
  if (!cloudDocument) void save();
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  // A multi-gigabyte file takes a while to hand over; the URL outlives the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function storePreference(key: string, value: string) { try { localStorage.setItem(`readm3:${key}`, value); } catch { /* The reader still works without preferences. */ } }
function loadPreferences() {
  try {
    for (const [key, select] of [["theme", theme], ["flavor", flavor]] as const) {
      const saved = localStorage.getItem(`readm3:${key}`);
      if (saved && [...select.options].some((option) => option.value === saved)) select.value = saved;
    }
  } catch { /* Use defaults. */ }
  document.documentElement.dataset.theme = theme.value;
}

/**
 * What Share and Paste link upload: the text, or a PDF or image as its base64. A stored
 * file (an image the desktop app reads from disk, or a large file) keeps no source in the
 * workspace, so its bytes are read here; sending its empty source shared a blank file.
 */
async function shareSource(): Promise<string> {
  const doc = current();
  if (!doc.blob) return doc.source;
  const blob = await stored.bytes(doc.blob);
  if (!blob.size) throw new Error(`${doc.path} is empty, so there is nothing to share.`);
  if (binaryType(doc.path)) {
    if (Math.ceil(blob.size / 3) * 4 > MAX_SHARED_BINARY_SOURCE) throw new Error(`${doc.path} is ${formatStorage(blob.size)}; a shared PDF or image can be up to 6 MB.`);
    return toBase64(new Uint8Array(await blob.arrayBuffer()));
  }
  if (blob.size > 1024 * 1024) throw new Error(`${doc.path} is ${formatStorage(blob.size)}; a shared file can be up to 1 MB of text.`);
  return blob.text();
}

function bindEvents() {
  element("sync-workspace").onclick = () => void showSync({
    auto: {
      enabled: autoSyncEnabled, set: setAutoSync, now: syncNow, changePassphrase: (userId) => void askPassphrase("create", userId), forgetPassphrase,
      limit: { get: syncLimitMb, set: setSyncLimitMb, fallback: DEFAULT_SYNC_LIMIT_MB },
      ...mirrorAvailable() ? { folder: { on: mirrorOn, set: setMirror } } : {},
    },
    read: () => workspace,
    settings: () => ({ theme: theme.value, flavor: flavor.value as Flavor }),
    apply: (incoming, settings) => applySynced(incoming as Workspace | undefined, settings),
  });
  element("cloud-save").onclick = () => void saveCloud();
  element("paste-share").onclick = () => void shareSource().then(source => pasteDialog(current().path, source))
    .catch(error => notice(error instanceof Error ? error.message : "Could not read this file."));
  element("share").onclick = () => {
    if (pendingSave && cloudDocument) { notice("Save your changes before changing sharing settings."); return; }
    const path = current().path;
    const task = cloudDocument ? sharing(cloudDocument, adoptCloud) : shareSource().then(source => publish(path, source, doc => {
      history.pushState(null, "", `/viewer?doc=${doc.id}`); adoptCloud(doc);
    }));
    void task.catch(error => notice(error instanceof Error ? error.message : "Could not open sharing."));
  };
  element("paste-delete").onclick = async () => {
    if (!pasteToken || !confirm("Delete this paste? The link stops working for everyone.")) return;
    try { await request(`pastes/${pasteToken}`, "DELETE"); location.href = "/viewer"; }
    catch (error) { notice(error instanceof Error ? error.message : "Could not delete this paste."); }
  };
  element("summarize").onclick = summarize;
  element("ask-ai").onclick = askAi;
  element("copy").onclick = async () => {
    // Copy what is on screen: formatted JSON when it was shown formatted, the source otherwise.
    const text = codeView?.text ?? current().source;
    try { await navigator.clipboard.writeText(text); notice(`Copied ${current().path} to the clipboard.`); }
    catch { notice("The browser refused clipboard access. Select the text and copy it, or use Download."); }
  };
  // Pretty. Reading: the file is shown formatted and left as it is (press again for the
  // original). Editing: the text is replaced, as one change that undo takes back.
  element("pretty").onclick = async () => {
    const button = element("pretty") as HTMLButtonElement;
    const active = kind();
    if (active.kind !== "code") return;
    if (!editing && button.getAttribute("aria-pressed") === "true") { previousRender = ""; renderDocument(); return; }
    const path = workspace.active;
    const source = editing && sourceEditor ? sourceEditor.text() : current().source;
    button.disabled = true;
    try {
      const formatted = await pretty(source, active.language.id, path);
      if (workspace.active !== path) return;
      if (formatted === source) { notice("This file is already formatted."); return; }
      if (editing && sourceEditor) {
        sourceEditor.view.dispatch({ changes: { from: 0, to: sourceEditor.view.state.doc.length, insert: formatted } });
        notice("Formatted. Undo (Ctrl or ⌘ Z) brings the old text back.");
      } else {
        codeView = renderCode(codeContent, formatted, active.language.id);
        button.setAttribute("aria-pressed", "true");
        notice("Shown formatted. The file itself is unchanged: press Pretty in Edit to keep it this way.");
      }
    } catch (error) {
      notice(error instanceof Error ? error.message : "Could not format this file.");
    } finally {
      button.disabled = false;
    }
  };
  element("fold-all").onclick = () => editing ? sourceEditor?.foldAll() : codeView?.foldAll();
  element("unfold-all").onclick = () => editing ? sourceEditor?.unfoldAll() : codeView?.unfoldAll();
  element("wrap").onclick = () => {
    const on = element("wrap").getAttribute("aria-pressed") !== "true";
    element("wrap").setAttribute("aria-pressed", String(on));
    codeView?.setWrap(on);
    if (editing && !isMarkdown()) sourceEditor?.setWrap(on);
  };
  element("history").onclick = () => {
    if (!cloudDocument) { openHistory(); return; }
    if (pendingSave) { notice("Save or download your draft before restoring a version."); return; }
    void versionHistory(cloudDocument, adoptCloud).catch(error => notice(error instanceof Error ? error.message : "Could not load history."));
  };
  element("reload-disk").onclick = () => void reloadFromDisk();
  const directButton = element("disk-direct");
  directButton.setAttribute("aria-pressed", String(diskDirect()));
  directButton.onclick = () => {
    const on = !diskDirect();
    try { localStorage.setItem("readm3:disk-direct", on ? "1" : "0"); } catch { /* This session only. */ }
    directButton.setAttribute("aria-pressed", String(on));
    notice(on ? "Auto-save to disk is on: edits are written to the file as you type, and files are read from disk when opened."
      : "Auto-save to disk is off: edits stay on this device until you press Ctrl+S.");
    if (on && diskEntries.has(workspace.active)) { writeThrough(workspace.active); void flushToDisk(); }
  };
  element("open-files").onclick = () => void openFromDisk(false);
  element("open-folder").onclick = () => void openFromDisk(true);
  filesInput.onchange = () => void importFiles(copies(filesInput.files ?? []));
  folderInput.onchange = () => void importFiles(copies(folderInput.files ?? []), undefined, true);
  element("new-file").onclick = () => { addDocuments([{ path: "Untitled.md", source: "# Untitled\n\n" }]); setMode(true, true, true); };
  filter.oninput = () => renderFiles();
  element("read-mode").onclick = () => setMode(false);
  element("edit-mode").onclick = () => setMode(true);
  element("download").onclick = download;
  element("toggle-files").onclick = () => setFilesOpen(!document.body.classList.contains("files-open"));
  reader.addEventListener("click", () => setFilesOpen(false));
  reader.onscroll = progress;
  theme.onchange = () => { document.documentElement.dataset.theme = theme.value; storePreference("theme", theme.value); };
  flavor.onchange = () => { storePreference("flavor", flavor.value); renderDocument(); };
  element("spoilers").onclick = () => { spoilers = !spoilers; element("spoilers").setAttribute("aria-pressed", String(spoilers)); renderDocument(); };
  element("help").onclick = () => helpDialog.showModal();
  element("open-url").onclick = () => urlDialog.showModal();
  element("close-url").onclick = () => urlDialog.close();
  element<HTMLFormElement>("url-form").onsubmit = (event) => { event.preventDefault(); void importUrl(); };
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", (event) => {
    if (pendingSave || saveFailed) { event.preventDefault(); event.returnValue = ""; }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && pendingSave && !cloudDocument) void save(); });
  let dragDepth = 0;
  document.addEventListener("dragenter", (event) => {
    if (!cloudDocument && event.dataTransfer?.types.includes("Files")) { event.preventDefault(); dragDepth++; document.body.classList.add("dragging"); }
  });
  document.addEventListener("dragover", (event) => { if (!cloudDocument && event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
  document.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
  document.addEventListener("drop", (event) => {
    event.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
    if (!cloudDocument && event.dataTransfer) void importFiles(copies(event.dataTransfer.files));
  });
  new ResizeObserver(() => renderDocument()).observe(reader);
}

function onKey(event: KeyboardEvent) {
  // The editor's own keys (Escape closing find, Ctrl+D, Ctrl+/) are already handled.
  if (document.querySelector("dialog[open]") || event.isComposing || event.defaultPrevented) return;
  const target = event.target as HTMLElement;
  const typing = target.matches("input, textarea, select, [contenteditable]");
  if (((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") || event.key === "F1") {
    event.preventDefault(); showPalette(event.shiftKey || event.key === "F1" ? ">" : ""); return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void saveFile(event.shiftKey); return; }
  // Desktop only: in a browser Ctrl+Shift+R is the hard reload people expect.
  if (disk.desktop && (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "r") { event.preventDefault(); void reloadFromDisk(); return; }
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape") {
    if (editing) setMode(false);
    else { filter.value = ""; renderFiles(); setFilesOpen(false); reader.focus(); }
    event.preventDefault(); return;
  }
  if (target === filter && ["ArrowDown", "Enter"].includes(event.key)) {
    fileList.querySelector<HTMLButtonElement>("button")?.focus();
    event.preventDefault(); return;
  }
  if (typing) return;
  if (event.key === "/") {
    event.preventDefault();
    // Reading a table, `/` filters its rows, as in the terminal reader.
    const rows = isWorkbook() && !sheetEditing ? mediaContent.querySelector<HTMLInputElement>(".table-filter") : !editing && !sheetEditing && isTable() ? codeContent.querySelector<HTMLInputElement>(".table-filter") : null;
    if (rows) { rows.focus(); return; }
    setFilesOpen(true); filter.focus(); return;
  }
  if (event.key === "?") { event.preventDefault(); helpDialog.showModal(); return; }
  if (fileList.contains(target)) {
    const rows = [...fileList.querySelectorAll<HTMLButtonElement>("button")];
    const index = rows.indexOf(target as HTMLButtonElement);
    if (["ArrowDown", "j", "ArrowUp", "k", "Home", "End"].includes(event.key)) {
      const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : index + (["ArrowDown", "j"].includes(event.key) ? 1 : -1);
      rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus(); event.preventDefault(); return;
    }
    if (target.hasAttribute("aria-expanded") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
      const path = target.dataset.path!;
      if (event.key === "ArrowLeft") collapsed.add(path); else collapsed.delete(path);
      renderFiles(path); event.preventDefault(); return;
    }
  }
  if (target !== reader && !fileList.contains(target) && target !== document.body) return;
  if (event.key === "e" || event.key === "i") { event.preventDefault(); setMode(true); }
  else if (event.key === "s") { event.preventDefault(); element("spoilers").click(); }
  else if (target === reader) {
    const amount: Record<string, number> = { j: 52, ArrowDown: 52, k: -52, ArrowUp: -52, " ": reader.clientHeight * .85, b: -reader.clientHeight * .85, PageDown: reader.clientHeight * .85, PageUp: -reader.clientHeight * .85 };
    if (event.key === "g" || event.key === "G") { reader.scrollTop = event.key === "g" ? 0 : reader.scrollHeight; event.preventDefault(); }
    else if (event.key in amount) { reader.scrollTop += amount[event.key]; event.preventDefault(); }
  }
}

/** The message shown in the URL dialog when a fetch fails, worded for the likely cause. */
function urlErrorMessage(cause: unknown): string {
  if (cause instanceof TypeError) return "Could not fetch this URL. The host may block browser access (CORS), or you may be offline. Download the file and use Open files.";
  return cause instanceof Error ? cause.message : "Unable to open that URL.";
}

/**
 * Opens a Markdown document from a public URL: `/viewer?url=https://host/doc.md`.
 * The link is what a Markdown-only site puts on every page so a reader can render it
 * here without leaving Markdown behind on their side. On failure the URL dialog opens
 * with the address filled in and the error shown, so the reader can see what happened.
 */
async function openUrlParam(input: string) {
  element<HTMLInputElement>("url-input").value = input;
  saveStatus.textContent = "Opening URL…";
  try {
    await fetchDocument(input);
  } catch (cause) {
    element("url-error").textContent = urlErrorMessage(cause);
    urlDialog.showModal();
  }
}

async function importUrl() {
  const button = element<HTMLButtonElement>("load-url");
  const error = element("url-error");
  error.textContent = "";
  button.disabled = true;
  button.textContent = "Opening…";
  try {
    await fetchDocument(element<HTMLInputElement>("url-input").value.trim());
    urlDialog.close();
  } catch (cause) {
    error.textContent = urlErrorMessage(cause);
  } finally { button.disabled = false; button.textContent = "Open document"; }
}

/** Fetches a raw Markdown URL and adds it to the workspace; throws a readable Error on any failure. */
async function fetchDocument(input: string) {
  const url = rawUrl(input);
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`The host returned HTTP ${response.status}. Check the URL and try again.`);
  const type = response.headers.get("content-type") ?? "";
  const givenName = decodeURIComponent(url.pathname.split("/").at(-1) || "").replace(/[/\\]/g, "-");
  if (type.includes("text/html") && !/\.html?$/i.test(givenName)) throw new Error("That URL returns a web page. Use the raw file URL instead.");
  const limit = signedIn ? MAX_BLOB_BYTES : MAX_FILE_BYTES;
  const tooLarge = () => new Error(signedIn ? "This file is over the 5 GB limit." : `This file is over 4 MB. ${ACCOUNT_LIMITS}`);
  if (Number(response.headers.get("content-length")) > limit) throw tooLarge();
  const stream = response.body?.getReader();
  if (!stream) throw new Error("The host returned an empty response.");
  // Blob parts, not one array: a browser keeps a large Blob on disk.
  const parts: Blob[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await stream.cancel(); throw tooLarge(); }
      parts.push(new Blob([value as BlobPart]));
    }
  } finally { stream.releaseLock(); }
  const whole = new Blob(parts);
  let name = givenName || "Document.md";
  if (!accepts(name)) name = "Document.md";
  // A PDF or image served without an extension in its path still gets one from its type.
  if (!binaryType(name)) {
    if (type.startsWith("application/pdf")) name += ".pdf";
    else if (type.startsWith("image/")) name += `.${type.slice(6).split(/[;+]/)[0]}`;
  }
  if (length > MAX_FILE_BYTES || (binaryType(name) && Math.ceil(length * 4 / 3) > MAX_FILE_BYTES)) {
    if (!binaryType(name) && looksBinary(await whole.slice(0, 8192).text())) throw new Error("That URL is not a text file, PDF or image.");
    const doc: Document = { path: name, source: "", blob: newBlobRef(length) };
    await stored.keep(doc.blob!, whole);
    addDocuments([doc]);
    return;
  }
  const bytes = new Uint8Array(await whole.arrayBuffer());
  if (binaryType(name)) { addDocuments([{ path: name, source: toBase64(bytes) }]); return; }
  const text = new TextDecoder().decode(bytes);
  if (looksBinary(text)) throw new Error("That URL is not a text file, PDF or image.");
  const doc: Document = { path: name, source: text };
  if (!languageForName(name)) {
    const language = detectLanguage(name, text);
    if (language !== MARKDOWN) doc.language = language;
  }
  addDocuments([doc]);
}

interface InstallPrompt extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }>; }
interface LaunchQueue { setConsumer(consumer: (params: { files: readonly FileSystemHandle[] }) => void): void; }
/** "Open with readm3" from the operating system, once the app is installed. */
function receiveLaunches() {
  const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
  queue?.setConsumer((params) => {
    if (!params.files.length || cloudDocument || pasteDocument) return;
    void disk.launched(params.files).then((files) => importFiles(files)).catch(() => notice("The file could not be opened."));
  });
  // The desktop app: files and folders from the command line or "Open with", now and while running.
  if (disk.desktop && !cloudDocument && !pasteDocument) {
    const open = (files: disk.DesktopFile[]) => {
      if (!files.length) return;
      const folder = files.find((file) => file.relative)?.relative!.split("/")[0];
      void disk.fromDesktop(files, reading).then((picked) => importFiles(picked, folder)).catch(() => notice("A file could not be read from disk."));
    };
    void disk.desktop.takeLaunchFiles().then(open);
    disk.desktop.onOpenFiles(open);
  }
  // The desktop menu runs the palette's commands by name; "" and ">" open the palette itself.
  (window as unknown as { readm3Command?: (label: string) => void }).readm3Command = (label) => {
    if (label === "" || label === ">") showPalette(label);
    else commands().find((command) => command.label === label)?.run();
  };
}

/**
 * "Open in app": a readm3:// link the desktop app registers, naming this page so the app
 * opens the same document, share or paste. When nothing answers (the page keeps focus),
 * the button turns into the download link.
 */
function setupOpenInDesktop() {
  // Not inside the app itself, and not on a phone or tablet, which have no desktop app.
  if (disk.desktop || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || matchMedia("(max-width: 720px)").matches) return;
  const button = element<HTMLButtonElement>("open-desktop");
  button.hidden = false;
  let missing = false;
  button.onclick = () => {
    if (missing) { window.open("https://github.com/profullstack/readm3/releases/latest", "_blank", "noopener"); return; }
    let left = false;
    const away = () => { left = true; };
    window.addEventListener("blur", away, { once: true });
    location.href = `readm3://open?url=${encodeURIComponent(location.href)}`;
    setTimeout(() => {
      window.removeEventListener("blur", away);
      if (left || document.hidden) return;
      missing = true;
      button.textContent = "Get the app";
      notice("The readm3 desktop app did not open. Get the app to install it, or run: readm3 desktop install");
    }, 1500);
  };
}

async function setupPwa() {
  const connection = element("connection");
  const connectionStatus = () => { connection.textContent = navigator.onLine ? "Browser workspace" : "Offline · local workspace"; };
  window.addEventListener("online", connectionStatus);
  window.addEventListener("offline", connectionStatus);
  connectionStatus();
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    const install = element("install-app");
    install.hidden = false;
    install.onclick = async () => { await (event as InstallPrompt).prompt(); await (event as InstallPrompt).userChoice; install.hidden = true; };
  });
  window.addEventListener("appinstalled", () => { element("install-app").hidden = true; notice("readm3 is installed. Your workspace is ready to go."); });
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register("/viewer-sw.js", { scope: "/viewer", updateViaCache: "none" });
    const update = () => {
      if (!registration.waiting || !navigator.serviceWorker.controller) return;
      const button = element<HTMLButtonElement>("update");
      button.hidden = false;
      button.onclick = async () => {
        await save();
        if (pendingSave) { notice("Download your edits before updating; browser storage is unavailable."); return; }
        button.disabled = true;
        navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
        registration.waiting?.postMessage("activate");
      };
    };
    update();
    registration.addEventListener("updatefound", () => registration.installing?.addEventListener("statechange", update));
  } catch { notice("Offline setup is unavailable. The reader still works while this page is open."); }
}

async function refreshAccount() {
  try { signedIn = !!(await request<{ user: CloudUser | null }>("me")).user; }
  catch { /* Offline: the last answer stands. */ }
  updateUsage(true);
  if (workspace && !cloudDocument && !pasteDocument) void publicSync.refresh(() => workspace.documents, signedIn);
}

/** The header meter: this workspace's files and storage against the plan (site/usage.ts). */
function updateUsage(force = false) {
  if (!workspace || cloudDocument || pasteDocument) return;
  const bytes = workspace.documents.reduce((sum, doc) => sum + doc.source.length, 0);
  void refreshUsage({ files: workspace.documents.length, bytes, signedIn }, force);
}

async function start() {
  loadPreferences();
  // A paste or a shared document is one file: no Files browser.
  if (pasteToken || shareToken || shareCode || cloudId) element("files-browser-toggle").hidden = true;
  if (pasteToken) {
    try {
      adoptPaste(await request<PasteView>(`pastes/${pasteToken}`));
      bindEvents();
      element("connection").textContent = "Private link · online";
    } catch (error) {
      element("document-name").textContent = "Paste unavailable";
      content.textContent = error instanceof Error ? error.message : "Could not open this paste.";
      saveStatus.textContent = "No document loaded";
      element("file-pane").hidden = true;
      document.querySelectorAll<HTMLButtonElement>(".document-actions button").forEach(button => button.disabled = true);
    }
    return;
  }
  if (shareToken || shareCode || cloudId) {
    try {
      const doc = shareToken ? await request<CloudDocument>(`shared/${shareToken}`)
        : shareCode ? await request<CloudDocument>(`codes/${shareCode}`)
        : await request<CloudDocument>(`documents/${encodeURIComponent(cloudId!)}`);
      adoptCloud(doc);
      bindEvents();
      if (doc.canEdit && new URLSearchParams(location.search).get("edit") === "1") setMode(true);
      element("connection").textContent = "Shared workspace · online";
      return;
    } catch (error) {
      element("document-name").textContent = "Document unavailable";
      // Signed out and the document is not open to its link: sign in, and come back to this address.
      const status = error instanceof ApiError ? error.status : 0;
      const signedOut = !!cloudId && status === 401;
      content.textContent = signedOut ? "This document is shared with specific people. Sign in with the email it was shared with to open it.\n\n"
        : status === 404 && cloudId ? "This document is not shared with the account you are signed in to, or its link is wrong. Ask its owner to share it with you."
        : `${error instanceof Error ? error.message : "Could not open this document."}\n\nShared documents need an internet connection.`;
      if (signedOut) {
        const link = document.createElement("a");
        link.id = "document-sign-in";
        link.href = signInHref();
        link.textContent = "Sign in to open this document";
        content.append(link);
      }
      saveStatus.textContent = "No document loaded";
      element("file-pane").hidden = true;
      document.querySelectorAll<HTMLButtonElement>(".document-actions button").forEach(button => button.disabled = true);
      return;
    }
  }
  try { workspace = (await restore())!; } catch { /* A fresh in-memory workspace still works. */ }
  diskEntries = await disk.loadEntries();
  diskSynced = await disk.loadSynced();
  let savedActive: string | undefined;
  try {
    const saved = JSON.parse(localStorage.getItem("readm3:tabs") ?? "{}") as { tabs?: string[]; active?: string };
    tabs = Array.isArray(saved.tabs) ? saved.tabs : [];
    savedActive = saved.active;
  } catch { /* A fresh tab bar. */ }
  if (!workspace?.documents?.length || !workspace.documents.some((doc) => doc.path === workspace.active)) {
    const seed = await fetch(__SEED_URL__);
    if (!seed.ok) throw new Error("Could not load the starter documents. Reload to try again.");
    workspace = await seed.json() as Workspace;
  }
  reattachDisk();
  if (savedActive && workspace.documents.some((doc) => doc.path === savedActive)) workspace.active = savedActive;
  workspace.documents.sort((a, b) => comparePaths(a.path, b.path));
  openDocument(workspace.active, false);
  bindEvents();
  await save();
  // The account decides the limits before anything is opened from a link or the desktop.
  element("usage").onclick = showUsage;
  await refreshAccount();
  window.addEventListener("focus", () => void refreshAccount());
  // The readm3 folder, when it is on for this computer.
  void startMirror();
  const params = new URLSearchParams(location.search);
  if (params.has("new")) { element("new-file").click(); history.replaceState(null, "", "/viewer"); }
  // readm3.com/talk lands here.
  if (params.has("ask")) { history.replaceState(null, "", "/viewer"); askAi(); }
  element("files-browser-toggle").onclick = () => showFiles(!document.body.classList.contains("browsing-files"));
  // readm3.com/files lands here.
  if (params.has("files")) { history.replaceState(null, "", "/viewer"); showFiles(true); }
  const remote = params.get("url")?.trim();
  if (remote) await openUrlParam(remote);
  receiveLaunches();
  watchDesktopFiles();
  // Files whose link to disk was lost are linked again where the desktop app knows the path.
  await relink(workspace.documents.filter((doc) => !diskEntries.has(doc.path)).map((doc) => doc.path));
  // The list follows the disk from here on: lost files are found again, deleted ones leave, new ones join.
  void reconcileDisk(true);
  window.addEventListener("focus", () => void reconcileDisk());
  disk.desktop?.onFoldersChanged?.(() => void reconcileDisk(true));
  // Files from disk changed while readm3 was closed are picked up now, not one round at a time.
  void checkDisk(true);
  setInterval(() => void checkDisk(), 5000);
  window.addEventListener("focus", () => void checkDisk(true));
  const topup = params.get("topup");
  if (topup) { history.replaceState(null, "", "/viewer"); void awaitTopUp(topup, notice); }
  void setupPwa();
  setupOpenInDesktop();
  startAutoSync({
    read: () => { const kept = keptWorkspace(); return { name: kept.name, active: kept.active, documents: kept.documents }; },
    settings: () => ({ theme: theme.value, flavor: flavor.value as Flavor }),
    apply: (incoming, settings) => applySynced(incoming as Workspace, settings),
    status: (text) => { element("sync-note").textContent = text; if (text.startsWith("Synced")) updateUsage(true); },
    device: disk.desktop ? "desktop" : "browser",
    seedUrl: __SEED_URL__,
    app: "readm3 web",
  });
}

start().catch((error) => { saveStatus.textContent = error instanceof Error ? error.message : "Unable to open the workspace. Reload to try again."; });
