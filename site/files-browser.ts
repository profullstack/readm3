/**
 * The Files browser: the workspace as folders and files, like a desktop sync app but
 * simpler. Drag files or whole folders in from the computer, drag items onto a folder
 * (or a breadcrumb) to move them, and use the ⋯ menu to rename, download, delete, or
 * make a file or folder world readable.
 *
 * Storage is the account's: 5 GB free on the c0mpute storage network, end-to-end
 * encrypted, then pay as you go. Nothing is readable by anyone else unless "Make world
 * readable" is ticked on it or a folder above it (site/public-sync.ts).
 *
 * The browser owns no data: it reads the workspace through `FilesHost` and asks the
 * editor to add, move or remove documents, so the editor's sync, disk links and history
 * stay the one source of truth.
 */
import { formatStorage } from "../src/blob-store.ts";
import { binaryType, languageForName, MARKDOWN } from "../src/code.ts";
import { modal, outputLink } from "./cloud.ts";
import * as stored from "./blobs.ts";
import * as publicSync from "./public-sync.ts";
import { bytesOf, type Document } from "./workspace.ts";
import { escape } from "./html.ts";
import { openCheckout } from "./history-panel.ts";
import type { Picked } from "./disk.ts";

export interface FilesHost {
  documents(): Document[];
  /** Opens a file in the editor (the browser closes). */
  open(path: string): void;
  /** Adds files under `folder` ("" for the top), without leaving the browser. */
  add(files: Picked[], folder: string): Promise<number>;
  /** Renames or moves a file or folder; returns why not, or null when done. */
  move(from: string, to: string): string | null;
  /** Removes files and folders from the workspace (never from the disk they came from). */
  remove(paths: string[]): void;
  /** Whether a path is read from a file on this computer, which keeps its own name. */
  onDisk(path: string): boolean;
  signedIn(): boolean;
  notice(message: string): void;
  close(): void;
}

type Item = { kind: "folder"; name: string; path: string; files: number } | { kind: "file"; name: string; path: string; doc: Document; size: number };

