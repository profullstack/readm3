/**
 * Serves site/dist.
 *
 * Public pages stay static. Account APIs use verified email identities and
 * sessions persisted on the mounted database volume.
 */
import { C0mputeProvider } from "@profullstack/ai-providers";
import { existsSync, readFileSync, statSync } from "node:fs";
import { footerHtml } from "@profullstack/footer";
import { dirname, join, normalize, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Accounts } from "../server/accounts.ts";
import { accountMailer } from "../server/account-mail.ts";
import { HttpError, Store } from "../server/store.ts";
import { PASTE_FILE_MAX_BYTES } from "../server/pastes.ts";
import { createApi } from "../server/api.ts";
import { CHECKOUT_PATH, createCheckoutPage } from "../server/checkout.ts";
import { PRICING_PATH, createPricingPage } from "../server/pricing.ts";
import { ARMS, Billing, c0mputeSummarizer, DEFAULT_MODEL, DEFAULT_TTS_MODEL, DEFAULT_VOICE, elevenlabsSpeaker, FREE_DOCUMENTS_PER_WEEK, FREE_QUESTIONS_PER_DAY, TTS_DAILY_CHARS, TTS_MICROS_PER_CHAR, type Speak, type Summarize } from "../server/billing.ts";
import { Payments, paymentOptions, type PaymentOptions } from "../server/payments.ts";
import { CoinPay } from "../server/coinpay.ts";
import { applyPass } from "../server/pass.ts";
import { createOAuth } from "../server/oauth.ts";
import { createSyncApi } from "../server/sync-api.ts";
import { Blobs, createBlobApi } from "../server/blobs.ts";
import { createPublicApi, createPublicPages, PublicFiles } from "../server/public-files.ts";
import { backupKey, c0mputeNetwork, Replicas } from "../server/replicas.ts";
import { FileHistory, createFileHistoryApi } from "../server/file-history.ts";
import { createCrawlGate, type CrawlGate } from "../server/crawl-gate.ts";
import { createReadGate, type ReadGate } from "../server/read-gate.ts";
import { handleMcp } from "../server/read-mcp.ts";

const dist = join(dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.env.PORT ?? 3000);

if (!existsSync(join(dist, "index.html"))) {
  console.error(`no build at ${dist}; run "bun run site:build" first`);
  process.exit(1);
}

/** A request path to a file inside dist, or null if it escapes or is missing. */
function resolve(pathname: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  const clean = normalize(decoded).replace(/^(\.\.[/\\])+/, "");
  const candidate = join(dist, clean);
  if (candidate !== dist && !candidate.startsWith(dist + sep)) return null;

  for (const target of [candidate, join(candidate, "index.html"), `${candidate}.html`]) {
    if (existsSync(target) && statSync(target).isFile()) return target;
  }
  return null;
}

/*
 * The pit.world global footer (site name, search, ring, publish), appended as
 * the last thing in <body> of every site page. Fetched from pit.world with a 3s
 * timeout and cached an hour at module level; a failed refresh keeps serving the
 * last good copy, and with no copy the page is served unchanged.
 */
const PIT_FOOTER_URL = "https://pit.world/snippets/footer.html?site=readm3.com";
const PIT_FOOTER_TTL = 60 * 60 * 1000;
const pitFooter = { html: "", fetchedAt: 0, inflight: null as Promise<void> | null };

function refreshPitFooter(): Promise<void> {
  pitFooter.inflight ??= fetch(PIT_FOOTER_URL, { signal: AbortSignal.timeout(3000) })
    .then(async (res) => {
      const text = res.ok ? await res.text() : "";
      if (!text.includes("data-pit-footer")) throw new Error(`pit footer: HTTP ${res.status}`);
      pitFooter.html = text;
      pitFooter.fetchedAt = Date.now();
    })
    .catch(() => { pitFooter.fetchedAt = Date.now() - PIT_FOOTER_TTL + 60_000; }) // retry in a minute
    .finally(() => { pitFooter.inflight = null; });
  return pitFooter.inflight;
}

async function pitFooterHtml(): Promise<string> {
  if (!pitFooter.html) await refreshPitFooter();
  else if (Date.now() - pitFooter.fetchedAt > PIT_FOOTER_TTL) void refreshPitFooter();
  return pitFooter.html;
}

