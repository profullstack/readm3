import { afterEach, test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Store } from "../store.ts";
import { Accounts } from "../accounts.ts";
import { Billing } from "../billing.ts";
import { Blobs, createBlobApi } from "../blobs.ts";
import { openBackup, Replicas, type ReplicaNetwork } from "../replicas.ts";
import { CHUNK_BYTES, decryptChunk, encryptChunk, newBlobRef, type BlobRef } from "../../src/blob-store.ts";
import { verifiedAccount } from "./fixtures.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

/** The c0mpute network as a map: objects by site id, and how many copies each has reached. */
function fakeNetwork() {
  const objects = new Map<string, { bytes: Uint8Array; key: string; name: string; copies: number }>();
  let next = 0;
  const network: ReplicaNetwork = {
    async put(bytes, name) {
      const siteId = `site${next++}`;
      objects.set(siteId, { bytes: bytes.slice(), key: `key-${siteId}`, name, copies: 1 });
      return { siteId, key: `key-${siteId}`, ref: `c0p1:${siteId}` };
    },
    async get(siteId, key) {
      const object = objects.get(siteId);
      if (!object || object.key !== key) throw new Error("wrong key");
      return object.bytes;
    },
    async copies(siteId) { return objects.get(siteId)?.copies ?? 0; },
  };
  return { network, objects };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "readm3-replicas-"));
  const database = join(root, "test.sqlite");
  const store = new Store(database);
  const accounts = new Accounts(store.db, "http://localhost", async () => {});
  const blobs = new Blobs(store, new Billing(store, null), { dir: join(root, "blobs"), freeBytes: 64 * 1024 * 1024 });
  const { network, objects } = fakeNetwork();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const replicas = new Replicas(store, network, blobs.dir, database, key);
  blobs.replicas = replicas;
  const api = createBlobApi(blobs, accounts);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => await api(request) || new Response("Missing", { status: 404 }) });
  cleanup.push(() => { server.stop(true); store.close(); rmSync(root, { recursive: true, force: true }); });
  const alice = await verifiedAccount(store, "replica_alice");
  const base = `http://127.0.0.1:${server.port}/api/v1/blobs`;
  accounts.origin = new URL(base).origin;
  const call = (path: string, method = "GET", body?: BodyInit) => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${alice.token}` }, body });
  async function put(ref: BlobRef, bytes: Uint8Array) {
    for (let n = 0, start = 0; start < bytes.length; n++, start += CHUNK_BYTES)
      expect((await call(`/${ref.id}/${n}?size=${ref.size}`, "PUT", await encryptChunk(ref, n, bytes.subarray(start, start + CHUNK_BYTES)) as BodyInit)).ok).toBe(true);
    expect((await call(`/${ref.id}/complete`, "POST")).ok).toBe(true);
  }
  return { root, store, blobs, replicas, objects, alice, call, put, key, network, database };
}

test("a complete stored file is published to the network, and its copies are counted up to three", async () => {
  const f = await fixture();
  const bytes = new Uint8Array(CHUNK_BYTES + 999).map((_, i) => i % 249);
  const ref = newBlobRef(bytes.length);
  await f.put(ref, bytes);
  // Not on the network until a round has run.
  let account = await (await f.call("")).json() as { copiesTarget: number; blobs: { id: string; copies: number }[] };
  expect(account.copiesTarget).toBe(3);
  expect(account.blobs[0]!.copies).toBe(0);
  expect((await f.replicas.tick()).published).toBe(1);
  // Both chunks went up as one object, and the first count is what the network says: one copy so far.
  expect(f.objects.size).toBe(2); // the file, and the day's database backup
  account = await (await f.call("")).json();
  expect(account.blobs[0]!.copies).toBe(1);
  // The network heals to three; the next count (after the recheck interval) sees it.
  for (const object of f.objects.values()) object.copies = 3;
  f.store.run("UPDATE blob_replicas SET checkedAt=NULL");
  await f.replicas.tick();
  account = await (await f.call("")).json();
  expect(account.blobs[0]!.copies).toBe(3);
  expect(f.replicas.summary().partsAtTarget).toBe(1);
  // Nothing is published twice.
  expect((await f.replicas.tick()).published).toBe(0);
  expect(f.objects.size).toBe(2);
});

test("a chunk this disk lost is fetched back from the network and served", async () => {
  const f = await fixture();
  const bytes = new Uint8Array(CHUNK_BYTES + 4321).map((_, i) => (i * 7) % 251);
  const ref = newBlobRef(bytes.length);
  await f.put(ref, bytes);
  await f.replicas.tick();
  // The disk is gone: every chunk file of the account.
  rmSync(join(f.blobs.dir, f.alice.user.id), { recursive: true, force: true });
  const second = await f.call(`/${ref.id}/1`);
  expect(second.status).toBe(200);
  expect(await decryptChunk(ref, 1, new Uint8Array(await second.arrayBuffer()))).toEqual(bytes.subarray(CHUNK_BYTES));
  // The whole part came back, so the first chunk is on disk again too.
  expect(existsSync(join(f.blobs.dir, f.alice.user.id, ref.id, "0"))).toBe(true);
  const first = await f.call(`/${ref.id}/0`);
  expect(await decryptChunk(ref, 0, new Uint8Array(await first.arrayBuffer()))).toEqual(bytes.subarray(0, CHUNK_BYTES));
});

test("a file never published is still a plain 404 when its chunk is missing, and a removed file's keys are dropped", async () => {
  const f = await fixture();
  const bytes = new Uint8Array(2048).fill(7);
  const ref = newBlobRef(bytes.length);
  await f.put(ref, bytes);
  rmSync(join(f.blobs.dir, f.alice.user.id), { recursive: true, force: true });
  expect((await f.call(`/${ref.id}/0`)).status).toBe(404);
  const kept = newBlobRef(bytes.length);
  await f.put(kept, bytes);
  await f.replicas.tick();
  expect(f.store.all("SELECT 1 FROM blob_replicas WHERE blobId=?", kept.id).length).toBe(1);
  expect((await f.call(`/${kept.id}`, "DELETE")).ok).toBe(true);
  expect(f.store.all("SELECT 1 FROM blob_replicas WHERE blobId=?", kept.id).length).toBe(0);
});

test("the database is backed up to the network once a day, as a readable SQLite file", async () => {
  const f = await fixture();
  await f.replicas.tick();
  await f.replicas.tick();
  const backups = [...f.objects.values()].filter((object) => object.name.startsWith("readm3-db-"));
  expect(backups.length).toBe(1);
  // What leaves the server is AES-256-GCM ciphertext: nothing of the database reads in it, and a wrong key opens nothing.
  expect(new TextDecoder().decode(backups[0]!.bytes.subarray(0, 5))).toBe("RM3B1");
  expect(Buffer.from(backups[0]!.bytes).includes("SQLite format 3")).toBe(false);
  expect(() => openBackup(backups[0]!.bytes, new Uint8Array(32))).toThrow();
  expect(new TextDecoder().decode(gunzipSync(openBackup(backups[0]!.bytes, f.key)).subarray(0, 15))).toBe("SQLite format 3");
  expect(f.replicas.summary().lastBackup?.ref).toStartWith("c0p1:");
  expect(existsSync(join(f.root, "test.sqlite.backup"))).toBe(false);
  // Without a key the database is not sent at all.
  const keyless = new Replicas(f.store, f.network, f.blobs.dir, f.database);
  f.store.run("DELETE FROM db_backups");
  await keyless.tick();
  expect([...f.objects.values()].filter((object) => object.name.startsWith("readm3-db-")).length).toBe(1);
});
