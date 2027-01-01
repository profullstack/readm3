import { afterAll, test, expect, describe } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, id } from "../store.ts";
import { ARMS, Billing, FREE_DOCUMENTS_PER_WEEK, FREE_QUESTIONS_PER_DAY, TTS_MICROS_PER_CHAR } from "../billing.ts";
import { Blobs } from "../blobs.ts";
import { PACKS_USD, Payments } from "../payments.ts";
import { CHECKOUT_SLOT, checkoutOptions, createCheckoutPage } from "../checkout.ts";
import { createCrawlGate } from "../crawl-gate.ts";
import { createReadGate } from "../read-gate.ts";
import { PRICING_PATH, PRICING_SLOT, createPricingPage, pricingMain, span, topupHref, type PricingInputs } from "../pricing.ts";
import { FREE_STORAGE_BYTES, GiB, MAX_ACCOUNT_FILES, MAX_BLOB_BYTES, STORAGE_MICROS_PER_GIB_MONTH, formatStorage } from "../../src/blob-store.ts";
import { verifiedAccount } from "./fixtures.ts";

const ORIGIN = "http://localhost";
const API_KEY = `cp_test_${"a".repeat(32)}`;
const X402 = { COINPAY_X402_KEY: "cp_live_test", CRAWL_PAY_TO: "0xCC3b072391AE7A8d10cF00DdC5F61DB2cA5541E5" };
const CHROME = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  accept: "text/html",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-dest": "document",
};
const build = readFileSync(new URL("../../site/build.ts", import.meta.url), "utf8");
const server = readFileSync(new URL("../../site/server.ts", import.meta.url), "utf8");

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The page as site/server.ts builds it: the real Billing, Blobs, Payments and gates, a stub for the site shell. */
function fixture(options: { enabled?: boolean; ai?: boolean; listen?: boolean; gates?: Record<string, string>; storage?: { freeBytes?: number; microsPerGibMonth?: number } } = {}) {
  const store = new Store(":memory:");
  const billing = new Billing(store, null);
  const payments = new Payments(store, billing, options.enabled === false ? { url: "http://coinpay.test" }
    : { apiKey: API_KEY, businessId: "biz_1", webhookSecret: "whsec_test", url: "http://coinpay.test" });
  const dir = mkdtempSync(join(tmpdir(), "readm3-pricing-"));
  dirs.push(dir);
  const blobs = new Blobs(store, billing, { dir, ...options.storage, topups: () => payments.enabled });
  const env = options.gates ?? X402;
  const readGate = createReadGate(env);
  const crawlGate = createCrawlGate(env);
  const inputs: PricingInputs = {
    payments, billing, blobs, ai: options.ai ?? true, listen: options.listen ?? true, multiples: Object.values(ARMS),
    reader: { free: readGate.free ?? null, pass: readGate.pass ?? null },
    crawl: crawlGate?.pass ?? null,
  };
  const page = createPricingPage(inputs, { shell: () => `<main>${PRICING_SLOT}</main>` });
  const checkout = createCheckoutPage(store, { billing, payments }, ORIGIN, { shell: () => `<main>${CHECKOUT_SLOT}</main>`, payOrigin: "http://coinpay.test" });
  const get = async (path = PRICING_PATH, init: RequestInit = {}) => (await page(new Request(`${ORIGIN}${path}`, init)))!;
  return { store, billing, payments, blobs, inputs, page, checkout, crawlGate, get };
}

/** Every link a page's buttons carry, as a browser would follow it. */
const buttons = (html: string) => [...html.matchAll(/<a class="ghost primary" href="([^"]+)">([^<]+)<\/a>/g)]
  .map((match) => ({ href: match[1]!.replaceAll("&amp;", "&"), label: match[2]! }));

