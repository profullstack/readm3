/**
 * Storage and world-readable files from the terminal.
 *
 *   readm3 storage                      what the account stores against its 5 GB free
 *   readm3 public [list]                the account's world-readable links
 *   readm3 public add PATH [--as NAME]  make a file or folder on disk world readable
 *   readm3 public rm ID|URL|NAME        private again (the readable copy is deleted)
 *
 * Synced files are end-to-end encrypted and readable by nobody else. `public add` is the
 * one way the CLI makes something readable: it sends a copy of PATH, and sending it again
 * updates the same link (only what changed goes up).
 */
import { closeSync, createReadStream, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve, sep } from "node:path";
import { CHUNK_BYTES, chunkCount, encryptChunk, formatStorage, INLINE_MAX_BYTES, MAX_BLOB_BYTES, newBlobRef } from "./blob-store.ts";
import { binaryType, looksBinary } from "./code.ts";
import { cloudConfig, cloudRequest } from "./cloud-client.ts";
import { freshToken } from "./account.ts";
import { listPublic, makePrivate, makePublic, type PublicCall, type PublicSource } from "./public-files.ts";
import { describeSensitive, scanSensitive } from "./sensitive.ts";

export const STORAGE_USAGE = `Storage and world-readable files
  readm3 storage [--json]                 Storage used against your 5 GB free (c0mpute
                                          storage network, end-to-end encrypted)
  readm3 public [list] [--json]           Your world-readable links
  readm3 public add PATH [--as NAME] [--force]
                                          Make a file or folder world readable; prints the
                                          link. Run it again to update the same link
  readm3 public rm ID|URL|NAME            Private again: the readable copy is deleted

Everything you sync is private and end-to-end encrypted by default. Only what you
make world readable (here, or with the ⋯ menu in readm3.com/files) can be read by
others. Past 5 GB, storage is pay as you go from your balance.
`;

const call: PublicCall = (path, method = "GET", body) => cloudRequest(path, method, body);
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", "coverage", "__pycache__"]);
/** Files one `public add` of a folder sends, like the server's limit. */
const MAX_FILES = 20_000;

interface StorageAccount { usedBytes: number; freeBytes: number; microsPerGibMonth: number; balanceMicros: number; exempt?: boolean; topups: boolean; copiesTarget?: number; publicBytes?: number; blobs: unknown[] }

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) out.push(path);
      if (out.length > MAX_FILES) throw new Error(`A world-readable folder may hold up to ${MAX_FILES.toLocaleString()} files.`);
    }
  };
  visit(root);
  return out;
}

