import { afterEach, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.ts";
import { Accounts } from "../accounts.ts";
import { Billing } from "../billing.ts";
import { Blobs, createBlobApi } from "../blobs.ts";
import { createPublicApi, createPublicPages, PublicFiles } from "../public-files.ts";
import { CHUNK_BYTES, encryptChunk, newBlobRef, type BlobRef } from "../../src/blob-store.ts";
import { verifiedAccount } from "./fixtures.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function fixture(freeBytes = 64 * 1024 * 1024) {
  const root = mkdtempSync(join(tmpdir(), "readm3-public-"));
  const store = new Store(join(root, "test.sqlite"));
  const accounts = new Accounts(store.db, "http://localhost", async () => {});
  const billing = new Billing(store, null);
  const blobs = new Blobs(store, billing, { dir: join(root, "blobs"), freeBytes, microsPerGibMonth: 50_000, topups: () => true });
  const blobApi = createBlobApi(blobs, accounts);
  let files!: PublicFiles;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) =>
    await blobApi(request) ?? await createPublicApi(files, accounts)(request) ?? await createPublicPages(files)(request) ?? new Response("Missing", { status: 404 }) });
  const origin = `http://127.0.0.1:${server.port}`;
  accounts.origin = origin;
  files = new PublicFiles(store, blobs, origin);
  cleanup.push(() => { server.stop(true); store.close(); rmSync(root, { recursive: true, force: true }); });
  const alice = await verifiedAccount(store, "pub_alice");
  const bob = await verifiedAccount(store, "pub_bob");
  const api = (path: string, token: string, method = "GET", body?: unknown) =>
    fetch(`${origin}/api/v1/public${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const page = (path: string, init?: RequestInit) => fetch(`${origin}${path}`, init);
  async function putBlob(ref: BlobRef, bytes: Uint8Array, token = alice.token) {
    for (let n = 0, start = 0; ; n++, start += CHUNK_BYTES) {
      const response = await fetch(`${origin}/api/v1/blobs/${ref.id}/${n}?size=${ref.size}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: await encryptChunk(ref, n, bytes.subarray(start, start + CHUNK_BYTES)) as BodyInit });
      expect(response.status).toBe(200);
      if (start + CHUNK_BYTES >= bytes.length) break;
    }
    expect((await fetch(`${origin}/api/v1/blobs/${ref.id}/complete`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  }
  return { store, blobs, files, alice, bob, api, page, putBlob, origin };
}

test("nothing is readable until the owner makes it so, and unticking removes it", async () => {
  const f = await fixture();
  expect((await f.api("", "nope")).status).toBe(401);
  const link = await (await f.api("", f.alice.token, "POST", { path: "notes/plan.md", kind: "file" })).json();
  expect(link.url).toMatch(/\/f\/[A-Za-z0-9_-]{16}$/);
  // Same path, same link.
  expect((await (await f.api("", f.alice.token, "POST", { path: "notes/plan.md", kind: "file" })).json()).id).toBe(link.id);
  // Made but empty: nothing to read yet.
  expect((await f.page(`/f/${link.id}`)).status).toBe(404);
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "", digest: "d1", text: "# Plan\n\nShip <script>it</script>." }] })).status).toBe(200);
  const html = await (await f.page(`/f/${link.id}`)).text();
  expect(html).toContain("plan.md");
  expect(html).toContain("Plan");
  expect(html).not.toContain("<script>it");
  const raw = await f.page(`/f/${link.id}?raw`);
  expect(raw.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(raw.headers.get("content-security-policy")).toContain("sandbox");
  expect(await raw.text()).toContain("<script>it</script>");
  expect((await f.page(`/f/${link.id}?download`)).headers.get("content-disposition")).toContain("attachment");
  // Bob cannot see or change Alice's links.
  expect((await f.api(`/${link.id}`, f.bob.token, "PATCH", { upsert: [] })).status).toBe(404);
  expect((await (await f.api("", f.bob.token)).json()).links).toEqual([]);
  expect((await f.api(`/${link.id}`, f.alice.token, "DELETE")).status).toBe(200);
  expect((await f.page(`/f/${link.id}`)).status).toBe(404);
  expect(f.files.inlineBytes(f.alice.user.id)).toBe(0);
});