describe("GET /pricing, signed out", () => {
  test("answers 200 with the price list as HTML, no cookie needed, and is not private", async () => {
    const f = fixture();
    const response = await f.get();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response.headers.get("x-robots-tag")).toBeNull();
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).toStartWith("<main><section class=\"hero hero-tight\">");
    expect(html).not.toContain(PRICING_SLOT);
    expect(html).toContain("<h1>Free to start. Pay as you go.</h1>");
    // The same page whoever asks: a session changes nothing.
    const account = await verifiedAccount(f.store, `Ada${id().slice(0, 6)}`);
    expect(await (await f.get(PRICING_PATH, { headers: { cookie: `readm3_session=${account.token}` } })).text()).toBe(html);
  });

  test("lists every pack the checkout sells, at the checkout's price, each with its button", async () => {
    const f = fixture();
    const html = await (await f.get()).text();
    expect(checkoutOptions().map((option) => option.price)).toEqual([...PACKS_USD]);
    for (const usd of PACKS_USD) {
      expect(html).toContain(`<span class="price">$${usd}</span>`);
      expect(html).toContain(`Adds $${usd.toFixed(2)} to your balance.`);
      expect(html).toContain(`<a class="ghost primary" href="/checkout?option=${usd}&amp;source=pricing">Add $${usd}</a>`);
    }
    const packs = buttons(html).filter((button) => button.href.startsWith("/checkout"));
    expect(packs.map((button) => button.href)).toEqual(PACKS_USD.map((usd) => topupHref(String(usd))));
    expect(packs.map((button) => button.label)).toEqual(PACKS_USD.map((usd) => `Add $${usd}`));
  });

  test("each pack's button is the real purchase path: sign-in and back signed out, that pack selected signed in", async () => {
    const f = fixture();
    const html = await (await f.get()).text();
    const account = await verifiedAccount(f.store, `Ada${id().slice(0, 6)}`);
    for (const usd of PACKS_USD) {
      const href = buttons(html).find((button) => button.label === `Add $${usd}`)!.href;
      const signedOut = (await f.checkout(new Request(`${ORIGIN}${href}`)))!;
      expect(signedOut.status).toBe(302);
      expect(signedOut.headers.get("location")).toBe(`/account?next=${encodeURIComponent(`/checkout?option=${usd}&source=pricing`)}`);
      const signedIn = (await f.checkout(new Request(`${ORIGIN}${href}`, { headers: { cookie: `readm3_session=${account.token}` } })))!;
      expect(signedIn.status).toBe(200);
      const form = await signedIn.text();
      expect(form).toMatch(new RegExp(`name="option" value="${usd}" checked`));
      expect(form).toContain(`USD ${usd.toFixed(2)}`);
      expect(form).toContain('name="source" value="pricing"');
    }
  });

  test("prints the storage price and the free allowances from the constants that charge them", async () => {
    const f = fixture();
    const html = await (await f.get()).text();
    expect(f.blobs.microsPerGibMonth).toBe(STORAGE_MICROS_PER_GIB_MONTH);
    expect(f.blobs.freeBytes).toBe(FREE_STORAGE_BYTES);
    expect(html).toContain(`<span class="price">$${(STORAGE_MICROS_PER_GIB_MONTH / 1e6).toFixed(2)}</span> per GB a month`);
    expect(html).toContain(`<h3>Storage over the free ${formatStorage(FREE_STORAGE_BYTES)}</h3>`);
    expect(html).toContain(`Up to ${MAX_ACCOUNT_FILES.toLocaleString("en-US")} files, each up to ${formatStorage(MAX_BLOB_BYTES)}, with ${formatStorage(FREE_STORAGE_BYTES)} of storage.`);
    expect(html).toContain(`${FREE_DOCUMENTS_PER_WEEK} document summaries a week and ${FREE_QUESTIONS_PER_DAY} Ask AI questions a day.`);
    expect(html).toContain(`at the same multiple of $${(TTS_MICROS_PER_CHAR / 1e6).toFixed(4)} per character read`);
    // The AI price is the experiment's arms, every one of them, and where an account sees its own.
    expect(Object.values(ARMS)).toEqual([2, 4]);
    expect(html).toContain(`charged from your balance at ${Object.values(ARMS).join(" or ")} times what the model call costs us`);
    expect(html).toContain("The multiple is fixed for each account and shown on its Add funds page.");
    // What the constants are today, so a changed price shows up here as well as on the page.
    expect(html).toContain("$0.05</span> per GB a month");
    expect(html).toContain("with 5.0 GB of storage");
    expect(html).toContain("10 document summaries a week and 10 Ask AI questions a day.");
  });

  test("follows the server's own settings, not the defaults", async () => {
    const f = fixture({ storage: { freeBytes: 20 * GiB, microsPerGibMonth: 80_000 } });
    f.billing.freeQuestionsPerDay = 3;
    const html = await (await f.get()).text();
    expect(html).toContain('<span class="price">$0.08</span> per GB a month');
    expect(html).toContain("<h3>Storage over the free 20 GB</h3>");
    expect(html).toContain("3 Ask AI questions a day.");
    expect(html).not.toContain("$0.05");
  });

  test("lists the reader and crawl passes at the price their gateways charge, with a link to where each is sold", async () => {
    const f = fixture();
    const html = await (await f.get()).text();
    expect(f.inputs.reader!.pass).toEqual({ path: "/read/pass", priceCents: 100, passMinutes: 1440 });
    expect(f.inputs.crawl).toEqual({ path: "/crawl", priceCents: 100, passMinutes: 1440 });
    expect(f.inputs.reader!.free).toEqual({ requests: 20, windowSeconds: 3600 });
    expect(html).toContain('<h3>Reader pass</h3><p><span class="price">$1.00</span> for 1 day</p>');
    expect(html).toContain('<h3>Crawl pass</h3><p><span class="price">$1.00</span> for 1 day</p>');
    expect(html).toContain('<a class="ghost primary" href="/read/pass">Get a reader pass</a>');
    expect(html).toContain('<a class="ghost primary" href="/crawl">Get a crawl pass</a>');
    expect(html).toContain("answers 20 reads per hour for each address");
    // The crawl gate sells exactly that on exactly that page.
    const offer = (await f.crawlGate!.handle(new Request("https://readm3.com/crawl", { headers: { accept: "application/json" } })))!;
    expect(offer.status).toBe(402);
    expect(String(((await offer.json()) as { accepts: { amount: string }[] }).accepts[0]!.amount)).toBe("1000000");

    const priced = fixture({ gates: { ...X402, READM3_READ_PRICE_CENTS: "250", READM3_FREE_READS: "5", READM3_FREE_READS_WINDOW: "7200" } });
    const other = await (await priced.get()).text();
    expect(other).toContain('<h3>Reader pass</h3><p><span class="price">$2.50</span> for 1 day</p>');
    expect(other).toContain("answers 5 reads per 2 hours for each address");
  });

  test("HEAD has no body, and anything but GET or HEAD is refused", async () => {
    const f = fixture();
    const head = await f.get(PRICING_PATH, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await f.get(PRICING_PATH, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expect(await f.page(new Request(`${ORIGIN}/pricing/other`))).toBeNull();
    expect(await f.page(new Request(`${ORIGIN}/checkout`))).toBeNull();
  });
});

