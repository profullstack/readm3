/**
 * Zip archives, which is what an office document or an e-book is: read on demand, and
 * written back with some files replaced and every other one copied as it was, byte for
 * byte. No dependency: the platform's streams inflate and deflate.
 */

/** The most text one archive may inflate to, so a zip bomb stops early. */
export const MAX_INFLATED = 64 * 1024 * 1024;

export interface ZipEntry { name: string; method: number; crc: number; size: number; rawSize: number; offset: number; flags: number }

export function zipEntries(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("not a zip archive");
  const found = new Map<string, ZipEntry>();
  let at = view.getUint32(end + 16, true);
  const count = view.getUint16(end + 10, true);
  for (let n = 0; n < count && at + 46 <= bytes.length && view.getUint32(at, true) === 0x02014b50; n++) {
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    found.set(name, {
      name, flags: view.getUint16(at + 8, true), method: view.getUint16(at + 10, true), crc: view.getUint32(at + 16, true),
      size: view.getUint32(at + 20, true), rawSize: view.getUint32(at + 24, true), offset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return found;
}

/** A file's bytes as they lie in the archive, still packed. */
export function packedBytes(bytes: Uint8Array, entry: ZipEntry): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.offset + 30 > bytes.length || view.getUint32(entry.offset, true) !== 0x04034b50) return undefined;
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  return bytes.subarray(start, start + entry.size);
}

const through = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream, limit = Infinity): Promise<Uint8Array> => {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw new Error("the archive inflates past 64 MB"); }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer());
};

/** A zip archive's files, read on demand as UTF-8 text. */
export class Zip {
  private files: Map<string, ZipEntry>;
  private inflated = 0;
  private bytes: Uint8Array;
  constructor(bytes: Uint8Array) { this.bytes = bytes; this.files = zipEntries(bytes); }

  names(): string[] { return [...this.files.keys()]; }

  async text(name: string): Promise<string | undefined> {
    const entry = this.files.get(name);
    const packed = entry && packedBytes(this.bytes, entry);
    if (!packed) return undefined;
    if (entry.method === 0) return new TextDecoder().decode(packed);
    if (entry.method !== 8) return undefined;
    const raw = await through(packed, new DecompressionStream("deflate-raw"), MAX_INFLATED - this.inflated);
    this.inflated += raw.length;
    return new TextDecoder().decode(raw);
  }
}

let crcTable: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The archive again, in its own order, with these files' text replaced; null leaves a file out. */
export async function replaceInZip(bytes: Uint8Array, changes: Map<string, string | null>): Promise<Uint8Array> {
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of zipEntries(bytes).values()) {
    const change = changes.get(entry.name);
    if (change === null) continue;
    let { method, crc, rawSize } = entry;
    let data = packedBytes(bytes, entry);
    if (!data) throw new Error(`the archive is damaged at ${entry.name}`);
    if (change !== undefined) {
      const raw = new TextEncoder().encode(change);
      data = await through(raw, new CompressionStream("deflate-raw"));
      method = 8;
      crc = crc32(raw);
      rawSize = raw.length;
    }
    const name = new TextEncoder().encode(entry.name);
    // Version, flags, method, time and date (1980-01-01), checksum, sizes, name length, extra length.
    const shared = new DataView(new ArrayBuffer(26));
    shared.setUint16(0, 20, true);
    shared.setUint16(2, 0x0800, true);
    shared.setUint16(4, method, true);
    shared.setUint16(8, 0x21, true);
    shared.setUint32(10, crc, true);
    shared.setUint32(14, data.length, true);
    shared.setUint32(18, rawSize, true);
    shared.setUint16(22, name.length, true);
    const local = new Uint8Array(30 + name.length + data.length);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true);
    local.set(new Uint8Array(shared.buffer), 4);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const listed = new Uint8Array(46 + name.length);
    const view = new DataView(listed.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    listed.set(new Uint8Array(shared.buffer), 6);
    view.setUint32(42, offset, true);
    listed.set(name, 46);
    locals.push(local);
    central.push(listed);
    offset += local.length;
  }
  const size = central.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, central.length, true);
  view.setUint16(10, central.length, true);
  view.setUint32(12, size, true);
  view.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...locals, ...central, end]) { out.set(part, at); at += part.length; }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const value = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** Text for an XML element or attribute; what XML 1.0 cannot carry is dropped. */
export const encodeEntities = (text: string): string => text
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
  .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
