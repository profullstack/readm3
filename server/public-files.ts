/**
 * World-readable files and folders.
 *
 * Everything an account keeps is end-to-end encrypted by default: the synced workspace is
 * sealed with the sync passphrase and every stored file has its own key (src/blob-store.ts),
 * so the server holds bytes it cannot read. A person can tick "Make world readable" on a
 * file or a folder, and only then does a readable copy exist: the device sends that file's
 * text (or, for a stored file, that one file's key) and readm3.com serves it at
 * readm3.com/f/<id>. Unticking deletes the copy and the key with it.
 *
 * A folder link follows its folder: the device sends what changed (by digest) whenever a
 * file under it changes, joins or leaves. Copies count against the same storage allowance
 * as everything else (5 GB free, then pay as you go, server/blobs.ts).
 *
 *   GET    /api/v1/public            the account's world-readable links
 *   POST   /api/v1/public            {path, kind: "file"|"folder"} make one (idempotent per path)
 *   GET    /api/v1/public/<id>       one link and its entries (rel, size, digest)
 *   PATCH  /api/v1/public/<id>       {upsert: Entry[], remove: rel[]}
 *   DELETE /api/v1/public/<id>       private again: the copy and any key are deleted
 *
 *   GET    /f/<id>[/<path>]          the page: a folder listing or a file preview
 *          ?raw                      the bytes, inline when that is safe
 *          ?download                 the bytes as an attachment
 */
import { HttpError, id as newId, now, type Store } from "./store.ts";
import type { Accounts } from "./accounts.ts";
import type { Blobs } from "./blobs.ts";
import { blobRefProblem, CHUNK_BYTES, chunkCount, decryptChunk, formatStorage, INLINE_MAX_BYTES, type BlobRef } from "../src/blob-store.ts";
import { binaryType, MARKDOWN, formatForReading, highlightLines, languageForName } from "../src/code.ts";
import { canPretty, pretty } from "../src/pretty.ts";
import { renderMarkdown } from "../src/markdown.ts";
import { escape, toHtml } from "../site/html.ts";

export const PUBLIC_SCHEMA = `
  CREATE TABLE IF NOT EXISTS public_links (
    id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    path TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('file','folder')),
    origin TEXT NOT NULL DEFAULT 'workspace' CHECK(origin IN ('workspace','upload')),
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, UNIQUE(userId, path)
  );
  CREATE TABLE IF NOT EXISTS public_entries (
    linkId TEXT NOT NULL REFERENCES public_links(id) ON DELETE CASCADE,
    rel TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL,
    encoding TEXT NOT NULL CHECK(encoding IN ('text','base64','blob')),
    content TEXT, blobId TEXT, blobKey TEXT, inlineBytes INTEGER NOT NULL DEFAULT 0,
    updatedAt TEXT NOT NULL, PRIMARY KEY(linkId, rel)
  );
  CREATE INDEX IF NOT EXISTS public_links_user ON public_links(userId);
`;

/** Files one folder link may carry. */
export const MAX_PUBLIC_ENTRIES = 20_000;
/** Entries one PATCH may change, so a large folder goes up in batches. */
export const MAX_PUBLIC_BATCH = 2_000;
/** An inline copy: text up to 4 MB, or a small PDF/image as its base64. */
const MAX_INLINE_CHARS = Math.ceil(INLINE_MAX_BYTES * 4 / 3) + 4;
/** Text shown on a file's page before "download for the rest". */
const PREVIEW_BYTES = 512 * 1024;

export type PublicKind = "file" | "folder";
export interface PublicEntryInput { rel: string; digest: string; text?: string; base64?: string; blob?: { id: string; key: string } }
/** "workspace": follows the synced workspace (the editor keeps it current). "upload": files sent from disk by the CLI. */
export type PublicOrigin = "workspace" | "upload";
type LinkRow = { id: string; userId: string; path: string; kind: PublicKind; origin: PublicOrigin; createdAt: string; updatedAt: string };
type EntryRow = { rel: string; size: number; digest: string; encoding: "text" | "base64" | "blob"; content: string | null; blobId: string | null; blobKey: string | null; inlineBytes: number; updatedAt: string };

const CONTROL = /[\u0000-\u001f\u007f]/;
/** A workspace path: slash-separated names, none empty, "." or "..". */
export function publicPathProblem(path: unknown, allowEmpty = false): string | null {
  if (typeof path !== "string") return "A path is text.";
  if (path === "") return allowEmpty ? null : "Choose a file or folder.";
  if (path.length > 1024 || CONTROL.test(path) || path.startsWith("/") || path.endsWith("/")) return "That path is not a workspace path.";
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return "That path is not a workspace path.";
  return null;
}

