/**
 * Sync data kept on the c0mpute storage network, three copies of everything.
 *
 * What an account syncs is already end-to-end encrypted on the device. This server was
 * the only place those bytes lived: one disk. Now every stored file, once its last chunk
 * is in, is published to c0mpute private storage (sealed again, to the service's linked
 * storage identity), where the network keeps three self-healing copies on different
 * nodes. The copy on this server's disk becomes a cache: a chunk that is missing here is
 * fetched back from the network and served. The database (workspace snapshots, file
 * history, accounts, and the index of what is stored where) is backed up to the same
 * network once a day, so losing this disk loses nothing.
 *
 *   READM3_C0MPUTE_STORAGE_TOKEN  a c0mpute.com key whose account has a linked storage
 *                                 identity (`c0mpute storage key link`); unset = off
 *
 * c0mpute has no delete for an app-published object yet, so a removed file is erased by
 * dropping its key here: the network copies are ciphertext nobody can open, and the
 * identity's owner can still drop them with `c0mpute storage rm`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Store, now } from "./store.ts";

export const TARGET_COPIES = 3;

/**
 * The database backup is encrypted here before it leaves, with AES-256-GCM under a key
 * only this service holds (READM3_BACKUP_KEY, 32 bytes as base64). Stored files are
 * already AES-256 under keys that never leave the person's devices, but the database is
 * plain to this server, and the network's own sealing wraps its keys with X25519, which
 * a quantum computer would break: a copy recorded today could be opened later. A
 * symmetric 256-bit key does not have that weakness.
 */
const BACKUP_MAGIC = Buffer.from("RM3B1");
export function sealBackup(plain: Uint8Array, key: Uint8Array): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([BACKUP_MAGIC, iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}
export function openBackup(sealed: Uint8Array, key: Uint8Array): Uint8Array {
  const bytes = Buffer.from(sealed);
  if (!bytes.subarray(0, 5).equals(BACKUP_MAGIC)) throw new Error("not a readm3 database backup");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(5, 17));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(17, -16)), decipher.final()]);
}
/** The backup key from its base64 form; undefined unless it is exactly 32 bytes. */
export function backupKey(base64: string | undefined): Uint8Array | undefined {
  const key = base64 ? Buffer.from(base64, "base64") : undefined;
  return key?.byteLength === 32 ? key : undefined;
}
/** One network object holds this much of a file at most (c0mpute's limit is 200 MiB an object). */
export const PACK_BYTES = 160 * 1024 * 1024;
/** c0mpute allows 60 upload sessions an hour for the account; the rest is left for other uses. */
const UPLOADS_PER_HOUR = 40;
const RECHECK_MS = 5 * 60 * 1000;
const BACKUP_MS = 24 * 3600 * 1000;

export const REPLICAS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS blob_replicas (
    userId TEXT NOT NULL, blobId TEXT NOT NULL, part INTEGER NOT NULL,
    firstChunk INTEGER NOT NULL, chunks INTEGER NOT NULL, bytes INTEGER NOT NULL,
    siteId TEXT NOT NULL, key TEXT NOT NULL, ref TEXT NOT NULL,
    copies INTEGER NOT NULL DEFAULT 0, checkedAt TEXT, createdAt TEXT NOT NULL,
    PRIMARY KEY(userId, blobId, part)
  );
  CREATE TABLE IF NOT EXISTS replica_uploads (at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS db_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT, siteId TEXT NOT NULL, key TEXT NOT NULL, ref TEXT NOT NULL,
    bytes INTEGER NOT NULL, copies INTEGER NOT NULL DEFAULT 0, checkedAt TEXT, createdAt TEXT NOT NULL
  );