test("a code file is highlighted, and Pretty shows it formatted without touching what is downloaded", async () => {
  const f = await fixture();
  const link = await (await f.api("", f.alice.token, "POST", { path: "app", kind: "folder" })).json();
  const manifest = '{"name":"App","note":"</pre><script>alert(1)</script>","icons":[{"src":"a.png"},\n{"src":"b.png"}],\n"big":12345678901234567890}';
  await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [
    { rel: "manifest.webmanifest", digest: "a", text: manifest },
    { rel: "broken.json", digest: "b", text: '{"a": }' },
    { rel: "run.py", digest: "c", text: "print('hi')" },
  ] });
  const shown = await (await f.page(`/f/${link.id}/manifest.webmanifest`)).text();
  // Styled as JSON, and the file's own text can never close the block or run.
  expect(shown).toContain('<pre class="doc pf-code">');
  expect(shown).toContain('<span class="hljs-attr">&quot;name&quot;</span>');
  expect(shown).not.toContain("<script>alert(1)</script>");
  expect(shown).toContain(`href="/f/${link.id}/manifest.webmanifest?pretty"`);
  const formatted = await (await f.page(`/f/${link.id}/manifest.webmanifest?pretty`)).text();
  expect(formatted).toContain('\n  <span class="hljs-attr">&quot;name&quot;</span>');
  expect(formatted).toContain("12345678901234567890");
  expect(formatted).toContain(">Original</a>");
  expect(formatted).not.toContain("<script>alert(1)</script>");
  // Raw and download stay byte for byte.
  expect(await (await f.page(`/f/${link.id}/manifest.webmanifest?raw`)).text()).toBe(manifest);
  // A file that does not parse says so and is shown as it is; a language with no formatter has no button.
  const broken = await (await f.page(`/f/${link.id}/broken.json?pretty`)).text();
  expect(broken).toContain("Could not format this file");
  expect(broken).toContain("pf-code");
  expect(await (await f.page(`/f/${link.id}/run.py`)).text()).not.toContain("?pretty");
});

test("a folder lists its files and subfolders, renders its README, and refuses paths outside it", async () => {
  const f = await fixture();
  const link = await (await f.api("", f.alice.token, "POST", { path: "site", kind: "folder" })).json();
  const patched = await (await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [
    { rel: "README.md", digest: "a", text: "# Hello folder" },
    { rel: "docs/one.md", digest: "b", text: "one" },
    { rel: "docs/deep/two.ts", digest: "c", text: "export const two = 2;" },
    { rel: "logo.png", digest: "d", base64: btoa("\x89PNG fake") },
  ] })).json();
  expect(patched.files).toBe(4);
  const root = await (await f.page(`/f/${link.id}`)).text();
  expect(root).toContain(`/f/${link.id}/docs`);
  expect(root).toContain("Hello folder");
  const docs = await (await f.page(`/f/${link.id}/docs`)).text();
  expect(docs).toContain("one.md");
  expect(docs).toContain(`/f/${link.id}/docs/deep`);
  expect(await (await f.page(`/f/${link.id}/docs/deep/two.ts?raw`)).text()).toBe("export const two = 2;");
  const png = await f.page(`/f/${link.id}/logo.png?raw`);
  expect(png.headers.get("content-type")).toBe("image/png");
  expect((await f.page(`/f/${link.id}/nope`)).status).toBe(404);
  expect((await f.page(`/f/${link.id}/docs/..%2F..%2Fx`)).status).toBe(404);
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "../escape", digest: "x", text: "no" }] })).status).toBe(400);
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { remove: ["docs/one.md"] })).status).toBe(200);
  expect((await f.page(`/f/${link.id}/docs/one.md`)).status).toBe(404);
  expect((await (await f.api(`/${link.id}`, f.alice.token)).json()).entries.map((e: { rel: string }) => e.rel)).toEqual(["README.md", "docs/deep/two.ts", "logo.png"]);
});

test("a stored file is served by decrypting its chunks with the one key the owner published, ranges included", async () => {
  const f = await fixture();
  const bytes = new Uint8Array(CHUNK_BYTES + 5000).map((_, i) => i % 251);
  const ref = newBlobRef(bytes.length);
  const link = await (await f.api("", f.alice.token, "POST", { path: "big.bin", kind: "file" })).json();
  // Not uploaded yet: refused, so the device retries after sync.
  expect((await (await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "", digest: ref.id, blob: { id: ref.id, key: ref.key } }] })).json()).pending).toEqual([""]);
  expect((await f.page(`/f/${link.id}`)).status).toBe(404);
  await f.putBlob(ref, bytes);
  const used = f.blobs.used(f.alice.user.id);
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "", digest: ref.id, blob: { id: ref.id, key: ref.key } }] })).status).toBe(200);
  // Publishing a stored file's key costs no extra storage.
  expect(f.blobs.used(f.alice.user.id)).toBe(used);
  const whole = new Uint8Array(await (await f.page(`/f/${link.id}?download`)).arrayBuffer());
  expect(whole.length).toBe(bytes.length);
  expect(Buffer.compare(Buffer.from(whole), Buffer.from(bytes))).toBe(0);
  const part = await f.page(`/f/${link.id}?raw`, { headers: { range: `bytes=${CHUNK_BYTES - 10}-${CHUNK_BYTES + 9}` } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe(`bytes ${CHUNK_BYTES - 10}-${CHUNK_BYTES + 9}/${bytes.length}`);
  expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([...bytes.subarray(CHUNK_BYTES - 10, CHUNK_BYTES + 10)]);
  // Someone else's blob id cannot be published.
  const bobLink = await (await f.api("", f.bob.token, "POST", { path: "steal", kind: "file" })).json();
  expect((await (await f.api(`/${bobLink.id}`, f.bob.token, "PATCH", { upsert: [{ rel: "", digest: "x", blob: { id: ref.id, key: ref.key } }] })).json()).pending).toEqual([""]);
  expect((await f.page(`/f/${bobLink.id}`)).status).toBe(404);
  // A rename keeps the address.
  const moved = await (await f.api(`/${link.id}`, f.alice.token, "PATCH", { path: "archive/big.bin" })).json();
  expect(moved).toEqual(expect.objectContaining({ id: link.id, path: "archive/big.bin", files: 1 }));
});