/*
 * The shared Profullstack footer (@profullstack/footer). site/build.ts bakes it
 * into each page and writes its options to dist/pfs-footer.json; here the baked
 * copy is swapped for one rendered from the package's @latest template (cached
 * an hour inside the package). Any failure keeps the baked copy.
 */
const footerOptionsFile = join(dist, "pfs-footer.json");
const footerOptions = existsSync(footerOptionsFile)
  ? (JSON.parse(readFileSync(footerOptionsFile, "utf8")) as Parameters<typeof footerHtml>[0])
  : null;
const BAKED_FOOTER = /<footer class="pfs-footer"[\s\S]*?<\/footer>/;

async function latestPfsFooter(html: string): Promise<string> {
  if (!footerOptions || !BAKED_FOOTER.test(html)) return html;
  try {
    const footer = await footerHtml(footerOptions);
    return html.replace(BAKED_FOOTER, () => footer);
  } catch {
    return html;
  }
}

async function pageBody(file: string, withPitFooter: boolean): Promise<{ body: BodyInit; type?: string }> {
  // The curl installer reads as text in a browser instead of downloading.
  if (file.endsWith(".sh")) return { body: Bun.file(file), type: "text/plain; charset=utf-8" };
  if (!withPitFooter || !file.endsWith(".html")) return { body: Bun.file(file) };
  const footer = await pitFooterHtml();
  const html = await latestPfsFooter(await Bun.file(file).text());
  const at = html.lastIndexOf("</body>");
  if (!footer || at < 0 || html.includes("data-pit-footer")) return { body: html, type: "text/html; charset=utf-8" };
  return { body: html.slice(0, at) + footer + html.slice(at), type: "text/html; charset=utf-8" };
}

function cacheFor(path: string): string {
  if (path.endsWith("viewer-sw.js") || path.endsWith(".webmanifest") || path.endsWith("/install.sh")) return "no-cache";
  if (/\/viewer-assets\/[^/]+-[a-z0-9]{8,12}\./.test(path)) return "public, max-age=31536000, immutable";
  if (path.endsWith(".html")) return "public, max-age=0, must-revalidate";
  return "public, max-age=300";
}

/** The most any request but a file paste may send. */
const MAX_REQUEST_BODY = 40 * 1024 * 1024;

/**
 * The request, held to `max` bytes of body: refused outright when it says it is larger,
 * and cut off with a 413 when a body sent without a length runs past it.
 */
function limitBody(request: Request, max: number): Request | Response {
  if (Number(request.headers.get("content-length")) > max)
    return Response.json({ error: "Request too large." }, { status: 413, headers: { "cache-control": "no-store" } });
  if (!request.body || request.headers.get("content-length")) return request;
  let size = 0;
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.length;
      if (size > max) controller.error(new HttpError(413, "Request too large."));
      else controller.enqueue(chunk);
    },
  }));
  return new Request(request, { body, duplex: "half" } as RequestInit);
}