const encoder = new TextEncoder();
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export class PublicFiles {
  constructor(private store: Store, private blobs: Blobs, readonly origin: string) {
    store.db.exec(PUBLIC_SCHEMA);
    // World-readable copies count against the account's storage, like every stored file.
    blobs.extra = {
      used: (userId) => this.inlineBytes(userId),
      totals: () => this.store.all<{ userId: string; total: number }>(
        "SELECT l.userId AS userId, SUM(e.inlineBytes) AS total FROM public_entries e JOIN public_links l ON l.id=e.linkId GROUP BY l.userId"),
      // A stored file a readable link serves is kept until the link lets go of it.
      pinned: (userId) => new Set(this.store.all<{ blobId: string }>(
        "SELECT DISTINCT e.blobId AS blobId FROM public_entries e JOIN public_links l ON l.id=e.linkId WHERE l.userId=? AND e.blobId IS NOT NULL", userId).map((row) => row.blobId)),
    };
  }

  inlineBytes(userId: string): number {
    return this.store.get<{ total: number | null }>(
      "SELECT SUM(e.inlineBytes) AS total FROM public_entries e JOIN public_links l ON l.id=e.linkId WHERE l.userId=?", userId)?.total ?? 0;
  }

  url(link: Pick<LinkRow, "id">) { return `${this.origin}/f/${link.id}`; }

  private summary(link: LinkRow) {
    const totals = this.store.get<{ files: number; bytes: number | null }>("SELECT COUNT(*) AS files, SUM(size) AS bytes FROM public_entries WHERE linkId=?", link.id)!;
    return { id: link.id, path: link.path, kind: link.kind, origin: link.origin, url: this.url(link), files: totals.files, bytes: totals.bytes ?? 0, createdAt: link.createdAt, updatedAt: link.updatedAt };
  }

  private owned(userId: string, linkId: string): LinkRow {
    const link = this.store.get<LinkRow>("SELECT * FROM public_links WHERE id=? AND userId=?", linkId, userId);
    if (!link) throw new HttpError(404, "No such world-readable link.");
    return link;
  }

  list(userId: string) {
    return { links: this.store.all<LinkRow>("SELECT * FROM public_links WHERE userId=? ORDER BY path", userId).map((link) => this.summary(link)) };
  }

  /** Makes a file or folder world readable; the same path again returns the same link. */
  open(userId: string, path: unknown, kind: unknown, origin: unknown = "workspace") {
    const problem = publicPathProblem(path);
    if (problem) throw new HttpError(400, problem);
    if (kind !== "file" && kind !== "folder") throw new HttpError(400, 'kind is "file" or "folder".');
    if (origin !== "workspace" && origin !== "upload") throw new HttpError(400, 'origin is "workspace" or "upload".');
    const existing = this.store.get<LinkRow>("SELECT * FROM public_links WHERE userId=? AND path=?", userId, path as string);
    if (existing) {
      if (existing.origin !== origin) throw new HttpError(409, origin === "upload"
        ? `${path} is already world readable from your synced files. Choose another name with --as.`
        : `${path} is already a world-readable upload from the CLI. Remove it first (readm3 public rm).`);
      if (existing.kind !== kind) {
        // A file that became a folder (or back) starts over under the same address.
        this.store.db.transaction(() => {
          this.store.run("DELETE FROM public_entries WHERE linkId=?", existing.id);
          this.store.run("UPDATE public_links SET kind=?, updatedAt=? WHERE id=?", kind, now(), existing.id);
        })();
      }
      return { ...this.summary(this.owned(userId, existing.id)), entries: this.entries(existing.id) };
    }
    if ((this.store.get<{ count: number }>("SELECT COUNT(*) AS count FROM public_links WHERE userId=?", userId)?.count ?? 0) >= 1000) {
      throw new HttpError(409, "An account may have up to 1,000 world-readable links. Make a folder readable instead of each file.");
    }
    const at = now();
    const link: LinkRow = { id: newId(), userId, path: path as string, kind, origin, createdAt: at, updatedAt: at };
    this.store.run("INSERT INTO public_links (id,userId,path,kind,origin,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?)", link.id, userId, link.path, kind, origin, at, at);
    return { ...this.summary(link), entries: [] };
  }

  private entries(linkId: string) {
    return this.store.all<{ rel: string; size: number; digest: string }>("SELECT rel,size,digest FROM public_entries WHERE linkId=? ORDER BY rel", linkId);
  }

  get(userId: string, linkId: string) {
    const link = this.owned(userId, linkId);
    return { ...this.summary(link), entries: this.entries(link.id) };
  }

  patch(userId: string, linkId: string, body: { upsert?: unknown; remove?: unknown; path?: unknown }) {
    const link = this.owned(userId, linkId);
    if (body.path !== undefined && body.path !== link.path) {
      // The file or folder was renamed or moved: the address stays, the path follows.
      const problem = publicPathProblem(body.path);
      if (problem) throw new HttpError(400, problem);
      if (this.store.get("SELECT 1 AS x FROM public_links WHERE userId=? AND path=?", userId, body.path as string)) throw new HttpError(409, "That path already has a world-readable link.");
      this.store.run("UPDATE public_links SET path=?, updatedAt=? WHERE id=?", body.path as string, now(), link.id);
      link.path = body.path as string;
    }
    const pending: string[] = [];
    const upsert = body.upsert ?? [];
    const remove = body.remove ?? [];
    if (!Array.isArray(upsert) || !Array.isArray(remove)) throw new HttpError(400, "upsert and remove are lists.");
    if (upsert.length + remove.length > MAX_PUBLIC_BATCH) throw new HttpError(413, `Send up to ${MAX_PUBLIC_BATCH.toLocaleString()} changes at a time.`);
    const rows: (EntryRow & { rel: string })[] = [];
    for (const raw of upsert as PublicEntryInput[]) {
      if (!raw || typeof raw !== "object") throw new HttpError(400, "Each entry is an object.");
      const rel = raw.rel;
      if (link.kind === "file" ? rel !== "" : publicPathProblem(rel) !== null) throw new HttpError(400, link.kind === "file" ? 'A file link has one entry, rel "".' : `Invalid path in folder: ${String(rel).slice(0, 80)}`);
      if (typeof raw.digest !== "string" || !raw.digest || raw.digest.length > 128) throw new HttpError(400, "Each entry needs its digest.");
      const sources = [raw.text !== undefined, raw.base64 !== undefined, raw.blob !== undefined].filter(Boolean).length;
      if (sources !== 1) throw new HttpError(400, "Each entry has exactly one of text, base64 or blob.");
      const base = { rel, digest: raw.digest, content: null, blobId: null, blobKey: null, updatedAt: now() };
      if (raw.text !== undefined) {
        if (typeof raw.text !== "string") throw new HttpError(400, "text is a string.");
        const size = encoder.encode(raw.text).length;
        if (size > INLINE_MAX_BYTES) throw new HttpError(413, `Text over ${formatStorage(INLINE_MAX_BYTES)} is sent as a stored file.`);
        rows.push({ ...base, encoding: "text", content: raw.text, size, inlineBytes: size });
      } else if (raw.base64 !== undefined) {
        if (typeof raw.base64 !== "string" || raw.base64.length > MAX_INLINE_CHARS || !BASE64.test(raw.base64)) throw new HttpError(400, `base64 is a small file's bytes (up to ${formatStorage(INLINE_MAX_BYTES)}).`);
        const size = Math.floor(raw.base64.length * 3 / 4) - (raw.base64.endsWith("==") ? 2 : raw.base64.endsWith("=") ? 1 : 0);
        rows.push({ ...base, encoding: "base64", content: raw.base64, size, inlineBytes: raw.base64.length });
      } else {
        const blob = this.store.get<{ size: number }>("SELECT size FROM blobs WHERE userId=? AND id=? AND complete=1", userId, String((raw.blob as { id?: unknown })?.id ?? ""));
        // Not on the account yet (still uploading, or someone else's id): the device sends it again after its next sync.
        if (!blob) { pending.push(rel); continue; }
        const problem = blobRefProblem({ id: raw.blob!.id, size: blob.size, key: raw.blob!.key });
        if (problem) throw new HttpError(400, problem);
        // The bytes are already counted as a stored file; only its key is new here.
        rows.push({ ...base, encoding: "blob", blobId: raw.blob!.id, blobKey: raw.blob!.key, size: blob.size, inlineBytes: 0 });
      }
    }
    for (const rel of remove) if (typeof rel !== "string") throw new HttpError(400, "remove lists paths.");
    const before = new Map(this.store.all<{ rel: string; inlineBytes: number }>("SELECT rel,inlineBytes FROM public_entries WHERE linkId=?", link.id).map((row) => [row.rel, row.inlineBytes]));
    let delta = 0;
    let count = before.size;
    for (const rel of remove as string[]) if (before.has(rel)) { delta -= before.get(rel)!; count--; before.delete(rel); }
    for (const row of rows) { delta += row.inlineBytes - (before.get(row.rel) ?? 0); if (!before.has(row.rel)) count++; before.set(row.rel, row.inlineBytes); }
    if (count > MAX_PUBLIC_ENTRIES) throw new HttpError(413, `A world-readable folder may hold up to ${MAX_PUBLIC_ENTRIES.toLocaleString()} files.`);
    if (delta > 0) { const used = this.blobs.used(userId); this.blobs.room(userId, used, used + delta); }
    this.store.db.transaction(() => {
      for (const rel of remove as string[]) this.store.run("DELETE FROM public_entries WHERE linkId=? AND rel=?", link.id, rel);
      for (const row of rows) {
        this.store.run("INSERT OR REPLACE INTO public_entries (linkId,rel,size,digest,encoding,content,blobId,blobKey,inlineBytes,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)",
          link.id, row.rel, row.size, row.digest, row.encoding, row.content, row.blobId, row.blobKey, row.inlineBytes, row.updatedAt);
      }
      this.store.run("UPDATE public_links SET updatedAt=? WHERE id=?", now(), link.id);
    }).immediate();
    return { ...this.summary(this.owned(userId, link.id)), pending };
  }

  remove(userId: string, linkId: string) {
    const link = this.owned(userId, linkId);
    this.store.run("DELETE FROM public_links WHERE id=?", link.id);
    return { ok: true, usedBytes: this.blobs.used(userId) };
  }

  /* ---------------------------------------------------------------- reading --- */

  link(linkId: string): LinkRow | null {
    return /^[A-Za-z0-9_-]{16}$/.test(linkId) ? this.store.get<LinkRow>("SELECT * FROM public_links WHERE id=?", linkId) : null;
  }

  entry(linkId: string, rel: string): EntryRow | null {
    return this.store.get<EntryRow>("SELECT * FROM public_entries WHERE linkId=? AND rel=?", linkId, rel);
  }

  listing(linkId: string, prefix: string) {
    const like = prefix ? `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}/%` : "%";
    return this.store.all<{ rel: string; size: number; updatedAt: string }>(
      "SELECT rel,size,updatedAt FROM public_entries WHERE linkId=? AND rel LIKE ? ESCAPE '\\' ORDER BY rel", linkId, like);
  }

  /** The plaintext bytes [start, end) of a stored file whose key the owner made public. */
  async *blobBytes(userId: string, entry: EntryRow, start = 0, end = entry.size): AsyncGenerator<Uint8Array> {
    const complete = this.store.get<{ complete: number; size: number }>("SELECT complete,size FROM blobs WHERE userId=? AND id=?", userId, entry.blobId!);
    if (!complete?.complete || complete.size !== entry.size) throw new HttpError(404, "This file is still being uploaded. Try again in a minute.");
    const ref: BlobRef = { id: entry.blobId!, size: entry.size, key: entry.blobKey! };
    for (let n = Math.floor(start / CHUNK_BYTES); n < chunkCount(entry.size) && n * CHUNK_BYTES < end; n++) {
      const file = await this.blobs.chunkOrRestore(userId, ref.id, n);
      const plain = await decryptChunk(ref, n, new Uint8Array(await Bun.file(file).arrayBuffer()));
      const from = Math.max(0, start - n * CHUNK_BYTES);
      const to = Math.min(plain.length, end - n * CHUNK_BYTES);
      yield plain.subarray(from, to);
    }
  }
}