`;

/** The network, as this module needs it; tests pass a fake. */
export interface ReplicaNetwork {
  put(bytes: Uint8Array, name: string): Promise<{ siteId: string; key: string; ref: string }>;
  get(siteId: string, key: string): Promise<Uint8Array>;
  copies(siteId: string): Promise<number>;
}

/** c0mpute private storage through its sealed-ingest API (the npm client seals and uploads). */
export function c0mputeNetwork(token: string, baseUrl = "https://c0mpute.com", gateway = "https://gateway.c0mpute.com"): ReplicaNetwork {
  const client = () => import("@profullstack/c0mpute-sealed");
  return {
    async put(bytes, name) {
      const { uploadSealed } = await client();
      // Bounded: a gateway that never answers must not hold every later round up.
      const done = await uploadSealed(bytes, { token, baseUrl, fileName: name, contentType: "application/octet-stream", signal: AbortSignal.timeout(15 * 60_000) });
      return { siteId: done.siteId, key: done.key, ref: done.ref };
    },
    async get(siteId, key) {
      const response = await fetch(`${gateway}/s/${siteId}/o`, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`c0mpute read failed (${response.status})`);
      const { openSealed } = await client();
      return (await openSealed(new Uint8Array(await response.arrayBuffer()), key, siteId)).content;
    },
    async copies(siteId) {
      const response = await fetch(`${gateway}/storage/v1/sealed/${siteId}`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`c0mpute status failed (${response.status})`);
      return Number((await response.json() as { copies?: number }).copies) || 0;
    },
  };
}

type Pending = { userId: string; id: string; chunks: number };
type ReplicaRow = { userId: string; blobId: string; part: number; firstChunk: number; chunks: number; bytes: number; siteId: string; key: string; copies: number };

export class Replicas {
  private blockedUntil = 0;
  private running = false;
  constructor(private store: Store, private network: ReplicaNetwork, private dir: string, private database?: string, private key?: Uint8Array) {
    store.db.exec(REPLICAS_SCHEMA);
  }

  private path(userId: string, blobId: string, n: number) { return join(this.dir, userId, blobId, String(n)); }

  /**
   * Uploads in the last hour are counted in the database, not in memory: a restart (every
   * deploy) must not forget them, or the next round overruns the network's hourly limit.
   */
  private allowed(): boolean {
    if (Date.now() < this.blockedUntil) return false;
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    this.store.run("DELETE FROM replica_uploads WHERE at<?", hourAgo);
    return this.store.get<{ count: number }>("SELECT COUNT(*) AS count FROM replica_uploads")!.count < UPLOADS_PER_HOUR;
  }
  private spend() { this.store.run("INSERT INTO replica_uploads (at) VALUES (?)", new Date().toISOString()); }
  /** The network said the hour's uploads are used (another client of the same account, say): nothing more is tried for a while. */
  private refused(error: unknown): boolean {
    if (!/per hour|429|rate/i.test(error instanceof Error ? error.message : String(error))) return false;
    this.blockedUntil = Date.now() + 15 * 60_000;
    return true;
  }

  /** How many network copies each of an account's stored files has: the fewest among its parts, 0 before it is published. */
  copies(userId: string): Map<string, number> {
    const counts = new Map<string, number>();
    const rows = this.store.all<{ blobId: string; total: number; least: number; have: number }>(
      `SELECT r.blobId AS blobId, b.chunks AS total, MIN(r.copies) AS least, SUM(r.chunks) AS have
       FROM blob_replicas r JOIN blobs b ON b.userId=r.userId AND b.id=r.blobId WHERE r.userId=? GROUP BY r.blobId`, userId);
    for (const row of rows) counts.set(row.blobId, row.have >= row.total ? row.least : 0);
    return counts;
  }

  /** A removed file: its keys are dropped, so the network copies can never be opened. */
  forget(userId: string, blobId: string) {
    this.store.run("DELETE FROM blob_replicas WHERE userId=? AND blobId=?", userId, blobId);
  }

  /** Publishes the parts of one complete file that are not on the network yet. */
  private async publish(blob: Pending): Promise<void> {
    const sizes = this.store.all<{ n: number; bytes: number }>("SELECT n,bytes FROM blob_chunks WHERE userId=? AND blobId=? ORDER BY n", blob.userId, blob.id);
    if (sizes.length !== blob.chunks) return;
    const done = this.store.get<{ next: number | null; parts: number }>("SELECT MAX(firstChunk+chunks) AS next, COUNT(*) AS parts FROM blob_replicas WHERE userId=? AND blobId=?", blob.userId, blob.id)!;
    let part = done.parts;
    for (let first = done.next ?? 0; first < sizes.length;) {
      if (!this.allowed()) return;
      let count = 0;
      let bytes = 0;
      while (first + count < sizes.length && (count === 0 || bytes + sizes[first + count]!.bytes <= PACK_BYTES)) bytes += sizes[first + count++]!.bytes;
      const pack = new Uint8Array(bytes);
      let offset = 0;
      for (let n = first; n < first + count; n++) {
        const chunk = readFileSync(this.path(blob.userId, blob.id, n));
        if (chunk.byteLength !== sizes[n]!.bytes) throw new Error(`chunk ${n} of ${blob.id} is not whole on disk`);
        pack.set(chunk, offset);
        offset += chunk.byteLength;
      }
      this.spend();
      const stored = await this.network.put(pack, `readm3-${blob.id}-${part}`);
      // The file may have been removed while this part was uploading: then nothing is recorded.
      if (!this.store.get("SELECT 1 FROM blobs WHERE userId=? AND id=? AND complete=1", blob.userId, blob.id)) return;
      this.store.run("INSERT OR REPLACE INTO blob_replicas (userId,blobId,part,firstChunk,chunks,bytes,siteId,key,ref,copies,createdAt) VALUES (?,?,?,?,?,?,?,?,?,0,?)",
        blob.userId, blob.id, part, first, count, bytes, stored.siteId, stored.key, stored.ref, now());
      first += count;
      part++;
    }
  }

  /**
   * A chunk this disk no longer has, fetched back from the network: the whole part it
   * belongs to is written to disk again. True when the chunk is there afterwards.
   */
  async restore(userId: string, blobId: string, n: number): Promise<boolean> {
    const row = this.store.get<ReplicaRow>("SELECT * FROM blob_replicas WHERE userId=? AND blobId=? AND firstChunk<=? AND firstChunk+chunks>?", userId, blobId, n, n);
    if (!row) return false;
    const sizes = this.store.all<{ n: number; bytes: number }>("SELECT n,bytes FROM blob_chunks WHERE userId=? AND blobId=? AND n>=? AND n<? ORDER BY n", userId, blobId, row.firstChunk, row.firstChunk + row.chunks);
    const pack = await this.network.get(row.siteId, row.key);
    if (pack.byteLength !== row.bytes || sizes.length !== row.chunks) return false;
    mkdirSync(join(this.dir, userId, blobId), { recursive: true });
    let offset = 0;
    for (const { n: index, bytes } of sizes) {
      const file = this.path(userId, blobId, index);
      writeFileSync(`${file}.part`, pack.subarray(offset, offset + bytes));
      renameSync(`${file}.part`, file);
      offset += bytes;
    }
    return existsSync(this.path(userId, blobId, n));
  }

  /** The database as one compressed file on the network, once a day. */
  private async backup(): Promise<void> {
    // No key, no backup: the database never leaves this server under weaker protection.
    if (!this.database || this.database === ":memory:" || !this.key || !this.allowed()) return;
    const last = this.store.get<{ createdAt: string }>("SELECT createdAt FROM db_backups ORDER BY id DESC LIMIT 1");
    if (last && Date.now() - Date.parse(last.createdAt) < BACKUP_MS) return;
    const copy = `${this.database}.backup`;
    rmSync(copy, { force: true });
    try {
      // A consistent copy while the server keeps writing.
      this.store.db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
      const packed = sealBackup(gzipSync(readFileSync(copy)), this.key);
      this.spend();
      const stored = await this.network.put(packed, `readm3-db-${now().slice(0, 10)}.sqlite.gz.aes`);
      this.store.run("INSERT INTO db_backups (siteId,key,ref,bytes,createdAt) VALUES (?,?,?,?,?)", stored.siteId, stored.key, stored.ref, packed.byteLength, now());
      console.log(`readm3 replicas: database backup ${stored.ref} (${packed.byteLength} bytes)`);
    } finally { rmSync(copy, { force: true }); }
  }

  /** Asks the network how many copies each object not yet at three has. */
  private async verify(): Promise<void> {
    const cutoff = new Date(Date.now() - RECHECK_MS).toISOString();
    for (const table of ["blob_replicas", "db_backups"] as const) {
      const rows = this.store.all<{ siteId: string }>(`SELECT siteId FROM ${table} WHERE copies<? AND (checkedAt IS NULL OR checkedAt<?) LIMIT 200`, TARGET_COPIES, cutoff);
      for (const { siteId } of rows) {
        let copies: number | undefined;
        try { copies = await this.network.copies(siteId); } catch { /* The gateway is busy: asked again next round. */ }
        if (copies === undefined) this.store.run(`UPDATE ${table} SET checkedAt=? WHERE siteId=?`, now(), siteId);
        else this.store.run(`UPDATE ${table} SET copies=?, checkedAt=? WHERE siteId=?`, copies, now(), siteId);
      }
    }
  }

  /** One round: publish what is not on the network, back the database up, count copies. Never two at once. */
  async tick(): Promise<{ published: number; waiting: number }> {
    if (this.running) return { published: 0, waiting: 0 };
    this.running = true;
    let published = 0;
    try {
      const pending = () => this.store.all<Pending>(
        `SELECT b.userId AS userId, b.id AS id, b.chunks AS chunks FROM blobs b
         WHERE b.complete=1 AND b.chunks > COALESCE((SELECT SUM(r.chunks) FROM blob_replicas r WHERE r.userId=b.userId AND r.blobId=b.id),0)
         ORDER BY b.createdAt LIMIT 50`);
      // The database first: it holds every workspace, and a backlog of files must not use up the hour's uploads before it.
      try { await this.backup(); } catch (error) { if (!this.refused(error)) console.error("readm3 replicas: database backup:", error instanceof Error ? error.message : error); }
      for (const blob of pending()) {
        if (!this.allowed()) break;
        try { await this.publish(blob); published++; }
        catch (error) {
          // The hour's uploads are used: one line, and the rest wait, not one failure per file.
          if (this.refused(error)) { console.error("readm3 replicas: the network's hourly upload limit is reached; continuing later"); break; }
          console.error(`readm3 replicas: ${blob.id}:`, error instanceof Error ? error.message : error);
        }
      }
      await this.verify();
      const waiting = this.store.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM blobs b WHERE b.complete=1 AND b.chunks > COALESCE((SELECT SUM(r.chunks) FROM blob_replicas r WHERE r.userId=b.userId AND r.blobId=b.id),0)")!.count;
      return { published, waiting };
    } finally { this.running = false; }
  }

  /** Totals for the admin and the logs. */
  summary() {
    const blobs = this.store.get<{ parts: number; bytes: number | null; full: number | null }>("SELECT COUNT(*) AS parts, SUM(bytes) AS bytes, SUM(copies>=?) AS full FROM blob_replicas", TARGET_COPIES)!;
    const backup = this.store.get<{ ref: string; copies: number; createdAt: string }>("SELECT ref,copies,createdAt FROM db_backups ORDER BY id DESC LIMIT 1");
    return { target: TARGET_COPIES, parts: blobs.parts, bytes: blobs.bytes ?? 0, partsAtTarget: blobs.full ?? 0, lastBackup: backup ?? null };
  }
}

/** Whether a chunk file is on this disk at its recorded size. */
export const onDisk = (file: string, bytes: number): boolean => { try { return statSync(file).size === bytes; } catch { return false; } };