export function serveSite(options: { accounts?: Accounts; coinpay?: ConstructorParameters<typeof CoinPay>[2]; port?: number; hostname?: string; summarize?: Summarize | null; speak?: Speak | null; payments?: PaymentOptions; blobDir?: string; crawlGate?: CrawlGate | null; readGate?: ReadGate | null } = {}) {
  const listenPort = options.port ?? port;
  const database = process.env.READM3_DB || join(dirname(dist), "..", "data", "readm3.sqlite");
  const accounts = options.accounts ?? new Accounts(
    database,
    process.env.READM3_URL || (process.env.NODE_ENV === "production" ? "https://readm3.com" : `http://127.0.0.1:${listenPort}`),
    accountMailer(),
  );
  const store = new Store(accounts.db);
  // COINPAY_OAUTH_CLIENT_ID/SECRET turn on Sign in with CoinPay; READM3_COINPAY_TRUSTED_CLIENTS lets apps call the API.
  // C0MPUTE_API_KEY turns on AI summaries and answers (C0MPUTE_DISABLED=1 turns them off), with
  // no paid provider behind it.
  // READM3_FREE_SUMMARIES_PER_WEEK is the free document allowance (default 10);
  // READM3_FREE_QUESTIONS_PER_DAY the free Ask AI questions per day (default 10).
  // ELEVENLABS_API_KEY turns on Listen (READM3_TTS_VOICE, READM3_TTS_MODEL, READM3_TTS_MICROS_PER_CHAR,
  // READM3_TTS_DAILY_CHARS caps the characters read aloud per day across the server).
  // COINPAY_API_KEY, COINPAY_BUSINESS_ID and COINPAY_WEBHOOK_SECRET open top-ups.
  const summarize = options.summarize !== undefined ? options.summarize
    : process.env.C0MPUTE_API_KEY && !/^(1|true|yes|on)$/i.test(process.env.C0MPUTE_DISABLED ?? "") ? c0mputeSummarizer(new C0mputeProvider({ apiKey: process.env.C0MPUTE_API_KEY })) : null;
  const freePerWeek = Number(process.env.READM3_FREE_SUMMARIES_PER_WEEK ?? FREE_DOCUMENTS_PER_WEEK);
  const voice = process.env.READM3_TTS_VOICE || DEFAULT_VOICE;
  const speak = options.speak !== undefined ? options.speak
    : process.env.ELEVENLABS_API_KEY ? elevenlabsSpeaker(process.env.ELEVENLABS_API_KEY, voice, process.env.READM3_TTS_MODEL || DEFAULT_TTS_MODEL) : null;
  const setting = (name: string, fallback: number) => { const value = Number(process.env[name] ?? fallback); return Number.isFinite(value) && value >= 0 ? value : fallback; };
  const billing = new Billing(store, summarize, DEFAULT_MODEL,
    Number.isFinite(freePerWeek) && freePerWeek >= 0 ? freePerWeek : FREE_DOCUMENTS_PER_WEEK,
    speak, { voice, microsPerChar: setting("READM3_TTS_MICROS_PER_CHAR", TTS_MICROS_PER_CHAR), dailyChars: setting("READM3_TTS_DAILY_CHARS", TTS_DAILY_CHARS) });
  billing.freeQuestionsPerDay = setting("READM3_FREE_QUESTIONS_PER_DAY", FREE_QUESTIONS_PER_DAY);
  const paymentConfig = options.payments ?? paymentOptions();
  const payments = new Payments(store, billing, paymentConfig);
  // readm3.com/checkout: the Add funds page, inside the site page built for it (site/build.ts).
  let payOrigin: string | undefined;
  try { payOrigin = paymentConfig.url ? new URL(paymentConfig.url).origin : undefined; } catch { payOrigin = undefined; }
  const checkoutPage = createCheckoutPage(store, { billing, payments }, accounts.origin, {
    shell: async () => {
      const frame = join(dist, "checkout", "index.html");
      const { body } = await pageBody(frame, true);
      return typeof body === "string" ? body : Bun.file(frame).text();
    },
    payOrigin,
  });
  const coinpay = new CoinPay(store, accounts, options.coinpay);
  // Profullstack Pass: the smallest top-up pack, once per pass (server/pass.ts).
  coinpay.onPass = (userId, sub, pass) => {
    if (applyPass(store, billing, userId, sub, pass)) console.log(`[coinpay] Profullstack Pass credit granted to ${userId}`);
  };
  // File pastes (server/pastes.ts) live beside the database too; READM3_PASTE_STORAGE_BYTES
  // is what they may take together (10 GB by default) before new ones are refused.
  const api = createApi(store, accounts.origin, coinpay, { billing, payments }, {
    dir: process.env.READM3_PASTE_DIR ?? (database === ":memory:" ? undefined : join(dirname(database), "pastes")),
    storageBytes: Number(process.env.READM3_PASTE_STORAGE_BYTES) || undefined,
  });
  const syncApi = createSyncApi(store, accounts);
  // Stored files (server/blobs.ts) live beside the database on the same volume. The free
  // allowance and the pay-as-you-go price can be changed without a release.
  const blobs = new Blobs(store, billing, {
    dir: options.blobDir ?? process.env.READM3_BLOB_DIR ?? (database === ":memory:" ? join(tmpdir(), `readm3-blobs-${process.pid}`) : join(dirname(database), "blobs")),
    freeBytes: Number(process.env.READM3_FREE_STORAGE_BYTES) || undefined,
    microsPerGibMonth: Number(process.env.READM3_STORAGE_MICROS_PER_GB_MONTH) || undefined,
    topups: () => payments.enabled,
  });
  // Sync data on the c0mpute storage network, three copies (server/replicas.ts): stored files
  // as they complete, and the database once a day. This disk is then a cache of the files.
  const storageToken = process.env.READM3_C0MPUTE_STORAGE_TOKEN;
  if (storageToken && database !== ":memory:") {
    const replicas = new Replicas(store, c0mputeNetwork(storageToken, process.env.C0MPUTE_URL || undefined, process.env.C0MPUTE_GATEWAY_URL || undefined), blobs.dir, database, backupKey(process.env.READM3_BACKUP_KEY));
    blobs.replicas = replicas;
    const round = () => void replicas.tick().then((done) => { if (done.published) console.log(`readm3 replicas: published ${done.published}, waiting ${done.waiting}`, JSON.stringify(replicas.summary())); })
      .catch((error) => console.error("readm3 replicas:", error instanceof Error ? error.message : error));
    setTimeout(round, 15_000).unref();
    setInterval(round, 60_000).unref();
  }
  const blobApi = createBlobApi(blobs, accounts);
  const publicFiles = new PublicFiles(store, blobs, accounts.origin);
  const publicApi = createPublicApi(publicFiles, accounts);
  const publicPages = createPublicPages(publicFiles);
  const fileHistoryApi = createFileHistoryApi(new FileHistory(store), accounts);
  setInterval(() => { try { blobs.tick(); } catch (error) { console.error("readm3 storage charge:", error instanceof Error ? error.message : error); } }, 3600_000).unref();
  // `readm3 login`: OAuth 2.1 for the CLI (server/oauth.ts).
  const oauth = createOAuth(accounts);
  // Both gates exempt a signed-in browser only when its session verifies.
  const verifySession = (token: string) => {
    try { return store.authenticate(token) ? true : false; } catch { return false; }
  };
  const crawlGate = options.crawlGate !== undefined ? options.crawlGate : createCrawlGate(process.env, verifySession);
  // The document reader's meter: a free allowance, then an x402 pass (server/read-gate.ts).
  const readGate = options.readGate !== undefined ? options.readGate : createReadGate(process.env, verifySession);
  // readm3.com/pricing: what is free and what is sold, read from the objects that charge
  // for it (server/pricing.ts), inside the site page built for it (site/build.ts).
  const pricingPage = createPricingPage({
    payments, billing, blobs, ai: !!summarize, listen: !!speak, multiples: Object.values(ARMS),
    reader: readGate ? { free: readGate.free ?? null, pass: readGate.pass ?? null } : null,
    crawl: crawlGate?.pass ?? null,
  }, {
    shell: async () => {
      const frame = join(dist, "pricing", "index.html");
      const { body } = await pageBody(frame, true);
      return typeof body === "string" ? body : Bun.file(frame).text();
    },
  });
  return Bun.serve({
    port: listenPort,
    hostname: options.hostname ?? "0.0.0.0",
    // A file paste may be 2 GB, streamed to disk (server/api.ts). Every other route is
    // held to 40 MB below, since several of them read their whole body into memory.
    maxRequestBodySize: PASTE_FILE_MAX_BYTES + 1024 * 1024,
    async fetch(incoming, server) {
      const url = new URL(incoming.url);
      const request = url.pathname === "/api/v1/pastes" ? incoming : limitBody(incoming, MAX_REQUEST_BODY);
      if (request instanceof Response) return request;

      // One canonical host. Railway issues a separate edge target and certificate
      // for www, so both hosts really do serve; send www to the apex rather than
      // leaving two origins for the same pages.
      const host = request.headers.get("host") ?? url.host;
      if (host.startsWith("www.")) {
        return Response.redirect(`https://${host.slice(4)}${url.pathname}${url.search}`, 308);
      }

      // Health check for status.profullstack.com: the process serves and the database answers.
      if (url.pathname === "/api/health" && request.method === "GET") {
        const headers = { "cache-control": "no-store" };
        try {
          accounts.db.query("SELECT 1").get();
          return Response.json({ status: "ok", db: "ok" }, { headers });
        } catch {
          return Response.json({ status: "error", db: "down" }, { status: 503, headers });
        }
      }

      // Training crawlers buy a day pass before anything else is done for them.
      if (crawlGate) {
        const sold = await crawlGate.handle(request);
        if (sold) return sold;
      }

      // The reader (REST and MCP). On /mcp only a tool call is metered: initialize and
      // tools/list cost nothing, so a client's handshake never eats the allowance.
      if (readGate && (url.pathname === "/api/v1/read" || url.pathname === "/mcp" || url.pathname.startsWith("/read/pass"))) {
        let metered = true;
        if (url.pathname === "/mcp") {
          const peek = request.method === "POST" ? await request.clone().text().catch(() => "") : "";
          metered = /"tools\/call"/.test(peek);
        }
        if (metered) {
          const sold = await readGate.handle(request);
          if (sold) return sold;
        }
        const mcp = await handleMcp(request);
        if (mcp) return mcp;
      }

      // Railway overwrites X-Real-IP at the edge; never trust client-supplied X-Forwarded-For.
      const ip = process.env.RAILWAY_ENVIRONMENT_ID
        ? request.headers.get("x-real-ip") || server.requestIP(incoming)?.address || "unknown"
        : server.requestIP(incoming)?.address || "unknown";
      const accountResponse = await accounts.handle(request, ip);
      if (accountResponse) return accountResponse;
      const oauthResponse = await oauth(request);
      if (oauthResponse) return oauthResponse;
      const syncResponse = await syncApi(request);
      if (syncResponse) return syncResponse;
      const blobResponse = await blobApi(request);
      if (blobResponse) return blobResponse;
      const publicResponse = await publicApi(request) ?? await publicPages(request);
      if (publicResponse) return publicResponse;
      const fileHistoryResponse = await fileHistoryApi(request);
      if (fileHistoryResponse) return fileHistoryResponse;
      const documentResponse = await api(request, ip);
      if (documentResponse) return documentResponse;

      // One canonical path per page: /docs/ and /docs.html both settle on /docs.
      if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
        return Response.redirect(`${url.origin}${url.pathname.slice(0, -1)}${url.search}`, 308);
      }

      // readm3.com/talk: Ask AI about your files, which is the editor with the Ask AI dialog open.
      if (url.pathname === "/talk") return new Response(null, { status: 302, headers: { location: "/viewer?ask=1" } });
      // readm3.com/files: the Files browser (upload, organize, make world readable).
      if (url.pathname === "/files") return new Response(null, { status: 302, headers: { location: "/viewer?files=1" } });

      // Add funds. The built page is only the frame, so its other spellings settle on /checkout.
      if (/^\/checkout(?:\.html|\/index(?:\.html)?)$/.test(url.pathname)) return Response.redirect(`${url.origin}${CHECKOUT_PATH}${url.search}`, 308);
      const checkoutResponse = await checkoutPage(request);
      if (checkoutResponse) return checkoutResponse;

      // Pricing. The built page is only the frame here too, so its other spellings settle on /pricing.
      if (/^\/pricing(?:\.html|\/index(?:\.html)?)$/.test(url.pathname)) return Response.redirect(`${url.origin}${PRICING_PATH}${url.search}`, 308);
      const pricingResponse = await pricingPage(request);
      if (pricingResponse) return pricingResponse;

      // /p/<token>/raw is the paste's text, the address a curl or a "Raw" link wants.
      const rawPaste = url.pathname.match(/^\/p\/([A-Za-z0-9_-]{43})\/raw$/);
      if (rawPaste) {
        const target = `${url.origin}/api/v1/pastes/${rawPaste[1]}/raw${url.search}`;
        return (await api(new Request(target, { method: request.method, headers: request.headers }), ip))!;
      }

      const sharedPage = /^\/(s|p)\/[A-Za-z0-9_-]{43}$/.test(url.pathname) || /^\/c\/\d{6}$/.test(url.pathname);
      const file = resolve(sharedPage ? "/viewer" : url.pathname);
      if (!file) {
        return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
      }

      const accountPage = file === join(dist, "account", "index.html") || url.pathname === "/admin";
      const privatePage = accountPage || sharedPage || url.pathname === "/viewer";
      // The editor, workspaces and shared documents are full-screen app shells; every other page gets the global footer.
      const appShell = sharedPage || url.pathname === "/viewer" || url.pathname === "/admin";
      const page = await pageBody(file, !appShell);
      return new Response(page.body, {
        headers: {
          ...(page.type ? { "content-type": page.type } : {}),
          "cache-control": privatePage ? "no-store" : cacheFor(file),
          "x-content-type-options": "nosniff",
          "referrer-policy": privatePage ? "no-referrer" : "strict-origin-when-cross-origin",
          ...(sharedPage ? { "x-robots-tag": "noindex, nofollow" } : {}),
          ...(accountPage ? {
            "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            "x-frame-options": "DENY",
          } : {}),
        },
      });
    },
  });
}

if (import.meta.main) console.log(`readm3.com on :${serveSite().port}`);