/* ------------------------------------------------------------------- API --- */

export function createPublicApi(files: PublicFiles, accounts: Accounts) {
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/v1\/public(?:\/([A-Za-z0-9_-]+))?$/);
    if (!match) return null;
    const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    try {
      const origin = request.headers.get("origin");
      if ((origin && origin !== accounts.origin) || request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "Cross-origin API requests are not allowed.");
      const authorization = request.headers.get("authorization");
      const token = authorization ? /^Bearer (\S+)$/i.exec(authorization)?.[1] : accounts.token(request);
      const user = token ? accounts.authenticate(token) : null;
      if (!user) throw new HttpError(401, "Sign in to make files world readable.");
      if (!authorization && request.method !== "GET" && !origin) throw new HttpError(403, "Browser writes require a same-origin Origin header.");
      const body = async () => { try { return await request.json() as Record<string, unknown>; } catch { throw new HttpError(400, "Send JSON."); } };
      const linkId = match[1];
      if (!linkId) {
        if (request.method === "GET") return reply(files.list(user.id));
        if (request.method === "POST") { const input = await body(); return reply(files.open(user.id, input.path, input.kind, input.origin ?? "workspace")); }
        throw new HttpError(405, "Method not allowed.");
      }
      if (request.method === "GET") return reply(files.get(user.id, linkId));
      if (request.method === "PATCH") return reply(files.patch(user.id, linkId, await body()));
      if (request.method === "DELETE") return reply(files.remove(user.id, linkId));
      throw new HttpError(405, "Method not allowed.");
    } catch (error) {
      if (error instanceof HttpError) return reply({ ok: false, error: error.message, ...error.details }, error.status);
      console.error("readm3 public:", error instanceof Error ? error.message : "Unknown error");
      return reply({ ok: false, error: "Unable to change world-readable files right now." }, 500);
    }
  };
}

