/**
 * readm3.com/pricing: what is free, what is sold and what it costs, for anyone, signed in
 * or not. The page is the same for everybody and reads no session.
 *
 * Nothing on it is typed in: every number comes from what charges it. The packs are the
 * checkout's own options (server/checkout.ts, PACKS_USD), the storage price and the free
 * storage are the ones the hourly charge uses (server/blobs.ts), the free summaries and
 * questions are the ones the meter counts (server/billing.ts), and each pass is read off
 * the gateway that sells it (server/read-gate.ts, server/crawl-gate.ts).
 *
 * Nothing is advertised that cannot be bought: with top-ups closed the page shows no
 * pack, no paid price and no button, and a pass is listed only while its gateway can
 * take a payment.
 *
 * What an AI call costs an account is a fixed multiple of the model's cost, one of the
 * price experiment's arms (server/billing.ts, ARMS; the README names them too). This page
 * reads no session, so it lists the arms and says where an account sees its own.
 */
import type { Billing } from "./billing.ts";
import type { Blobs } from "./blobs.ts";
import { CHECKOUT_PATH, checkoutOptions } from "./checkout.ts";
import type { PassOffer } from "./crawl-gate.ts";
import type { Payments } from "./payments.ts";
import { formatStorage, MAX_ACCOUNT_FILES, MAX_BLOB_BYTES } from "../src/blob-store.ts";

export const PRICING_PATH = "/pricing";
/** Where the page template (site/build.ts) takes the price list. */
export const PRICING_SLOT = "<!--readm3:pricing-->";
/** What the checkout records as where the buyer came from. */
export const PRICING_SOURCE = "pricing";

export type PricingInputs = {
  payments: Pick<Payments, "enabled">;
  billing: Pick<Billing, "freePerWeek" | "freeQuestionsPerDay" | "speech">;
  blobs: Pick<Blobs, "freeBytes" | "microsPerGibMonth">;
  /** Whether AI summaries and answers are configured on this server, and whether Listen is. */
  ai: boolean;
  listen: boolean;
  /** Every multiple of the model's cost an account may be charged: the values of ARMS. */
  multiples: readonly number[];
  /** The document reader's meter; null when this server has none. */
  reader?: { free?: { requests: number; windowSeconds: number } | null; pass?: PassOffer | null } | null;
  /** The crawl pass; null when this server does not sell one. */
  crawl?: PassOffer | null;
};

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const count = (n: number) => n.toLocaleString("en-US");
/** Micro-dollars as dollars: two decimals, four when the amount is under a cent. */
const dollars = (micros: number) => `$${(micros / 1e6).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 4 : 2)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

/** A length of time in the largest unit that divides it: 1440 minutes is "1 day". */
export function span(seconds: number): string {
  if (seconds % 86_400 === 0) return plural(seconds / 86_400, "day");
  if (seconds % 3_600 === 0) return plural(seconds / 3_600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

/** "2", "2 or 4", "2, 3 or 4". */
const oneOf = (numbers: readonly number[]) => {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b).map(count);
  return sorted.length > 1 ? `${sorted.slice(0, -1).join(", ")} or ${sorted.at(-1)}` : sorted.join("");
};

/** "hour" for one, "2 hours" for more: what follows "per". */
const per = (seconds: number) => span(seconds).replace(/^1 /, "");

/** Where a pack's button goes: the Add funds page with that pack selected. Signed out, the checkout sends the buyer to sign in and back. */
export const topupHref = (option: string) => `${CHECKOUT_PATH}?${new URLSearchParams({ option, source: PRICING_SOURCE })}`;

const card = (title: string, body: string[], action = "") =>
  `<div class="card"><h3>${title}</h3>${body.map((line) => `<p>${line}</p>`).join("")}${action}</div>`;
const button = (href: string, label: string) =>
  `<div class="cta card-action"><a class="ghost primary" href="${escape(href)}">${escape(label)}</a></div>`;
const section = (id: string, title: string, lede: string, cards: string[], note = "") =>
  `<section class="section" id="${id}">
  <div class="section-head"><h2>${title}</h2><p>${lede}</p></div>
  ${cards.length ? `<div class="grid price-list">${cards.join("")}</div>` : ""}${note ? `\n  <p class="sub">${note}</p>` : ""}
</section>`;

const passPrice = (pass: PassOffer) => `$${(pass.priceCents / 100).toFixed(2)}`;

/** The page's <main>: plain HTML in the site's own classes, no script. */
export function pricingMain(inputs: PricingInputs): string {
  const { payments, billing, blobs, ai, listen, multiples } = inputs;
  const freeStorage = formatStorage(blobs.freeBytes);
  const reader = inputs.reader ?? null;
  const readerPass = reader?.pass ?? null;
  const crawlPass = inputs.crawl ?? null;

  const hero = `<section class="hero hero-tight">
  <p class="eyebrow">Pricing</p>
  <h1>Free to start. Pay as you go.</h1>
  <p class="lede">The editor and pastes need no account, and an account is free. Past the free allowances you pay as you go from a prepaid balance.</p>
