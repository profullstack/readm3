/**
 * World-readable files and folders, the client half (server/public-files.ts is the other).
 *
 * Files are private and end-to-end encrypted by default. "Make world readable" on a file
 * or folder sends a readable copy: text as text, a small PDF or image as base64, and a
 * stored (large) file as its id plus that one file's key, so the server can stream it.
 * Nothing else in the account becomes readable.
 *
 * Browser-safe (Web Crypto only), so the page, the desktop app and the CLI share it: each
 * passes its own `call` for the HTTP request.
 */
import type { BlobRef } from "./blob-store.ts";
import { binaryType } from "./code.ts";

export type PublicKind = "file" | "folder";
/** "workspace" links follow the synced workspace; "upload" links hold files the CLI sent from disk. */
export type PublicOrigin = "workspace" | "upload";
export interface PublicLink { id: string; path: string; kind: PublicKind; origin?: PublicOrigin; url: string; files: number; bytes: number; createdAt: string; updatedAt: string }
export interface PublicEntry { rel: string; digest: string; text?: string; base64?: string; blob?: { id: string; key: string } }
/** A file as the client has it: a workspace document, or a file on disk read by the CLI. */
export interface PublicSource { path: string; source: string; blob?: BlobRef; /** A known fingerprint (the CLI's hash of a large file), used instead of one computed here. */ digest?: string }
export type PublicCall = <T>(path: string, method?: string, body?: unknown) => Promise<T>;

/** Bytes of entries sent per request, under the server's 40 MB body limit. */
const BATCH_BYTES = 12 * 1024 * 1024;
const BATCH_COUNT = 1000;

const digests = new Map<string, { source: string; digest: string }>();
async function sha(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What identifies a file's content: its stored file id, or a hash of its text. Cached per path. */
export async function digestOf(doc: PublicSource): Promise<string> {
  if (doc.digest) return doc.digest;
  if (doc.blob && !doc.source) return `blob:${doc.blob.id}`;
  const known = digests.get(doc.path);
  if (known && known.source === doc.source) return known.digest;
  const digest = `sha:${await sha(doc.source)}`;
  digests.set(doc.path, { source: doc.source, digest });
  return digest;
}

/** The entry that makes one file readable. A PDF or image document's source is already base64. */
export async function entryOf(doc: PublicSource, rel: string): Promise<PublicEntry> {
  const digest = await digestOf(doc);
  if (doc.blob && !doc.source) return { rel, digest, blob: { id: doc.blob.id, key: doc.blob.key } };
  return binaryType(doc.path) ? { rel, digest, base64: doc.source } : { rel, digest, text: doc.source };
}

/** Whether `path` is the link's file, or inside the link's folder. */
export const covers = (link: Pick<PublicLink, "path" | "kind">, path: string) =>
  path === link.path || (link.kind === "folder" && path.startsWith(`${link.path}/`));

/** The link that makes `path` readable: its own, or the nearest folder's. */
export function coveringLink<T extends Pick<PublicLink, "path" | "kind">>(links: T[], path: string): T | undefined {
  return links.filter((link) => covers(link, path)).sort((a, b) => b.path.length - a.path.length)[0];
}

/** The files a link should carry now, keyed by their path inside it ("" for a file link). */
export function wanted(link: Pick<PublicLink, "path" | "kind">, docs: PublicSource[]): Map<string, PublicSource> {
  const out = new Map<string, PublicSource>();
  for (const doc of docs) {
    if (link.kind === "file" ? doc.path === link.path : doc.path.startsWith(`${link.path}/`)) out.set(link.kind === "file" ? "" : doc.path.slice(link.path.length + 1), doc);
  }
  return out;
}

export interface PushResult { link: PublicLink; sent: number; removed: number; pending: string[] }

/**
 * Brings one link up to date with `docs`: sends what is new or changed (by digest) and
 * removes what is gone, in batches. A stored file not yet uploaded comes back `pending`.
 */
export async function push(call: PublicCall, link: Pick<PublicLink, "id" | "path" | "kind">, docs: PublicSource[]): Promise<PushResult> {
  const remote = await call<PublicLink & { entries: { rel: string; digest: string }[] }>(`public/${link.id}`);
  const have = new Map(remote.entries.map((entry) => [entry.rel, entry.digest]));
  const want = wanted(link, docs);
  const remove = [...have.keys()].filter((rel) => !want.has(rel));
  const upsert: PublicEntry[] = [];
  for (const [rel, doc] of want) if (have.get(rel) !== await digestOf(doc)) upsert.push(await entryOf(doc, rel));
  let result: PublicLink = remote;
  const pending: string[] = [];
  let batch: PublicEntry[] = [];
  let bytes = 0;
  let removeLeft = remove;
  const flush = async () => {
    if (!batch.length && !removeLeft.length) return;
    const removing = removeLeft.slice(0, Math.max(0, BATCH_COUNT - batch.length));
    removeLeft = removeLeft.slice(removing.length);
    const answer = await call<PublicLink & { pending?: string[] }>(`public/${link.id}`, "PATCH", { upsert: batch, remove: removing });
    pending.push(...answer.pending ?? []);
    result = answer;
    batch = []; bytes = 0;
  };
  for (const entry of upsert) {
    const size = (entry.text?.length ?? 0) + (entry.base64?.length ?? 0) + 200;
    if (batch.length && (bytes + size > BATCH_BYTES || batch.length >= BATCH_COUNT)) await flush();
    batch.push(entry); bytes += size;
  }
  await flush();
  while (removeLeft.length) await flush();
  return { link: result, sent: upsert.length - pending.length, removed: remove.length, pending };
}

/** Makes a file or folder world readable and sends its files. */
export async function makePublic(call: PublicCall, path: string, kind: PublicKind, docs: PublicSource[], origin: PublicOrigin = "workspace"): Promise<PushResult> {
  const link = await call<PublicLink>("public", "POST", { path, kind, origin });
  return push(call, link, docs);
}

/** Private again: the readable copy, and any key sent with it, are deleted. */
export const makePrivate = (call: PublicCall, linkId: string) => call<{ ok: boolean }>(`public/${linkId}`, "DELETE");
export const listPublic = (call: PublicCall) => call<{ links: PublicLink[] }>("public").then((answer) => answer.links);