/* ----------------------------------------------------------------- pages --- */

const segments = (rel: string) => rel ? rel.split("/").map(encodeURIComponent).join("/") : "";
const hrefOf = (linkId: string, rel: string) => `/f/${linkId}${rel ? `/${segments(rel)}` : ""}`;
const nameOf = (path: string) => path.split("/").at(-1) || path;
/** Media the browser shows by itself, served as its own type. SVG is not here: it can run script. */
const SAFE_INLINE = new Set(["pdf", "image", "audio", "video"]);
const inlineType = (name: string) => {
  const type = binaryType(name);
  return type && SAFE_INLINE.has(type.kind) && type.mime !== "image/svg+xml" ? type : undefined;
};

const PAGE_CSS = `
body.public { margin: 0; min-height: 100vh; background: radial-gradient(1200px 600px at 10% -10%, #10202b 0%, transparent 60%), var(--page-bg); color: var(--page-fg); font-family: var(--sans); }
.pf { max-width: 980px; margin: 0 auto; padding: 28px 20px 64px; }
.pf-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 22px; }
.pf-brand { color: var(--page-fg); text-decoration: none; font-family: var(--mono); font-weight: 700; letter-spacing: .02em; }
.pf-badge { font-size: 12px; color: var(--page-dim); border: 1px solid var(--page-line); border-radius: 999px; padding: 4px 10px; }
.pf-crumbs { font-size: 14px; color: var(--page-dim); margin: 0 0 6px; overflow-wrap: anywhere; }
.pf-crumbs a { color: var(--page-accent); text-decoration: none; }
.pf-crumbs a:hover { text-decoration: underline; }
.pf h1 { font-size: clamp(22px, 3vw, 30px); margin: 0 0 18px; overflow-wrap: anywhere; }
.pf-card { background: color-mix(in srgb, var(--page-panel) 92%, transparent); border: 1px solid var(--page-line); border-radius: 14px; overflow: hidden; }
.pf-row { display: grid; grid-template-columns: 32px 1fr auto auto; align-items: center; gap: 12px; padding: 11px 16px; border-top: 1px solid var(--page-line); color: var(--page-fg); text-decoration: none; }
.pf-row:first-child { border-top: 0; }
.pf-row:hover { background: color-mix(in srgb, var(--page-accent) 7%, transparent); }
.pf-ico { width: 32px; height: 32px; border-radius: 8px; display: grid; place-items: center; font-size: 12px; font-family: var(--mono); background: var(--page-line); color: var(--page-dim); }
.pf-ico.dir { background: color-mix(in srgb, var(--page-warm) 18%, transparent); color: var(--page-warm); }
.pf-name { overflow-wrap: anywhere; }
.pf-meta { color: var(--page-dim); font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pf-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 16px; }
.pf-btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 10px; border: 1px solid var(--page-line); color: var(--page-fg); text-decoration: none; font-size: 14px; background: var(--page-panel); }
.pf-btn.primary { background: var(--page-accent); color: #04121a; border-color: transparent; font-weight: 600; }
.pf-preview { margin-top: 18px; }
.pf-preview pre.doc { margin: 0; padding: 22px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: none; }
.pf-code { tab-size: 2; }
.pf-code .hljs-comment, .pf-code .hljs-quote { color: #8b98a8; font-style: italic; }
.pf-code .hljs-keyword, .pf-code .hljs-selector-tag, .pf-code .hljs-doctag, .pf-code .hljs-meta { color: #7cc7ff; }
.pf-code .hljs-string, .pf-code .hljs-addition, .pf-code .hljs-regexp { color: #a3edba; }
.pf-code .hljs-number, .pf-code .hljs-literal, .pf-code .hljs-symbol, .pf-code .hljs-attr, .pf-code .hljs-attribute, .pf-code .hljs-variable, .pf-code .hljs-bullet { color: #f5c97a; }
.pf-code .hljs-title, .pf-code .hljs-section, .pf-code .hljs-name, .pf-code .hljs-selector-id, .pf-code .hljs-selector-class { color: #d7b7ff; }
.pf-code .hljs-built_in, .pf-code .hljs-type, .pf-code .hljs-tag, .pf-code .hljs-punctuation { color: #c5d0dc; }
.pf-code .hljs-deletion { color: #ff9a9a; }
.pf-preview img, .pf-preview video { display: block; max-width: 100%; margin: 0 auto; border-radius: 10px; }
.pf-preview audio { width: 100%; }
.pf-preview iframe { width: 100%; height: 80vh; border: 0; border-radius: 10px; background: #fff; }
.pf-note { color: var(--page-dim); font-size: 13px; margin: 12px 0 0; }
.pf-empty { padding: 28px 16px; color: var(--page-dim); text-align: center; }
.pf-foot { margin-top: 28px; color: var(--page-dim); font-size: 13px; }
.pf-foot a { color: var(--page-accent); }
@media (max-width: 560px) { .pf-row { grid-template-columns: 32px 1fr auto; } .pf-row .pf-date { display: none; } }
`;