const LOCK = `<svg class="fb-lock" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const FOLDERS_KEY = "readm3:empty-folders";
const VIEW_KEY = "readm3:files-view";
const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const nameOf = (path: string) => path.split("/").at(-1) || path;
const join = (folder: string, name: string) => folder ? `${folder}/${name}` : name;

function sizeOf(doc: Document): number {
  if (doc.blob && !doc.source) return doc.blob.size;
  if (binaryType(doc.path)) return Math.floor(doc.source.length * 3 / 4);
  return new TextEncoder().encode(doc.source).length;
}

function iconOf(item: Item): { glyph: string; tone: string } {
  if (item.kind === "folder") return { glyph: "", tone: "folder" };
  const type = binaryType(item.path);
  if (type) return { glyph: type.kind === "image" ? "IMG" : type.kind === "pdf" ? "PDF" : type.kind === "audio" ? "♪" : type.kind === "video" ? "▶" : "DOC", tone: type.kind };
  const language = languageForName(item.path);
  return !language || language.id === MARKDOWN ? { glyph: "M↓", tone: "markdown" } : { glyph: "{ }", tone: "code" };
}

/** Every file in a drop, folders walked, with paths relative to what was dropped. */
async function dropped(transfer: DataTransfer): Promise<Picked[]> {
  const entries = [...transfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return [...transfer.files].map((file) => ({ file, path: file.name }));
  const out: Picked[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      out.push({ file, path: join(prefix, file.name) });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const path = join(prefix, entry.name);
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await walk(child, path);
    }
  };
  for (const entry of entries) await walk(entry, "");
  return out;
}

export function createFilesBrowser(root: HTMLElement, host: FilesHost) {
  let folder = "";
  let view: "grid" | "list" = localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  let emptyFolders = new Set<string>(JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? "[]") as string[]);
  let usage: stored.StorageAccount | null = null;
  let dragPaths: string[] = [];
  let menu: HTMLElement | null = null;

  const saveFolders = () => { try { localStorage.setItem(FOLDERS_KEY, JSON.stringify([...emptyFolders])); } catch { /* Kept for this session. */ } };

  root.innerHTML = `
    <div class="fb-head">
      <nav class="fb-crumbs" aria-label="Folder"></nav>
      <div class="fb-tools">
        <button class="fb-btn primary" data-act="upload">Upload files</button>
        <button class="fb-btn" data-act="upload-folder">Upload folder</button>
        <button class="fb-btn" data-act="new-folder">New folder</button>
        <div class="fb-view" role="group" aria-label="View"><button data-view="grid" title="Grid">▦</button><button data-view="list" title="List">☰</button></div>
        <button class="fb-btn ghost" data-act="close" title="Back to the editor (Esc)">Done</button>
      </div>
    </div>
    <div class="fb-storage" role="status"></div>
    <div class="fb-body" tabindex="-1"><div class="fb-items"></div></div>
    <div class="fb-drop" aria-hidden="true"><div><strong>Drop to upload</strong><span class="fb-drop-to"></span></div></div>
    <input type="file" class="fb-input-files" multiple hidden>
    <input type="file" class="fb-input-folder" webkitdirectory multiple hidden>`;
  const crumbsEl = root.querySelector<HTMLElement>(".fb-crumbs")!;
  const itemsEl = root.querySelector<HTMLElement>(".fb-items")!;
  const storageEl = root.querySelector<HTMLElement>(".fb-storage")!;
  const dropEl = root.querySelector<HTMLElement>(".fb-drop")!;
  const filesInput = root.querySelector<HTMLInputElement>(".fb-input-files")!;
  const folderInput = root.querySelector<HTMLInputElement>(".fb-input-folder")!;

  function items(): Item[] {
    const docs = host.documents();
    const folders = new Map<string, number>();
    const files: Item[] = [];
    const prefix = folder ? `${folder}/` : "";
    for (const doc of docs) {
      if (!doc.path.startsWith(prefix)) continue;
      const rest = doc.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) files.push({ kind: "file", name: rest, path: doc.path, doc, size: sizeOf(doc) });
      else { const name = rest.slice(0, slash); folders.set(name, (folders.get(name) ?? 0) + 1); }
    }
    // A folder made here stays until it has files (then it is real) or is deleted.
    for (const path of [...emptyFolders]) {
      if (docs.some((doc) => doc.path.startsWith(`${path}/`))) { emptyFolders.delete(path); saveFolders(); continue; }
      if (parentOf(path) === folder && !folders.has(nameOf(path))) folders.set(nameOf(path), 0);
    }
    const sorted = [...folders].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
    return [
      ...sorted.map(([name, count]): Item => ({ kind: "folder", name, path: join(folder, name), files: count })),
      ...files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })),
    ];
  }

  function renderCrumbs() {
    const parts = folder ? folder.split("/") : [];
    crumbsEl.replaceChildren();
    const crumb = (label: string, path: string, current: boolean) => {
      const button = document.createElement("button");
      button.className = "fb-crumb";
      button.textContent = label;
      if (current) button.setAttribute("aria-current", "page");
      button.onclick = () => go(path);
      dropTarget(button, path);
      crumbsEl.append(button);
    };
    crumb("My files", "", !parts.length);
    parts.forEach((part, i) => { const sep = document.createElement("span"); sep.className = "fb-sep"; sep.textContent = "/"; crumbsEl.append(sep); crumb(part, parts.slice(0, i + 1).join("/"), i === parts.length - 1); });
  }

  function renderStorage() {
    if (!host.signedIn()) {
      storageEl.innerHTML = `${LOCK}<span>Files stay on this device. <a href="/account?next=%2Fviewer%3Ffiles%3D1">Sign in</a> for <strong>5 GB free</strong> on the c0mpute storage network, end-to-end encrypted.</span>`;
      return;
    }
    const used = usage?.usedBytes ?? 0;
    const free = usage?.freeBytes ?? 5 * 1024 ** 3;
    const pct = Math.min(100, used / free * 100);
    const over = used > free;
    const price = usage ? `$${(usage.microsPerGibMonth / 1e6).toFixed(2)}/GB a month` : "pay as you go";
    storageEl.innerHTML = `${LOCK}
      <span class="fb-meter${over ? " over" : pct >= 80 ? " near" : ""}" aria-hidden="true"><span style="width:${pct.toFixed(1)}%"></span></span>
      <span>${usage ? `${escape(formatStorage(used))} of ${escape(free % 1024 ** 3 === 0 ? `${free / 1024 ** 3} GB` : formatStorage(free))} free` : "5 GB free"} · end-to-end encrypted on the c0mpute storage network${usage?.copiesTarget ? `, ${usage.copiesTarget} copies` : ""}${over ? ` · over the free tier: ${escape(price)}` : ` · then ${escape(price)}`}</span>
      ${over || pct >= 80 ? `<button class="fb-btn small" data-act="add-funds">Add funds</button>` : ""}`;
  }

  async function refreshUsage() {
    if (!host.signedIn()) { usage = null; renderStorage(); return; }
    try { usage = await stored.account(); } catch { /* Offline: the last numbers stand. */ }
    renderStorage();
  }

  function render() {
    renderCrumbs();
    renderStorage();
    root.dataset.view = view;
    root.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
    const list = items();
    itemsEl.replaceChildren();
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "fb-empty";
      empty.innerHTML = `<div class="fb-empty-art" aria-hidden="true"></div><h3>${folder ? "This folder is empty" : "No files yet"}</h3><p>Drag files or folders here, or use Upload. Everything is private and end-to-end encrypted unless you make it world readable.</p>`;
      itemsEl.append(empty);
      return;
    }
    for (const item of list) itemsEl.append(card(item));
  }

  function card(item: Item) {
    const el = document.createElement("div");
    el.className = `fb-item ${item.kind}`;
    el.dataset.path = item.path;
    el.draggable = true;
    const icon = iconOf(item);
    const own = publicSync.linkAt(item.path);
    const inherited = !own ? publicSync.covering(item.path) : undefined;
    const meta = item.kind === "folder" ? `${item.files.toLocaleString()} file${item.files === 1 ? "" : "s"}` : formatStorage(item.size);
    el.innerHTML = `<button class="fb-open" title="${escape(item.path)}"><span class="fb-icon ${icon.tone}" aria-hidden="true">${escape(icon.glyph)}</span><span class="fb-name">${escape(item.name)}</span><span class="fb-meta">${escape(meta)}</span></button>
      ${own || inherited ? `<span class="fb-public" title="${own ? "World readable" : `World readable through ${escape(inherited!.path)}`}">🌐</span>` : ""}
      <button class="fb-more" aria-label="Actions for ${escape(item.name)}" aria-haspopup="menu">⋯</button>`;
    el.querySelector<HTMLButtonElement>(".fb-open")!.onclick = () => item.kind === "folder" ? go(item.path) : host.open(item.path);
    el.querySelector<HTMLButtonElement>(".fb-more")!.onclick = (event) => { event.stopPropagation(); openMenu(item, event.currentTarget as HTMLElement); };
    el.addEventListener("contextmenu", (event) => { event.preventDefault(); openMenu(item, el, event.clientX, event.clientY); });
    el.addEventListener("dragstart", (event) => {
      dragPaths = [item.path];
      event.dataTransfer!.effectAllowed = "move";
      event.dataTransfer!.setData("application/x-readm3-path", item.path);
      el.classList.add("dragging");
    });
    el.addEventListener("dragend", () => { dragPaths = []; el.classList.remove("dragging"); });
    if (item.kind === "folder") dropTarget(el, item.path);
    return el;
  }

  /** A folder, or a breadcrumb, takes items dragged inside the browser, and files from the computer. */
  function dropTarget(el: HTMLElement, path: string) {
    el.addEventListener("dragover", (event) => {
      const internal = dragPaths.length && dragPaths.every((from) => from !== path && !path.startsWith(`${from}/`) && parentOf(from) !== path);
      const external = event.dataTransfer?.types.includes("Files") && !dragPaths.length;
      if (!internal && !external) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer!.dropEffect = internal ? "move" : "copy";
      el.classList.add("fb-target");
      showDrop(external ? path : null);
    });
    el.addEventListener("dragleave", () => el.classList.remove("fb-target"));
    el.addEventListener("drop", (event) => {
      el.classList.remove("fb-target");
      if (!dragPaths.length && !event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      hideDrop();
      if (dragPaths.length) { const from = dragPaths; dragPaths = []; for (const source of from) moveTo(source, join(path, nameOf(source))); }
      else void upload(event.dataTransfer!, path);
    });
  }

  function showDrop(target: string | null) {
    root.classList.add("fb-dragging");
    root.querySelector(".fb-drop-to")!.textContent = target === null ? "" : `to ${target ? nameOf(target) : "My files"}`;
  }
  function hideDrop() { root.classList.remove("fb-dragging"); }

  async function upload(transfer: DataTransfer, into: string) {
    const files = await dropped(transfer);
    if (!files.length) return;
    const added = await host.add(files, into);
    if (added) host.notice(`${added.toLocaleString()} file${added === 1 ? "" : "s"} added to ${into ? nameOf(into) : "My files"}.`);
    render();
    void refreshUsage();
    publicSync.schedule();
  }

  function moveTo(from: string, to: string) {
    if (from === to) return;
    if (emptyFolders.has(from)) {
      emptyFolders.delete(from); emptyFolders.add(to); saveFolders();
      if (!host.documents().some((doc) => doc.path.startsWith(`${from}/`))) { render(); return; }
    }
    const problem = host.move(from, to);
    if (problem) { host.notice(problem); return; }
    void publicSync.moved(from, to);
    render();
  }

  function go(path: string) { folder = path; closeMenu(); render(); root.querySelector<HTMLElement>(".fb-body")!.scrollTop = 0; }

  function closeMenu() { menu?.remove(); menu = null; }
  function openMenu(item: Item, anchor: HTMLElement, x?: number, y?: number) {
    closeMenu();
    menu = document.createElement("div");
    menu.className = "fb-menu";
    menu.setAttribute("role", "menu");
    const add = (label: string, run: () => void, danger = false) => {
      const button = document.createElement("button");
      button.setAttribute("role", "menuitem");
      button.textContent = label;
      if (danger) button.className = "danger";
      button.onclick = () => { closeMenu(); run(); };
      menu!.append(button);
    };
    add(item.kind === "folder" ? "Open folder" : "Open", () => item.kind === "folder" ? go(item.path) : host.open(item.path));
    add(publicSync.linkAt(item.path) ? "World readable… ✓" : "Make world readable…", () => readableDialog(item));
    if (item.kind === "file") add("Download", () => void download(item));
    add("Rename", () => rename(item));
    add("Move to…", () => moveDialog(item));
    add("Delete", () => remove(item), true);
    document.body.append(menu);
    const box = anchor.getBoundingClientRect();
    const left = x ?? box.right - 180;
    const top = y ?? box.bottom + 4;
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - 200))}px`;
    menu.style.top = `${Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8))}px`;
    menu.querySelector("button")?.focus();
  }

  function readableDialog(item: Item) {
    if (!host.signedIn()) { host.notice("Sign in to make files world readable. Your files are private and end-to-end encrypted by default."); return; }
    const box = modal(`Share ${item.name}`);
    const own = publicSync.linkAt(item.path);
    const inherited = !own ? publicSync.covering(item.path) : undefined;
    box.body.innerHTML = `<form class="cloud-form fb-readable">
      <p>${item.kind === "folder" ? "Files in this folder are" : "This file is"} private and <strong>end-to-end encrypted</strong>: only your devices can read ${item.kind === "folder" ? "them" : "it"}.</p>
      <label class="fb-check"><input type="checkbox" name="readable"${own ? " checked" : ""}> <span><strong>Make world readable</strong><br><small>Anyone with the link can read ${item.kind === "folder" ? "this folder and everything in it, including files added later" : "this file, and its later edits"}. A readable copy is kept on readm3.com until you untick this.</small></span></label>
      ${inherited ? `<p class="fb-note">Already world readable through the folder <strong>${escape(inherited.path)}</strong>.</p>` : ""}
      <p class="error"></p><div class="fb-link"></div></form>`;
    const form = box.body.querySelector("form")!;
    const check = form.querySelector<HTMLInputElement>("input[name=readable]")!;
    const linkBox = form.querySelector<HTMLElement>(".fb-link")!;
    const error = form.querySelector<HTMLElement>(".error")!;
    const showLink = () => { linkBox.replaceChildren(); const link = publicSync.linkAt(item.path); if (link) outputLink(linkBox, link.url); };
    showLink();
    check.onchange = async () => {
      check.disabled = true; error.textContent = "";
      try {
        if (check.checked) {
          const result = await publicSync.publish(item.path, item.kind);
          if (result.pending.length) error.textContent = `${result.pending.length} large file(s) are still uploading; they become readable once sync finishes.`;
        } else await publicSync.unpublish(item.path);
        showLink();
        render();
        void refreshUsage();
      } catch (problem) {
        check.checked = !check.checked;
        error.textContent = problem instanceof Error ? problem.message : "That did not work. Try again.";
      } finally { check.disabled = false; }
    };
  }

  function rename(item: Item) {
    if (host.onDisk(item.path)) { host.notice(`${item.name} is read from a file on this computer; rename it there.`); return; }
    const name = prompt(`Rename ${item.name}`, item.name)?.trim();
    if (!name || name === item.name) return;
    if (name.includes("/") || name === "." || name === "..") { host.notice("A name cannot contain / or be . or .."); return; }
    moveTo(item.path, join(parentOf(item.path), name));
  }

  function moveDialog(item: Item) {
    if (host.onDisk(item.path)) { host.notice(`${item.name} is read from a file on this computer; move it there.`); return; }
    const target = prompt(`Move ${item.name} to which folder? (empty for My files)`, parentOf(item.path))?.trim().replace(/^\/+|\/+$/g, "");
    if (target === undefined || target === null) return;
    if (target.split("/").some((part) => part === "." || part === "..")) { host.notice("That is not a folder path."); return; }
    if (target === item.path || target.startsWith(`${item.path}/`)) { host.notice("A folder cannot move inside itself."); return; }
    moveTo(item.path, join(target, item.name));
  }

  function remove(item: Item) {
    const docs = host.documents().filter((doc) => doc.path === item.path || doc.path.startsWith(`${item.path}/`));
    const what = item.kind === "folder" ? `the folder ${item.name} and its ${docs.length.toLocaleString()} file${docs.length === 1 ? "" : "s"}` : item.name;
    if (!confirm(`Delete ${what} from readm3? Files on your computer are not touched.`)) return;
    emptyFolders.forEach((path) => { if (path === item.path || path.startsWith(`${item.path}/`)) emptyFolders.delete(path); });
    saveFolders();
    if (docs.length) host.remove(docs.map((doc) => doc.path));
    void publicSync.removed(item.path);
    render();
    void refreshUsage();
  }

  async function download(item: Extract<Item, { kind: "file" }>) {
    const type = binaryType(item.path)?.mime ?? "text/plain;charset=utf-8";
    try {
      const blob = item.doc.blob && !item.doc.source ? await stored.bytes(item.doc.blob, type)
        : binaryType(item.path) ? new Blob([bytesOf(item.doc).buffer as ArrayBuffer], { type }) : new Blob([item.doc.source], { type });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = item.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (error) { host.notice(error instanceof Error ? error.message : "The file could not be downloaded."); }
  }

  function newFolder() {
    const name = prompt("New folder name")?.trim();
    if (!name) return;
    if (name.includes("/") || name === "." || name === "..") { host.notice("A name cannot contain / or be . or .."); return; }
    const path = join(folder, name);
    if (host.documents().some((doc) => doc.path === path || doc.path.startsWith(`${path}/`)) || emptyFolders.has(path)) { host.notice(`${name} already exists here.`); return; }
    emptyFolders.add(path); saveFolders(); render();
  }

  root.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-act],[data-view]");
    if (!target) return;
    if (target.dataset.view) { view = target.dataset.view as typeof view; try { localStorage.setItem(VIEW_KEY, view); } catch { /* Session only. */ } render(); return; }
    const act = target.dataset.act;
    if (act === "upload") filesInput.click();
    else if (act === "upload-folder") folderInput.click();
    else if (act === "new-folder") newFolder();
    else if (act === "close") host.close();
    else if (act === "add-funds") openCheckout("storage");
  });
  const fromInput = async (input: HTMLInputElement) => {
    const files = [...input.files ?? []].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
    input.value = "";
    if (!files.length) return;
    const added = await host.add(files, folder);
    if (added) host.notice(`${added.toLocaleString()} file${added === 1 ? "" : "s"} added.`);
    render(); void refreshUsage(); publicSync.schedule();
  };
  filesInput.onchange = () => void fromInput(filesInput);
  folderInput.onchange = () => void fromInput(folderInput);

  // Files dragged in from the computer anywhere on the browser go to the folder on screen.
  root.addEventListener("dragover", (event) => {
    if (dragPaths.length || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    showDrop(folder);
  });
  root.addEventListener("dragleave", (event) => { if (!root.contains(event.relatedTarget as Node | null)) hideDrop(); });
  root.addEventListener("drop", (event) => {
    hideDrop();
    if (dragPaths.length || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault(); event.stopPropagation();
    void upload(event.dataTransfer, folder);
  });
  document.addEventListener("click", (event) => { if (menu && !menu.contains(event.target as Node)) closeMenu(); });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { if (menu) closeMenu(); else host.close(); event.stopPropagation(); }
    if (event.key === "Backspace" && folder && !(event.target as HTMLElement).matches("input,textarea")) { go(parentOf(folder)); event.preventDefault(); }
  });
  publicSync.onChange(() => { if (!root.hidden) render(); });

  return {
    show(path?: string) {
      if (path !== undefined) folder = path;
      root.hidden = false;
      render();
      void refreshUsage();
      root.querySelector<HTMLElement>(".fb-body")!.focus();
    },
    hide() { closeMenu(); root.hidden = true; },
    render,
    get folder() { return folder; },
  };
}