</section>`;

  const packs = checkoutOptions();
  const funds = payments.enabled
    ? section("add-funds", "Add funds", "A top-up adds its full amount to your balance, and the balance does not expire. You pay on CoinPay's checkout, in cryptocurrency or PayPal.",
      packs.map((pack) => card("Top-up", [
        `<span class="price">${escape(pack.name)}</span>`,
        `Adds ${escape(dollars(pack.price * 1_000_000))} to your balance.`,
      ], button(topupHref(pack.id), `Add ${pack.name}`))),
      "Adding funds needs an account with an email address. Signed out, the button takes you to sign in first and then to the Add funds page with that amount selected.")
    : section("add-funds", "Add funds", "Top-ups are not open yet.", []);

  const paid: string[] = [];
  if (payments.enabled) {
    paid.push(card(`Storage over the free ${escape(freeStorage)}`, [
      `<span class="price">${escape(dollars(blobs.microsPerGibMonth))}</span> per GB a month`,
      `For what you store over the free ${escape(freeStorage)}, charged from your balance by the hour. If the balance runs out, new uploads past the free allowance wait, and nothing already stored is deleted.`,
    ]));
    if (ai) paid.push(card("AI summaries and answers", [
      `After the free ones below, each document summary and each Ask AI answer is charged from your balance at ${escape(oneOf(multiples))} times what the model call costs us, usually a fraction of a cent. A summary of what changed between two versions of a file is charged the same way from the first one.`,
      `${multiples.length > 1 ? "The multiple is fixed for each account and shown on its Add funds page. " : ""}Asking again for a summary you already have costs nothing, and a call that fails or is declined is not charged.`,
    ]));
    if (ai && listen) paid.push(card("Listen", [
      `A summary or an answer read aloud. The first listen is charged from your balance at the same multiple of ${escape(dollars(billing.speech.microsPerChar))} per character read; replays are free.`,
    ]));
  }
  const balance = paid.length ? section("balance", "What the balance pays for", "The balance is charged only for what you use past the free allowances.", paid) : "";

  const free: string[] = [];
  free.push(card("Without an account", [
    "The editor and pastes need no account.",
    ...(reader?.free ? [`The document reader (the API and the MCP server) answers ${escape(plural(reader.free.requests, "read"))} per ${escape(per(reader.free.windowSeconds))} for each address.`] : []),
  ]));
  free.push(card("With a free account", [
    `Up to ${escape(count(MAX_ACCOUNT_FILES))} files, each up to ${escape(formatStorage(MAX_BLOB_BYTES))}, with ${escape(freeStorage)} of storage.`,
    ...(reader?.free ? ["Signed in, the document reader is not held to that allowance."] : []),
  ]));
  if (ai) free.push(card("AI, with a free account", [
    `${escape(plural(billing.freePerWeek, "document summary", "document summaries"))} a week and ${escape(plural(billing.freeQuestionsPerDay, "Ask AI question"))} a day.`,
  ]));
  const freeSection = section("free", "Free", "What you can use without paying.", free);

  const passes: string[] = [];
  if (readerPass) passes.push(card("Reader pass", [
    `<span class="price">${escape(passPrice(readerPass))}</span> for ${escape(span(readerPass.passMinutes * 60))}`,
    "Unlimited document reads on the API and the MCP server while the pass lasts, without an account.",
  ], button(readerPass.path, "Get a reader pass")));
  if (crawlPass) passes.push(card("Crawl pass", [
    `<span class="price">${escape(passPrice(crawlPass))}</span> for ${escape(span(crawlPass.passMinutes * 60))}`,
    "For AI training crawlers, headless browsers and SEO scrapers. People, verified search crawlers and signed-in users are never charged.",
  ], button(crawlPass.path, "Get a crawl pass")));
  const passSection = passes.length ? section("passes", "Passes for agents and crawlers", "Paid through CoinPay, for callers that do not sign in.", passes) : "";

  return [hero, funds, balance, freeSection, passSection].filter(Boolean).join("\n");
}

export type PricingPage = {
  /** The site page around the price list: its html with PRICING_SLOT where the list goes. */
  shell: () => Promise<string> | string;
};

/** GET /pricing. Public, the same for everyone, and cached like the site's other public pages. */
export function createPricingPage(inputs: PricingInputs, page: PricingPage) {
  const headers = (extra: Record<string, string> = {}) => ({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=0, must-revalidate",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extra,
  });
  return async (request: Request): Promise<Response | null> => {
    if (new URL(request.url).pathname !== PRICING_PATH) return null;
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Method not allowed.", { status: 405, headers: headers({ allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" }) });
    const html = (await page.shell()).replace(PRICING_SLOT, () => pricingMain(inputs));
    return new Response(request.method === "HEAD" ? null : html, { headers: headers() });
  };
}