function page(title: string, main: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · readm3</title>
<meta name="robots" content="noindex">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css">
<style>${PAGE_CSS}</style>
</head>
<body class="public">
<div class="pf">
<header class="pf-top"><a class="pf-brand" href="/">readm3</a><span class="pf-badge" title="The owner chose to make this world readable. Everything else in their account stays end-to-end encrypted.">World readable</span></header>
${main}
<p class="pf-foot">Shared from a readm3 workspace. Files are private and end-to-end encrypted unless their owner makes them world readable. <a href="/viewer">Get 5 GB free</a>.</p>
</div>
</body>
</html>`;
}

const PAGE_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

function htmlResponse(html: string, status = 200) {
  return new Response(html, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=30", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "x-robots-tag": "noindex", "content-security-policy": PAGE_CSP,
  } });
}

const notFound = () => htmlResponse(page("Not found", `<h1>Nothing here</h1><p class="pf-note">This link was never made, or its owner made it private again.</p>`), 404);

function iconFor(name: string) {
  const type = binaryType(name);
  if (type) return type.kind === "image" ? "IMG" : type.kind === "pdf" ? "PDF" : type.kind === "audio" ? "♪" : type.kind === "video" ? "▶" : "DOC";
  const language = languageForName(name);
  return !language || language.id === MARKDOWN ? "M↓" : "{}";
}

function crumbs(link: LinkRow, rel: string) {
  const root = nameOf(link.path);
  const parts = rel ? rel.split("/") : [];
  const links = [`<a href="${hrefOf(link.id, "")}">${escape(root)}</a>`];
  parts.slice(0, -1).forEach((part, i) => links.push(`<a href="${hrefOf(link.id, parts.slice(0, i + 1).join("/"))}">${escape(part)}</a>`));
  return link.kind === "folder" && parts.length ? `<p class="pf-crumbs">${links.join(" / ")}</p>` : "";
}

function renderText(name: string, text: string) {
  const language = languageForName(name);
  if (!binaryType(name) && (!language || language.id === MARKDOWN)) return `<div class="window" data-theme="dark"><pre class="doc">${toHtml(renderMarkdown(text, 96))}</pre></div>`;
  // Code: highlighted the way the viewer shows it. highlight.js escapes the text it marks up.
  const shown = formatForReading(language!.id, text).text;
  return `<div class="window" data-theme="dark"><pre class="doc pf-code">${highlightLines(shown, language!.id).join("\n")}</pre></div>`;
}

async function entryText(files: PublicFiles, link: LinkRow, entry: EntryRow, limit = PREVIEW_BYTES): Promise<string> {
  if (entry.encoding === "text") return entry.content!.length > limit ? entry.content!.slice(0, limit) : entry.content!;
  if (entry.encoding === "base64") return new TextDecoder().decode(fromBase64(entry.content!).subarray(0, limit));
  const parts: Uint8Array[] = [];
  for await (const part of files.blobBytes(link.userId, entry, 0, Math.min(entry.size, limit))) parts.push(part);
  return new TextDecoder().decode(Buffer.concat(parts));
}

async function filePage(files: PublicFiles, link: LinkRow, rel: string, entry: EntryRow, wantsPretty = false) {
  const name = rel ? nameOf(rel) : nameOf(link.path);
  const href = hrefOf(link.id, rel);
  const type = binaryType(name);
  const media = inlineType(name);
  let preview = "";
  let prettyLink = "";
  let prettyNote = "";
  let prettyShown = false;
  if (media?.kind === "image") preview = `<img src="${href}?raw" alt="${escape(name)}">`;
  else if (media?.kind === "video") preview = `<video controls preload="metadata" src="${href}?raw"></video>`;
  else if (media?.kind === "audio") preview = `<audio controls preload="metadata" src="${href}?raw"></audio>`;
  else if (media?.kind === "pdf") preview = `<iframe src="${href}?raw" title="${escape(name)}"></iframe>`;
  else if (!type) {
    try {
      let text = await entryText(files, link, entry);
      // ?pretty: the file formatted, when its whole text is here and it parses. Never the download.
      const language = languageForName(name);
      const formattable = !!language && language.id !== MARKDOWN && canPretty(language.id, name) && entry.size <= PREVIEW_BYTES;
      if (formattable && wantsPretty) {
        try { text = await pretty(text, language!.id, name); prettyShown = true; }
        catch (error) { prettyNote = `<p class="pf-note">${escape(error instanceof Error ? error.message : "Could not format this file.")}</p>`; }
      }
      if (formattable) prettyLink = prettyShown ? `<a class="pf-btn" href="${href}" aria-pressed="true">Original</a>` : `<a class="pf-btn" href="${href}?pretty" rel="nofollow">Pretty</a>`;
      preview = prettyNote + renderText(name, text) + (entry.size > PREVIEW_BYTES ? `<p class="pf-note">Showing the first ${formatStorage(PREVIEW_BYTES)} of ${formatStorage(entry.size)}. Download for the rest.</p>` : "");
    } catch (error) {
      preview = `<p class="pf-note">${escape(error instanceof HttpError ? error.message : "This file cannot be previewed right now.")}</p>`;
    }
  } else preview = `<p class="pf-note">${escape(type.label)} files are not previewed here. Download it to open it.</p>`;
  return htmlResponse(page(name, `${crumbs(link, rel)}<h1>${escape(name)}</h1>
<div class="pf-actions"><a class="pf-btn primary" href="${href}?download">Download · ${formatStorage(entry.size)}</a>${type && !media ? "" : `<a class="pf-btn" href="${href}?raw">Raw</a>`}${prettyLink}</div>
<div class="pf-preview">${preview}</div>`));
}

function folderPage(files: PublicFiles, link: LinkRow, prefix: string) {
  const rows = files.listing(link.id, prefix);
  const strip = prefix ? prefix.length + 1 : 0;
  const folders = new Map<string, { files: number; bytes: number }>();
  const direct: typeof rows = [];
  for (const row of rows) {
    const rest = row.rel.slice(strip);
    const slash = rest.indexOf("/");
    if (slash < 0) { direct.push(row); continue; }
    const name = rest.slice(0, slash);
    const folder = folders.get(name) ?? { files: 0, bytes: 0 };
    folder.files++; folder.bytes += row.size;
    folders.set(name, folder);
  }
  const join = (name: string) => prefix ? `${prefix}/${name}` : name;
  const list = [
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, info]) => `<a class="pf-row" href="${hrefOf(link.id, join(name))}"><span class="pf-ico dir">▤</span><span class="pf-name">${escape(name)}</span><span class="pf-meta">${info.files.toLocaleString()} file${info.files === 1 ? "" : "s"}</span><span class="pf-meta pf-date">${formatStorage(info.bytes)}</span></a>`),
    ...direct.map((row) => { const name = row.rel.slice(strip); return `<a class="pf-row" href="${hrefOf(link.id, row.rel)}"><span class="pf-ico">${escape(iconFor(name))}</span><span class="pf-name">${escape(name)}</span><span class="pf-meta">${formatStorage(row.size)}</span><span class="pf-meta pf-date">${escape(row.updatedAt.slice(0, 10))}</span></a>`; }),
  ];
  const title = prefix ? nameOf(prefix) : nameOf(link.path);
  const readme = direct.find((row) => /^readme(\.md|\.markdown|\.txt)?$/i.test(row.rel.slice(strip)));
  return { title, readme, empty: !list.length, html: `${crumbs(link, prefix)}<h1>${escape(title)}</h1>
<div class="pf-card">${list.length ? list.join("") : `<p class="pf-empty">This folder is empty.</p>`}</div>` };
}

function parseRange(header: string | null, size: number): [number, number] | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  let end = match[1] && match[2] ? Number(match[2]) + 1 : size;
  end = Math.min(end, size);
  if (start >= end) return null;
  return [start, end];
}

async function rawResponse(files: PublicFiles, link: LinkRow, name: string, entry: EntryRow, request: Request, download: boolean) {
  const media = inlineType(name);
  const textual = !binaryType(name);
  const type = media ? media.mime : textual ? "text/plain; charset=utf-8" : "application/octet-stream";
  const disposition = `${download || (!media && !textual) ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`;
  const headers: Record<string, string> = {
    "content-type": type, "content-disposition": disposition, "cache-control": "public, max-age=60", "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex", "referrer-policy": "no-referrer", "accept-ranges": entry.encoding === "blob" ? "bytes" : "none",
    // A file is never a page of readm3.com: no script runs, whatever it contains. A PDF needs the browser's viewer, which sandbox breaks.
    ...(media?.kind === "pdf" ? {} : { "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox" }),
  };
  if (entry.encoding !== "blob") {
    const bytes = entry.encoding === "text" ? encoder.encode(entry.content!) : fromBase64(entry.content!);
    return new Response(bytes, { headers: { ...headers, "content-length": String(bytes.length) } });
  }
  const range = request.method === "GET" ? parseRange(request.headers.get("range"), entry.size) : null;
  const [start, end] = range ?? [0, entry.size];
  const iterator = files.blobBytes(link.userId, entry, start, end);
  // Fail before the status line for a file that is still uploading.
  const first = await iterator.next();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { if (!first.done) controller.enqueue(first.value); if (first.done) controller.close(); },
    async pull(controller) {
      try { const next = await iterator.next(); if (next.done) controller.close(); else controller.enqueue(next.value); }
      catch (error) { controller.error(error); }
    },
  });
  return new Response(request.method === "HEAD" ? null : stream, {
    status: range ? 206 : 200,
    headers: { ...headers, "content-length": String(end - start), ...(range ? { "content-range": `bytes ${start}-${end - 1}/${entry.size}` } : {}) },
  });
}

/** readm3.com/f/<id>[/<path>]: what the owner made world readable, and nothing else. */
export function createPublicPages(files: PublicFiles) {
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/f\/([A-Za-z0-9_-]{16})(?:\/(.*))?$/);
    if (!match) return null;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const link = files.link(match[1]!);
    if (!link) return notFound();
    let rel = "";
    try { rel = (match[2] ?? "").split("/").filter(Boolean).map(decodeURIComponent).join("/"); } catch { return notFound(); }
    if (rel && (link.kind === "file" || publicPathProblem(rel))) return notFound();
    const raw = url.searchParams.has("raw");
    const download = url.searchParams.has("download");
    try {
      const entry = files.entry(link.id, rel);
      if (entry) {
        const name = rel ? nameOf(rel) : nameOf(link.path);
        return raw || download ? await rawResponse(files, link, name, entry, request, download) : await filePage(files, link, rel, entry, url.searchParams.has("pretty"));
      }
      if (link.kind !== "folder" || raw || download) return notFound();
      const folder = folderPage(files, link, rel);
      if (rel && folder.empty) return notFound();
      let readme = "";
      if (folder.readme) {
        const entry = files.entry(link.id, folder.readme.rel);
        if (entry) { try { readme = `<div class="pf-preview">${renderText(folder.readme.rel, await entryText(files, link, entry))}</div>`; } catch { /* A README still uploading is left out. */ } }
      }
      return htmlResponse(page(folder.title, folder.html + readme));
    } catch (error) {
      if (error instanceof HttpError) return htmlResponse(page("Not ready", `<h1>Not ready yet</h1><p class="pf-note">${escape(error.message)}</p>`), error.status);
      console.error("readm3 public page:", error instanceof Error ? error.message : error);
      return htmlResponse(page("Error", `<h1>Something went wrong</h1><p class="pf-note">Try again in a minute.</p>`), 500);
    }
  };
}