/** Sends a large file as an encrypted stored file; only its key is then made public. */
async function uploadStored(file: string, size: number) {
  const ref = newBlobRef(size);
  const config = cloudConfig();
  const token = await freshToken(config.token);
  if (!token) throw new Error("Sign in first: readm3 login");
  const fd = openSync(file, "r");
  try {
    for (let n = 0; n < chunkCount(size); n++) {
      const plain = Buffer.alloc(Math.min(CHUNK_BYTES, size - n * CHUNK_BYTES));
      readSync(fd, plain, 0, plain.length, n * CHUNK_BYTES);
      const body = await encryptChunk(ref, n, plain);
      const response = await fetch(`${config.api}/blobs/${ref.id}/${n}?size=${size}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: body as BodyInit, redirect: "error" });
      if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error || `Upload failed (${response.status}).`);
      process.stderr.write(`\rreadm3: ${basename(file)} ${Math.round((n + 1) / chunkCount(size) * 100)}%`);
    }
    process.stderr.write("\n");
  } finally { closeSync(fd); }
  await cloudRequest(`blobs/${ref.id}/complete`, "POST", {});
  return ref;
}

const fileHash = (file: string) => new Promise<string>((done, fail) => {
  const hash = createHash("sha256");
  createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("error", fail).on("end", () => done(`file:${hash.digest("hex").slice(0, 32)}`));
});

/**
 * A large file goes up as an encrypted stored file, and only its key is made public. Sent
 * again unchanged (same hash as the link already has), it is not uploaded a second time.
 */
async function stored(file: string, path: string, size: number, have: Map<string, string>): Promise<PublicSource> {
  const digest = await fileHash(file);
  if (have.get(path) === digest) return { path, source: "", digest };
  return { path, source: "", digest, blob: await uploadStored(file, size) };
}

/** A file on disk as the publish code wants it: text, base64, or a stored file. */
async function sourceOf(file: string, path: string, force: boolean, have: Map<string, string>): Promise<PublicSource> {
  const size = statSync(file).size;
  if (size > MAX_BLOB_BYTES) throw new Error(`${file} is larger than ${formatStorage(MAX_BLOB_BYTES)}.`);
  const media = binaryType(file);
  // Base64 grows a file by a third; past what fits inline it goes as a stored file.
  if (size > (media ? Math.floor(INLINE_MAX_BYTES * 3 / 4) : INLINE_MAX_BYTES)) return stored(file, path, size, have);
  const bytes = readFileSync(file);
  if (media) return { path, source: bytes.toString("base64") };
  const text = bytes.toString("utf8");
  if (looksBinary(text.slice(0, 8192))) return stored(file, path, size, have);
  const report = scanSensitive(text);
  for (const line of describeSensitive(report)) process.stderr.write(`readm3: ${relative(process.cwd(), file) || file}: ${line}\n`);
  if (report.level === "secret" && !force) throw new Error(`${file} looks like it holds a secret, and anyone could read it. Remove it, or pass --force.`);
  return { path, source: text };
}

export async function storageCommand(argv: string[]): Promise<boolean> {
  if (argv[0] !== "storage" && argv[0] !== "public") return false;
  const [command, ...rest] = argv;
  if (rest.includes("--help") || rest.includes("-h")) { process.stdout.write(STORAGE_USAGE); return true; }
  const json = rest.includes("--json");
  const force = rest.includes("--force");
  const asAt = rest.indexOf("--as");
  const as = asAt >= 0 ? rest[asAt + 1] : undefined;
  if (asAt >= 0 && (!as || as.startsWith("--"))) throw new Error("--as needs a name.");
  const args = rest.filter((value, i) => !value.startsWith("--") && (asAt < 0 || i !== asAt + 1));

  if (command === "storage") {
    const account = await cloudRequest<StorageAccount>("blobs");
    if (json) { process.stdout.write(JSON.stringify(account, null, 2) + "\n"); return true; }
    const over = Math.max(0, account.usedBytes - account.freeBytes);
    const lines = [
      `Used       ${formatStorage(account.usedBytes)} of ${formatStorage(account.freeBytes)} free${account.publicBytes ? ` (${formatStorage(account.publicBytes)} in world-readable copies)` : ""}`,
      `Where      c0mpute storage network${account.copiesTarget ? `, ${account.copiesTarget} copies of each file` : ""}`,
      "Privacy    end-to-end encrypted; only what you make world readable can be read by others",
      `Price      free up to ${formatStorage(account.freeBytes)}, then $${(account.microsPerGibMonth / 1e6).toFixed(2)} per GB a month${account.exempt ? " (this account is never charged)" : ""}`,
      `Balance    $${(account.balanceMicros / 1e6).toFixed(2)}${over && !account.exempt ? ` · ${formatStorage(over)} over the free tier` : ""}`,
    ];
    process.stdout.write(lines.join("\n") + "\n");
    if (over && account.balanceMicros <= 0 && !account.exempt) process.stdout.write(`\nNew uploads wait until you add funds: ${cloudConfig().url}/checkout?source=cli\n`);
    return true;
  }

  const action = args[0] ?? "list";
  if (action === "list" || action === "ls") {
    const links = await listPublic(call);
    if (json) { process.stdout.write(JSON.stringify(links, null, 2) + "\n"); return true; }
    if (!links.length) { process.stdout.write("Nothing is world readable. Everything you sync is private and end-to-end encrypted.\n"); return true; }
    for (const link of links) process.stdout.write(`${link.id}  ${link.kind === "folder" ? `${link.path}/` : link.path}  ${link.files.toLocaleString()} file${link.files === 1 ? "" : "s"}, ${formatStorage(link.bytes)}${link.origin === "upload" ? "  (from the CLI)" : ""}\n  ${link.url}\n`);
    return true;
  }
  if (action === "add") {
    const target = args[1];
    if (!target) throw new Error("Which file or folder? readm3 public add PATH");
    const root = resolve(target);
    const folder = statSync(root).isDirectory();
    const name = (as ?? basename(root)).replace(/^\/+|\/+$/g, "");
    if (!name || name.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("--as is a name like notes or docs/notes.");
    const files = folder ? walk(root) : [root];
    if (!files.length) throw new Error(`${target} has no files to share.`);
    // What the link already holds, by workspace path, so unchanged large files are not sent again.
    const have = new Map<string, string>();
    const existing = (await listPublic(call)).find((link) => link.path === name);
    if (existing) {
      if (existing.origin !== "upload") throw new Error(`${name} is already world readable from your synced files. Choose another name with --as.`);
      for (const entry of (await call<{ entries: { rel: string; digest: string }[] }>(`public/${existing.id}`)).entries) have.set(entry.rel ? `${name}/${entry.rel}` : name, entry.digest);
    }
    const docs: PublicSource[] = [];
    for (const file of files) docs.push(await sourceOf(file, folder ? `${name}/${relative(root, file).split(sep).join("/")}` : name, force, have));
    const result = await makePublic(call, name, folder ? "folder" : "file", docs, "upload");
    if (json) { process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return true; }
    process.stdout.write(`${result.link.url}\n`);
    process.stderr.write(`readm3: world readable: ${result.link.files.toLocaleString()} file${result.link.files === 1 ? "" : "s"}, ${formatStorage(result.link.bytes)} (${result.sent} sent, ${result.removed} removed${result.pending.length ? `, ${result.pending.length} still uploading` : ""}).\n`);
    return true;
  }
  if (action === "rm" || action === "remove" || action === "private") {
    const wanted = args[1];
    if (!wanted) throw new Error("Which link? readm3 public rm ID|URL|NAME (see readm3 public)");
    const id = wanted.match(/\/f\/([A-Za-z0-9_-]{16})/)?.[1] ?? wanted;
    const links = await listPublic(call);
    const link = links.find((candidate) => candidate.id === id) ?? links.find((candidate) => candidate.path === wanted.replace(/\/+$/, ""));
    if (!link) throw new Error(`No world-readable link matches ${wanted}. See readm3 public.`);
    await makePrivate(call, link.id);
    process.stdout.write(`Private again: ${link.path} (${link.url} no longer opens).\n`);
    return true;
  }
  throw new Error(`Unknown action: readm3 public ${action}. Run readm3 public --help.`);
}