test("readable copies count against the free storage, and past it need a balance", async () => {
  const f = await fixture(1000);
  const link = await (await f.api("", f.alice.token, "POST", { path: "a", kind: "folder" })).json();
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "x.md", digest: "1", text: "x".repeat(900) }] })).status).toBe(200);
  expect((await (await f.api("", f.alice.token)).json()).links[0]).toEqual(expect.objectContaining({ files: 1, bytes: 900 }));
  const over = await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "y.md", digest: "2", text: "y".repeat(200) }] });
  expect(over.status).toBe(402);
  // Replacing with something smaller always passes.
  expect((await f.api(`/${link.id}`, f.alice.token, "PATCH", { upsert: [{ rel: "x.md", digest: "3", text: "small" }] })).status).toBe(200);
  expect(f.blobs.used(f.alice.user.id)).toBe(5);
});

test("the CLI makes a folder on disk world readable, updates it without re-sending big files, and takes it back", async () => {
  const f = await fixture(256 * 1024 * 1024);
  const dir = mkdtempSync(join(tmpdir(), "readm3-cli-public-"));
  const folder = join(dir, "site");
  mkdirSync(join(folder, "sub"), { recursive: true });
  writeFileSync(join(folder, "index.md"), "# Site\n");
  writeFileSync(join(folder, "sub", "app.ts"), "export const a = 1;\n");
  const big = new Uint8Array(5 * 1024 * 1024).map((_, i) => (i * 7) % 256);
  writeFileSync(join(folder, "big.bin"), big);
  writeFileSync(join(folder, ".env"), "SECRET=1"); // dotfiles are never sent
  const { storageCommand } = await import("../../src/storage-cli.ts");
  const env = { url: process.env.READM3_URL, token: process.env.READM3_TOKEN, config: process.env.READM3_CONFIG_DIR };
  process.env.READM3_URL = f.origin;
  process.env.READM3_TOKEN = f.alice.token;
  process.env.READM3_CONFIG_DIR = join(dir, "config");
  const blobs = async () => (await (await fetch(`${f.origin}/api/v1/blobs`, { headers: { authorization: `Bearer ${f.alice.token}` } })).json()).blobs;
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await storageCommand(["public", "add", folder])).toBe(true);
    const url = out.join("").trim();
    expect(url).toMatch(/\/f\/[A-Za-z0-9_-]{16}$/);
    expect(await (await fetch(`${url}/index.md?raw`)).text()).toBe("# Site\n");
    expect(await (await fetch(`${url}/sub/app.ts?raw`)).text()).toBe("export const a = 1;\n");
    expect((await fetch(`${url}/.env?raw`)).status).toBe(404);
    const back = new Uint8Array(await (await fetch(`${url}/big.bin?download`)).arrayBuffer());
    expect(Buffer.compare(Buffer.from(back), Buffer.from(big))).toBe(0);
    const before = await blobs();
    expect(before).toEqual([expect.objectContaining({ public: true })]);
    // A stored file a link serves cannot be deleted out from under it.
    expect((await fetch(`${f.origin}/api/v1/blobs/${before[0].id}`, { method: "DELETE", headers: { authorization: `Bearer ${f.alice.token}` } })).status).toBe(409);
    // Edit one file and send again: same link, and the big file is not uploaded again.
    writeFileSync(join(folder, "index.md"), "# Site v2\n");
    out.length = 0;
    await storageCommand(["public", "add", folder]);
    expect(out.join("").trim()).toBe(url);
    expect(await (await fetch(`${url}/index.md?raw`)).text()).toBe("# Site v2\n");
    expect((await blobs()).length).toBe(1);
    // An upload and the editor's own links never overwrite each other.
    expect((await f.api("", f.alice.token, "POST", { path: "site", kind: "folder" })).status).toBe(409);
    out.length = 0;
    await storageCommand(["storage"]);
    expect(out.join("")).toContain("of 256.0 MB free");
    expect(out.join("")).toContain("end-to-end encrypted");
    out.length = 0;
    await storageCommand(["public"]);
    expect(out.join("")).toContain("site/  3 files");
    await storageCommand(["public", "rm", url]);
    expect((await fetch(url)).status).toBe(404);
  } finally {
    process.stdout.write = write;
    process.stderr.write = err;
    for (const [key, value] of [["READM3_URL", env.url], ["READM3_TOKEN", env.token], ["READM3_CONFIG_DIR", env.config]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
});
