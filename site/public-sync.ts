/**
 * Keeps the account's world-readable links (src/public-files.ts) in step with the
 * workspace: a file edited, added to or removed from a readable folder is sent a few
 * seconds later; a stored file still uploading is sent once sync has finished with it.
 * Everything else stays end-to-end encrypted.
 */
import { request } from "./cloud.ts";
import { coveringLink, listPublic, makePrivate, makePublic, push, type PublicCall, type PublicKind, type PublicLink, type PublicSource } from "../src/public-files.ts";

const call: PublicCall = (path, method = "GET", body) => request(path, method, body);
let links: PublicLink[] = [];
let loaded = false;
let docs: () => PublicSource[] = () => [];
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | undefined;
let again = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export const onChange = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
export const all = () => links;
export const linkAt = (path: string) => links.find((link) => link.path === path);
export const covering = (path: string) => coveringLink(links, path);

/** The signed-in account's links; signed out there are none. */
export async function refresh(source: () => PublicSource[], signedIn: boolean) {
  docs = source;
  if (!signedIn) { links = []; loaded = false; changed(); return; }
  // Uploads from the CLI are not workspace files; the editor leaves them alone.
  try { links = (await listPublic(call)).filter((link) => link.origin !== "upload"); loaded = true; changed(); schedule(1000); }
  catch { /* Offline: the last list stands. */ }
}

/** Sends what changed under every link, a few seconds after the last edit. */
export function schedule(delay = 4000) {
  if (!loaded || !links.length) return;
  clearTimeout(timer);
  timer = setTimeout(() => void run(), delay);
}

async function run() {
  if (running) { again = true; return running; }
  running = (async () => {
    let waiting = false;
    for (const link of [...links]) {
      try {
        const result = await push(call, link, docs());
        Object.assign(link, result.link);
        if (result.pending.length) waiting = true;
      } catch (error) { console.warn("readm3 world readable:", error instanceof Error ? error.message : error); waiting = true; }
    }
    changed();
    // A stored file is sent once its upload is complete; look again in a minute.
    if (waiting) schedule(60_000);
  })().finally(() => { running = undefined; if (again) { again = false; void run(); } });
  return running;
}

export async function publish(path: string, kind: PublicKind) {
  const result = await makePublic(call, path, kind, docs());
  links = [...links.filter((link) => link.id !== result.link.id), result.link].sort((a, b) => a.path.localeCompare(b.path));
  loaded = true;
  changed();
  if (result.pending.length) schedule(60_000);
  return result;
}

export async function unpublish(path: string) {
  const link = linkAt(path);
  if (!link) return;
  await makePrivate(call, link.id);
  links = links.filter((candidate) => candidate.id !== link.id);
  changed();
}

/** A file or folder renamed or moved: its links follow, so their addresses keep working. */
export async function moved(from: string, to: string) {
  for (const link of links) {
    if (link.path !== from && !link.path.startsWith(`${from}/`)) continue;
    const path = to + link.path.slice(from.length);
    try { Object.assign(link, await call<PublicLink>(`public/${link.id}`, "PATCH", { path })); }
    catch (error) { console.warn("readm3 world readable: rename:", error instanceof Error ? error.message : error); }
  }
  changed();
  schedule();
}

/** A file or folder deleted: whatever of it was readable is private again (deleted). */
export async function removed(path: string) {
  for (const link of links.filter((candidate) => candidate.path === path || candidate.path.startsWith(`${path}/`))) {
    try { await makePrivate(call, link.id); links = links.filter((candidate) => candidate.id !== link.id); }
    catch (error) { console.warn("readm3 world readable: remove:", error instanceof Error ? error.message : error); }
  }
  changed();
  schedule();
}