describe("nothing is advertised that cannot be bought", () => {
  test("top-ups not open: no pack, no paid price, no checkout button", async () => {
    const f = fixture({ enabled: false });
    const response = await f.get();
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Top-ups are not open yet.");
    expect(html).not.toContain("/checkout");
    expect(html).not.toContain("Adds $");
    expect(html).not.toContain("per GB a month");
    expect(html).not.toContain("What the balance pays for");
    for (const usd of PACKS_USD) expect(html).not.toContain(`$${usd}<`);
    // What is free still is.
    expect(html).toContain(`with ${formatStorage(FREE_STORAGE_BYTES)} of storage`);
    expect(html).toContain(`${FREE_DOCUMENTS_PER_WEEK} document summaries a week`);
  });

  test("a gateway that cannot take a payment lists no pass", async () => {
    const f = fixture({ gates: {} });
    expect(f.inputs.reader!.pass).toBeNull();
    expect(f.inputs.crawl).toBeNull();
    const html = await (await f.get()).text();
    expect(html).not.toContain("Reader pass");
    expect(html).not.toContain("Crawl pass");
    expect(html).not.toContain("/read/pass");
    expect(html).not.toContain('href="/crawl"');
    expect(html).not.toContain("Passes for agents and crawlers");
    // The reader's free allowance applies with or without payments.
    expect(html).toContain("answers 20 reads per hour for each address");
    expect(buttons(html).map((button) => button.href)).toEqual(PACKS_USD.map((usd) => topupHref(String(usd))));
  });

  test("no AI on this server: no AI price and no free AI allowance; no Listen without a voice", async () => {
    const none = pricingMain({ ...fixture().inputs, ai: false, listen: true });
    expect(none).not.toContain("AI summaries and answers");
    expect(none).not.toContain("Ask AI");
    expect(none).not.toContain("Listen");
    expect(none).toContain("per GB a month");
    const silent = pricingMain({ ...fixture().inputs, ai: true, listen: false });
    expect(silent).toContain("AI summaries and answers");
    expect(silent).not.toContain("<h3>Listen</h3>");
    expect(silent).not.toContain("per character");
  });

  test("no reader on this server: nothing is said about it", () => {
    const html = pricingMain({ ...fixture().inputs, reader: null, crawl: null });
    expect(html).not.toContain("document reader");
    expect(html).not.toContain("Reader pass");
  });
});

