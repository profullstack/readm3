// The storage price comparison on the home page and /pricing. readm3's own numbers are read
// from src/blob-store.ts, the same constants the server bills with, so they cannot drift.
// The other providers' prices are their public list prices, checked by hand on the date in
// COMPARED_AS_OF; change that date whenever a figure here is re-checked.
import { FREE_STORAGE_BYTES, GiB, STORAGE_MICROS_PER_GIB_MONTH } from "../src/blob-store.ts";

export const COMPARED_AS_OF = "January 2027";
export const COMPARE_ID = "compare";

const FREE_GB = FREE_STORAGE_BYTES / GiB;
const PER_GB = STORAGE_MICROS_PER_GIB_MONTH / 1e6;

/** readm3's monthly storage bill for `gb` stored, in dollars. */
export function readm3Monthly(gb: number): number {
  return Math.max(0, gb - FREE_GB) * PER_GB;
}

const S3_PER_GB = 0.023;
/** Amazon S3 Standard, US East (N. Virginia), storage only, first 50 TB tier. */
export function s3Monthly(gb: number): number {
  return gb * S3_PER_GB;
}

const money = (n: number) => (n === 0 ? "$0" : `$${n.toFixed(2)}`);

type Row = { name: string; plan: string; free: string; price: string; copies: string; access: string; source: string };

export const ROWS: Row[] = [
  {
    name: "readm3",
    plan: "Free account, then pay as you go",
    free: `${FREE_GB} GB`,
    price: `${money(PER_GB)} per GB a month past the free ${FREE_GB} GB, billed by the hour from a prepaid balance. Downloads and requests are not charged.`,
    copies: "3 copies on the c0mpute network, end-to-end encrypted before they leave your device",
    access: "Web, desktop app, CLI, API and MCP; OAuth 2.1 (PKCE) for apps and agents",
    source: "/pricing",
  },
  {
    name: "Dropbox",
    plan: "Basic / Plus",
    free: "2 GB (Basic)",
    price: "Plus: $9.99 a month billed monthly for 2,000 GB (2 TB). Team plans: Standard $15 and Advanced $24 per user a month.",
    copies: "Managed by Dropbox",
    access: "Apps and API",
    source: "https://www.dropbox.com/plans",
  },
  {
    name: "Box",
    plan: "Individual / Personal Pro",
    free: "10 GB (Individual, 250 MB per file)",
    price: "Personal Pro: 100 GB, 5 GB per file, $79.99 a year as an annual subscription in Box's iOS app (US).",
    copies: "Managed by Box",
    access: "Apps and API",
    source: "https://www.box.com/pricing/individual",
  },
  {
    name: "Amazon S3",
    plan: "S3 Standard, US East (N. Virginia)",
    free: "None on the list price",
    price: `$${S3_PER_GB} per GB a month for the first 50 TB, plus $0.09 per GB downloaded to the internet past 100 GB a month, plus request charges.`,
    copies: "Stored across at least 3 Availability Zones in one region",
    access: "AWS API, CLI and SDKs; IAM keys",
    source: "https://aws.amazon.com/s3/pricing/",
  },
];

/** What each provider costs a month for a few amounts of storage, storage only. */
export function examples(): { gb: number; label: string; readm3: string; dropbox: string; box: string; s3: string }[] {
  return [
    { gb: 5, label: "5 GB" },
    { gb: 50, label: "50 GB" },
    { gb: 100, label: "100 GB" },
    { gb: 1000, label: "1,000 GB" },
  ].map(({ gb, label }) => ({
    gb,
    label,
    readm3: money(readm3Monthly(gb)),
    dropbox: gb <= 2 ? "$0 (Basic)" : "$9.99 (Plus)",
    box: gb <= 10 ? "$0 (Individual)" : gb <= 100 ? "$6.67 (Personal Pro, yearly)" : "Over the 100 GB individual cap",
    s3: money(s3Monthly(gb)),
  }));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The comparison section: a table of plans, a table of monthly costs, and where each figure came from. */
export function storageComparison(): string {
  const plans = ROWS.map((row) => `<tr><th scope="row">${esc(row.name)}</th><td>${esc(row.plan)}</td><td>${esc(row.free)}</td><td>${esc(row.price)}</td><td>${esc(row.copies)}</td><td>${esc(row.access)}</td></tr>`).join("\n      ");
  const costs = examples().map((e) => `<tr><th scope="row">${esc(e.label)}</th><td>${esc(e.readm3)}</td><td>${esc(e.dropbox)}</td><td>${esc(e.box)}</td><td>${esc(e.s3)}</td></tr>`).join("\n      ");
  const sources = ROWS.filter((row) => row.name !== "readm3").map((row) => `<a href="${esc(row.source)}">${esc(row.name)}</a>`).join(", ");
  return `<section class="section compare" id="${COMPARE_ID}">
  <div class="section-head">
    <h2>File storage: readm3 vs Dropbox, Box and Amazon S3</h2>
    <p>${FREE_GB} GB free, then ${money(PER_GB)} per GB a month, kept as 3 end-to-end encrypted copies on the c0mpute network. Sign in your apps and agents with OAuth 2.1, or use the <code>readm3</code> CLI and MCP server. Prices as of ${COMPARED_AS_OF}.</p>
  </div>
  <div class="table-wrap">
    <table class="compare-table">
      <caption>Plans and list prices, as of ${COMPARED_AS_OF}</caption>
      <thead><tr><th scope="col">Service</th><th scope="col">Plan</th><th scope="col">Free</th><th scope="col">Price</th><th scope="col">Copies</th><th scope="col">Access</th></tr></thead>
      <tbody>
      ${plans}
      </tbody>
    </table>
  </div>
  <div class="table-wrap">
    <table class="compare-table">
      <caption>Monthly storage cost for the same amount of data (storage only, no downloads or requests)</caption>
      <thead><tr><th scope="col">Stored</th><th scope="col">readm3</th><th scope="col">Dropbox</th><th scope="col">Box</th><th scope="col">Amazon S3</th></tr></thead>
      <tbody>
      ${costs}
      </tbody>
    </table>
  </div>
  <p class="sub">readm3 costs nothing up to ${FREE_GB} GB and less than Dropbox Plus or Box Personal Pro up to about 200 GB; past that a flat 2 TB plan like Dropbox Plus is cheaper. Amazon S3 charges less per stored gigabyte, but has no free allowance on the list price and bills every download and request. Sources: ${sources}; Box's price is its US iOS app subscription because its web page does not print one. <a href="/pricing">Full readm3 pricing</a>.</p>
</section>`;
}