describe("the page's words", () => {
  test("no em or en dash, no script and no style", async () => {
    for (const f of [fixture(), fixture({ enabled: false }), fixture({ gates: {} })]) {
      const html = await (await f.get()).text();
      expect(html).not.toMatch(/[–—]/);
      expect(html).not.toMatch(/<script|<style/);
    }
  });

  test("one multiple is stated alone, several as a list", () => {
    const inputs = fixture().inputs;
    expect(pricingMain({ ...inputs, multiples: [3] })).toContain("at 3 times what the model call costs us");
    expect(pricingMain({ ...inputs, multiples: [3] })).not.toContain("The multiple is fixed for each account");
    expect(pricingMain({ ...inputs, multiples: [4, 2, 3] })).toContain("at 2, 3 or 4 times what the model call costs us");
  });

  test("a length of time reads in its largest whole unit", () => {
    expect(span(1440 * 60)).toBe("1 day");
    expect(span(2 * 86_400)).toBe("2 days");
    expect(span(3600)).toBe("1 hour");
    expect(span(7200)).toBe("2 hours");
    expect(span(90 * 60)).toBe("90 minutes");
    expect(span(45)).toBe("45 seconds");
  });
});

describe("/pricing on the site", () => {
  test("is built as a page in the site shell, with the price list left to the server", () => {
    expect(build).toContain('write("pricing/index.html", shell({');
    expect(build).toContain("path: PRICING_PATH,");
    expect(build).toContain("main: `${PRICING_SLOT}\\n${storageComparison()}`,");
    expect(PRICING_PATH).toBe("/pricing");
    // Indexed like the other public pages: not an `app` page.
    expect(build.slice(build.indexOf('write("pricing/index.html"'), build.indexOf("const sharedCss"))).not.toContain("app: true");
  });

  test("is linked from the header, the footer and the home page's prices, and listed in the sitemap and llms.txt", () => {
    expect(build).toContain('    <a href="/pricing">Pricing</a>\n    <a href="${REPO}">GitHub</a>');
    expect(build).toContain('{ label: "Pricing", href: "/pricing" }');
    expect(build).toContain('$0.05 per GB a month, from a CoinPay balance. <a href="/pricing">Pricing</a>.');
    expect(build).toContain('usually a fraction of a cent each (<a href="/pricing">pricing</a>).');
    expect(build).toContain('then pay as you go (<a href="/pricing">pricing</a>).');
    expect(build).toContain("<url><loc>${SITE}${PRICING_PATH}</loc>");
    expect(build).toContain("- Pricing: ${SITE}${PRICING_PATH} (");
  });

  test("the server fills the built page per request and sends its other spellings to /pricing", () => {
    expect(server).toContain("const pricingResponse = await pricingPage(request);");
    expect(server).toContain('join(dist, "pricing", "index.html")');
    expect(server).toContain("/^\\/pricing(?:\\.html|\\/index(?:\\.html)?)$/.test(url.pathname)");
    expect(server).toContain("payments, billing, blobs, ai: !!summarize, listen: !!speak, multiples: Object.values(ARMS),");
  });

  test("an ordinary browser is not stopped by the crawl gate, as on the other public pages", async () => {
    const gate = createCrawlGate(X402)!;
    const ask = (path: string, headers: Record<string, string>) => gate.handle(new Request(`https://readm3.com${path}`, { headers }));
    expect(await ask("/pricing", CHROME)).toBeNull();
    expect(await ask("/docs", CHROME)).toBeNull();
    // A training crawler is sold a pass there, exactly as on /docs.
    const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
    expect((await ask("/pricing", { "user-agent": GPT }))?.status).toBe((await ask("/docs", { "user-agent": GPT }))?.status);
  });
});
