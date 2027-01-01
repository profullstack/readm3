/**
 * Builds readm3.com into site/dist.
 *
 * Every rendered document on the page goes through the package's own
 * `renderMarkdown`, and every color comes from an HQTUI theme, so the site
 * cannot drift from what the reader actually draws. Spans are emitted with
 * their semantic role and the roles become CSS variables, which is the same
 * separation `roles.ts` makes for the terminal: one parse, nine palettes.
 */
import { mkdirSync, writeFileSync, readFileSync, cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { themeList, resolveTheme, type Theme } from "@profullstack/hqtui";
import { renderMarkdown } from "../src/markdown.ts";
import { escape, toHtml } from "./html.ts";
import { createHash } from "node:crypto";
import { flatten, type Entry } from "../src/tree.ts";
import { VERSION } from "../src/cli.ts";
import { footerHtml } from "@profullstack/footer";
import { COLUMNS as PROFILE_COLUMNS, PROFILE_ENHANCE_SCRIPT, renderProfileFields } from "@profullstack/profile";
import { LANGUAGES } from "../src/code.ts";
import { LEGAL_PATHS, privacyMain, termsMain } from "./legal.ts";
import { CHECKOUT_PATH, CHECKOUT_SLOT } from "../server/checkout.ts";
import { PRICING_PATH, PRICING_SLOT } from "../server/pricing.ts";
import { storageComparison } from "./compare.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const out = join(here, "dist");

const SITE = "https://readm3.com";
const REPO = "https://github.com/profullstack/readm3";
const NPM = "https://www.npmjs.com/package/@profullstack/readm3";
const HQTUI = "https://hqtui.com";
const CP_PROJECT = "528372c9-c79a-425f-9f80-f9fe44c5865e";
const CP_SLOT = "b918cc2d-4bd9-45e4-9b9e-52955b4e2e54";

/* The universal footer carries the site's navigation, MIT notice and webring. */
const FOOTER_OPTIONS = {
  site: "https://readm3.com/",
  owner: { name: "readm3", url: SITE },
  tagline: "MIT licensed Markdown reader",
  links: [
    { label: "Docs", href: "/docs" },
    { label: "Sharing & API", href: "/sharing" },
    { label: "Pricing", href: "/pricing" },
    { label: "Source", href: REPO },
    { label: "npm", href: NPM },
    { label: "Privacy", href: "/privacy" },
    { label: "Terms", href: "/terms" },
  ],
};
const PFS_FOOTER = await footerHtml(FOOTER_OPTIONS);
const FOOTER = PFS_FOOTER;

/* -------------------------------------------------------------- colors --- */

/** HQTUI packs a color as a set-bit plus 24 bits of RGB. */
function cssColor(value: number): string {
  return `#${(value & 0xffffff).toString(16).padStart(6, "0")}`;
}

/**
 * The variables a themed pane needs. The role-to-slot mapping is `roles.ts`,
 * restated once here so the web pane and the terminal agree by construction.
 */
function themeVars(theme: Theme): Record<string, string> {
  return {
    "--bg": cssColor(theme.background),
    "--surface": cssColor(theme.surface),
    "--fg": cssColor(theme.foreground),
    "--muted": cssColor(theme.muted),
    "--primary": cssColor(theme.primary),
    "--secondary": cssColor(theme.secondary),
    "--accent": cssColor(theme.accent),
    "--info": cssColor(theme.info),
    "--success": cssColor(theme.success),
    "--warning": cssColor(theme.warning),
    "--danger": cssColor(theme.danger),
    "--border": cssColor(theme.border),
    "--title": cssColor(theme.title),
    "--selection": cssColor(theme.selection),
    "--selection-text": cssColor(theme.selectionText),
  };
}

function themeBlocks(): string {
  return themeList
    .map((entry) => {
      const theme = resolveTheme(entry.name);
      const body = Object.entries(themeVars(theme))
        .map(([key, value]) => `  ${key}: ${value};`)
        .join("\n");
      return `[data-theme="${entry.name}"] {\n${body}\n}`;
    })
    .join("\n\n");
}

/* ---------------------------------------------------------------- html --- */

/** JSON that is safe to sit inside a script element. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function render(source: string, width: number): string {
  return toHtml(renderMarkdown(source, width));
}

/* -------------------------------------------------------------- sidebar --- */

function file(name: string, path: string): Entry {
  return { name, path, dir: false, children: [], expanded: false };
}

function dir(name: string, path: string, children: Entry[]): Entry {
  return { name, path, dir: true, children, expanded: true };
}

/**
 * The browser pane, flattened by the reader's own `flatten` so the depth and
 * ordering shown here are the ones the reader computes.
 */
function sidebar(tree: Entry[], selected: string): string {
  return flatten(tree)
    .map(({ entry, depth }) => {
      const indent = "  ".repeat(depth);
      const marker = entry.dir ? (entry.expanded ? "▾ " : "▸ ") : "";
      const cls = entry.path === selected ? "row sel" : "row";
      const role = entry.dir ? "r-h2" : "";
      return `<span class="${cls}">${indent}<span class="${role}">${marker}${escape(entry.name)}</span></span>`;
    })
    .join("\n");
}

const TREE: Entry[] = [
  dir("docs", "docs", [file("options.md", "docs/options.md"), file("themes.md", "docs/themes.md")]),
  file("README.md", "README.md"),
  file("CHANGELOG.md", "CHANGELOG.md"),
  file("LICENSE.md", "LICENSE.md"),
];

/* ----------------------------------------------------------------- page --- */

interface PaneOptions {
  title: string;
  body: string;
  tree?: Entry[];
  selected?: string;
  percent?: string;
}

/** One reader window: the frame, the two panes, and the status line. */
function pane({ title, body, tree, selected, percent = "24%" }: PaneOptions): string {
  const left = tree
    ? `<div class="pane pane-tree"><div class="pane-title">readm3</div><pre class="tree">${sidebar(tree, selected ?? "")}</pre></div>`
    : "";
  return `<div class="window" data-theme="dark">
  <div class="chrome"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="chrome-title">${escape(title)}</span></div>
  <div class="panes">
    ${left}
    <div class="pane pane-doc">
      <div class="pane-title">${escape(title)}<span class="pane-pct">${percent}</span></div>
      <div class="scroll"><pre class="doc">${body}</pre></div>
    </div>
  </div>
  <div class="status"><span>↑↓ move</span><span>↵ open</span><span>/ find</span><span>tab reader</span><span>? keys</span><span>q quit</span></div>
</div>`;
}

function themeSwitch(): string {
  const buttons = themeList
    .map(
      (entry, index) =>
        `<button type="button" class="chip${index === 0 ? " on" : ""}" data-set-theme="${entry.name}">${entry.name}</button>`,
    )
    .join("");
  return `<div class="chips" role="group" aria-label="Color theme">${buttons}</div>`;
}

/**
 * `app`: a signed-in page (the checkout), which carries its own `head` tags and nothing
 * from another origin: no ad, no stats, no WebMCP embed, and it is not indexed.
 */
function shell(options: { title: string; description: string; path: string; main: string; jsonLd?: unknown; app?: boolean; head?: string }): string {
  // No ad unit on the home page or the legal pages.
  const ads = options.path !== "/" && !(LEGAL_PATHS as readonly string[]).includes(options.path) && !options.app;
  const canonical = options.path === "/" ? SITE : `${SITE}${options.path}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title)}</title>
<meta name="description" content="${escape(options.description)}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#05070a">
<link rel="stylesheet" href="/styles.css">
<meta property="og:type" content="website">
<meta property="og:title" content="${escape(options.title)}">
<meta property="og:description" content="${escape(options.description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:site_name" content="readm3">
<meta name="twitter:card" content="summary">
${options.app ? `<meta name="robots" content="noindex">
${options.head ?? ""}` : `<script type="application/ld+json">${embedJson(options.jsonLd)}</script>
<!-- WebMCP (@profullstack/webmcp): tools for the AI agent in the visitor's browser -->
<script type="module" data-webmcp src="https://cdn.jsdelivr.net/npm/@profullstack/webmcp@0/src/embed.js" data-mcp="/mcp" data-pages='{"editor":"/viewer","paste":"/paste","talk":"/talk","docs":"/docs","sharing":"/sharing","pricing":"/pricing"}'></script>`}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="/">readm3</a>
  <nav>
    <a href="/viewer">Editor</a>
    <a href="/paste">Paste</a>
    <a href="/talk">Talk</a>
    <a href="/admin">Workspaces</a>
    <a href="/account">Account</a>
    <a href="/docs">Docs</a>
    <a href="/sharing">Sharing & API</a>
    <a href="/pricing">Pricing</a>
    <a href="${REPO}">GitHub</a>
  </nav>
</header>
<main id="main">
${!ads ? "" : `<div class="top-ad"><aside data-cp-ad data-slot="${CP_SLOT}" data-format="text_link"></aside></div>`}
${options.main}
</main>
${FOOTER}
<script src="/app.js" defer></script>
${options.app ? "" : `<script data-site="${CP_PROJECT}" src="https://crawlproof.com/stats.js" async></script>`}
${!ads ? "" : `<script src="https://crawlproof.com/ad.js" async></script>`}
</body>
</html>
`;
}

/* ----------------------------------------------------------------- copy --- */

const INSTALL = `curl -fsSL ${SITE}/install.sh | sh`;
/** The one-line installer with a Copy button; sits under each page's hero heading. */
const INSTALL_BOX = `<div class="install"><code>${escape(INSTALL)}</code><button type="button" data-copy="${escape(INSTALL)}">Copy</button></div>`;

/** The README embeds a 90-column ASCII screenshot; render wider or it truncates. */
const README_WIDTH = 100;

function codeBlock(label: string, lines: string[]): string {
  const body = lines.map((line) => escape(line)).join("\n");
  return `<figure class="code"><figcaption>${escape(label)}</figcaption><pre><code>${body}</code></pre></figure>`;
}

function home(): string {
  const demo = readFileSync(join(here, "content", "demo.md"), "utf8");
  const readme = readFileSync(join(root, "README.md"), "utf8");

  const hero = `<section class="hero">
  <p class="eyebrow">Markdown, made for working together</p>
  <h1>Good writing starts with a draft.<br>Great docs get shared.</h1>
  ${INSTALL_BOX}
  <p class="lede">Write the README. Draft the proposal. Give your team a place to edit it.
  readm3 brings Markdown editing, simple view or edit links, and a history of every save
  into one quiet workspace.</p>
  <div class="cta">
    <a class="ghost web-cta" href="/viewer?new=1">Start writing ↗</a>
    <a class="ghost" href="/paste">Paste a file</a>
    <a class="ghost" href="/admin">Create your workspace</a>
  </div>
  <p class="sub">Start locally without an account. Paste anything behind a private link. Sign in when you’re ready to share.</p>
</section>
<section class="section collaboration-section">
  <div class="section-head"><h2>From your first line to the version everyone agrees on.</h2>
  <p>For the files people actually work on: READMEs, project plans, meeting notes, and proposals.</p></div>
  <div class="grid">
    <div class="card"><h3>Write, preview, repeat.</h3><p>Open a file or start from scratch. Edit the Markdown, switch to a clean preview, and download the source whenever you need it.</p></div>
    <div class="card"><h3>Paste anything, no account.</h3><p>Text, code, JSON, a CSV, a PDF or an image behind a secret link that expires. Markdown renders, code is highlighted and folds, a table is a sortable grid, and only a hash of the secret is kept. <a href="/paste">readm3.com/paste</a>, or <code>readm3 paste FILE</code>.</p></div>
    <div class="card"><h3>Talk to your files.</h3><p>Ask AI a question about the open file, the folder it is in, or your whole workspace, and keep asking. It answers from what your files say and names the file. Paste a table or point it at a CSV and ask for a spreadsheet: you get an Excel file with charts, free. Ten questions a day free with an account, then pay as you go (<a href="/pricing">pricing</a>). <a href="/talk">readm3.com/talk</a>.</p></div>
    <div class="card"><h3>“Can view” or “can edit.”</h3><p>Share a link with a reviewer or invite someone to make changes. You own your files and decide who gets access.</p></div>
    <div class="card"><h3>Keep the story of the document.</h3><p>Every online save creates a version. See who changed it, share a specific version, or restore an earlier draft without losing the history.</p></div>
    <div class="card"><h3>A workspace for your team.</h3><p>Organize people into organizations and teams. Share with a whole group, a few collaborators, or anyone with your link.</p></div>
    <div class="card"><h3>A plain text editor.</h3><p>Line numbers, multiple cursors, find and replace, folding, <code>Ctrl+P</code> to any file and <code>Ctrl+Shift+P</code> for every command. Open a folder from disk and <code>Ctrl+S</code> saves back to it. <a href="/viewer">Open the editor</a>.</p></div>
    <div class="card"><h3>Files up to 5 GB, a million of them.</h3><p>A free account lifts the limits: up to 1,000,000 files (250,000 of them synced), each up to 5 GB, with 5 GB of end-to-end encrypted storage that syncs to every device. Need more? Pay as you go, $0.05 per GB a month, from a CoinPay balance. <a href="/pricing">Pricing</a>.</p></div>
    <div class="card"><h3>Excel files, read and edited.</h3><p>Open an <code>.xlsx</code> and type straight into its cells, with its sheets and charts around them. Formulas recalculate on your device; saving keeps the formatting, charts and macros as they were. Nothing is uploaded to do it.</p></div>
    <div class="card"><h3>CSV and TSV as a table.</h3><p>Open a <code>.csv</code> or <code>.tsv</code> and it reads as a grid, not a wall of commas: click a column to sort, filter rows with <code>city:london age&gt;30 !draft</code>, open a row as a sheet, see a column's min, max, mean and top values, and copy or download just the rows you kept. The same in the terminal (<code>readm3 data.csv</code>), the desktop app, and on a paste link. <a href="/viewer">Try it</a>.</p></div>
    <div class="card"><h3>Summarize any document.</h3><p>Press Summarize in the editor for a short abstract and the key points of the open file, written by open models on c0mpute. The first 10 documents a week are free on a free account; after that, pay as you go from a CoinPay balance, usually a fraction of a cent each (<a href="/pricing">pricing</a>). <a href="/viewer">Try it</a>.</p></div>
    <div class="card"><h3>Take the editor with you.</h3><p>Install readm3 from your browser, or get the desktop app: Linux <a href="${REPO}/releases/latest/download/readm3-linux-x86_64.AppImage">AppImage</a> or <a href="${REPO}/releases/latest/download/readm3-linux-x86_64.flatpak">Flatpak</a>, macOS for <a href="${REPO}/releases/latest/download/readm3-mac-arm64.dmg">Apple silicon</a> or <a href="${REPO}/releases/latest/download/readm3-mac-x64.dmg">Intel</a>, <a href="${REPO}/releases/latest/download/readm3-windows-x64-setup.exe">Windows</a>. Then <code>readm3 edit .</code> opens a folder from the terminal, like <code>subl .</code>. Local files work offline; shared documents stay connected.</p></div>
    <div class="card"><h3>Use the tools you already use.</h3><p>The web editor, CLI, API, and MCP work with the same documents and permissions. Your terminal and your agents can join the workflow.</p></div>
  </div>
</section>`;

  const demoSection = `<section class="section">
  <div class="section-head">
    <h2>One parse, nine palettes</h2>
    <p>The renderer returns spans carrying a semantic role rather than a color, so changing
    theme re-colors a document without re-parsing it. The window below is real output from
    <code>renderMarkdown</code>, and these buttons swap the palette exactly as
    <code>--theme</code> does in your terminal.</p>
  </div>
  ${themeSwitch()}
  ${pane({ title: "demo.md", body: render(demo, 84), tree: TREE, selected: "README.md" })}
</section>`;

  const printSection = `<section class="section">
  <div class="section-head">
    <h2>A cat for markdown</h2>
    <p><code>--print</code> renders to stdout and exits, so it works in a pipe. Color follows
    the usual rules: on for a terminal, off for a pipe, and <code>NO_COLOR</code> and
    <code>FORCE_COLOR</code> are honored.</p>
  </div>
  ${codeBlock("shell", [
    "readm3 --print CHANGELOG.md          # rendered, colored, to the terminal",
    "readm3 --print README.md | less -R   # into a pager",
    "curl -s https://example.com/x.md | readm3 --print",
    "readm3 --print notes.md | grep TODO  # no escapes when stdout is a pipe",
  ])}
</section>`;

  const librarySection = `<section class="section">
  <div class="section-head">
    <h2>The renderer is a library</h2>
    <p>Parsing and the file tree are pure and need no terminal, so the same code that draws
    this page can run in a test, a build step, or your own tool.</p>
  </div>
  ${codeBlock("typescript", [
    'import { renderMarkdown, toText, scan, files } from "@profullstack/readm3";',
    "",
    'const lines = renderMarkdown("# Hello\\n\\nSome **text**.", 60);',
    "console.log(toText(lines));",
    "// [ 'Hello', '━━━…', '', 'Some text.' ]",
    "",
    'for (const file of files(scan("./docs"))) console.log(file.path);',
  ])}
</section>`;

  const grid = `<section class="section">
  <div class="section-head"><h2>What it renders</h2></div>
  <div class="grid">
    <div class="card"><h3>The whole document</h3><p>Headings, emphasis, links, fenced and indented code with a language label, nested and task lists, blockquotes, tables with per-column alignment, rules, and images as labelled placeholders.</p></div>
    <div class="card"><h3>Front matter, shown</h3><p>YAML front matter is rendered rather than hidden, because it is usually what you opened the file for.</p></div>
    <div class="card"><h3>HTML folded back</h3><p>The HTML that real READMEs are full of becomes markdown again instead of printing as tags. Inline code is held out of that, so <code>Array&lt;string&gt;</code> survives.</p></div>
    <div class="card"><h3>A pruned tree</h3><p>The browser shows only markdown. Directories with nothing beneath them disappear, <code>node_modules</code> and friends are never walked, and README sorts first.</p></div>
    <div class="card"><h3>Mouse and keyboard</h3><p>The wheel scrolls whichever pane it is over and a click opens a file. Everything has a key as well, including <code>/</code> to filter and <code>?</code> for help.</p></div>
    <div class="card"><h3>Two runtimes</h3><p>Bun is the default and Node 22.6 or newer runs the same code. Tested on Linux, macOS and Windows Terminal.</p></div>
  </div>
</section>`;

  const readmeSection = `<section class="section">
  <div class="section-head">
    <h2>Its own README, through itself</h2>
    <p>The document below is this project's README, rendered by the version of the parser
    that shipped with ${escape(`v${VERSION}`)}. It is the page's own regression test.</p>
  </div>
  ${pane({ title: "README.md", body: render(readme, README_WIDTH), percent: "100%" })}
</section>`;

  return shell({
    title: "readm3 — Markdown editing and sharing for people and teams",
    description:
      "Write and edit Markdown, share view or edit links, and keep every version. Work with your team in the browser, CLI, API, and MCP.",
    path: "/",
    main: [hero, storageComparison(), demoSection, grid, printSection, librarySection, readmeSection].join("\n"),
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: "readm3",
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Linux, macOS, Windows",
      softwareVersion: VERSION,
      description: "A terminal markdown reader: file browser on the left, rendered markdown on the right.",
      url: SITE,
      downloadUrl: NPM,
      codeRepository: REPO,
      license: "https://opensource.org/licenses/MIT",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      author: { "@type": "Organization", name: "Profullstack, Inc.", url: "https://profullstack.com" },
    },
  });
}

function docs(): string {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const main = `<section class="hero hero-tight">
  <p class="eyebrow">Documentation</p>
  <h1>readm3 ${escape(`v${VERSION}`)}</h1>
  ${INSTALL_BOX}
  <p class="lede">Everything below is the project README, rendered by readm3's own parser at
  build time. Change the theme and the same parse re-colors, which is what happens in your
  terminal when you pass <code>--theme</code>.</p>
  <div class="cta">
    <a class="ghost" href="${REPO}">Source on GitHub</a>
  </div>
</section>
<section class="section">
  ${themeSwitch()}
  ${pane({ title: "README.md", body: render(readme, README_WIDTH), tree: TREE, selected: "README.md", percent: "100%" })}
</section>`;

  return shell({
    title: "readm3 docs",
    description: "The readm3 README, rendered by readm3: install, keys, options, --print, and the library API.",
    path: "/docs",
    main,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "TechArticle",
      headline: "readm3 documentation",
      about: "A terminal markdown reader",
      url: `${SITE}/docs`,
      version: VERSION,
      author: { "@type": "Organization", name: "Profullstack, Inc.", url: "https://profullstack.com" },
    },
  });
}

/* ------------------------------------------------------------ discovery --- */

const today = new Date().toISOString().slice(0, 10);

const robots = `User-agent: *
Allow: /

Sitemap: ${SITE}/sitemap.xml
`;

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE}/</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>${SITE}/viewer</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>
  <url><loc>${SITE}/paste</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>
  <url><loc>${SITE}/talk</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>
  <url><loc>${SITE}/sharing</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>
  <url><loc>${SITE}/docs</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>
  <url><loc>${SITE}${PRICING_PATH}</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>
  <url><loc>${SITE}/privacy</loc><lastmod>${today}</lastmod><changefreq>yearly</changefreq><priority>0.2</priority></url>
  <url><loc>${SITE}/terms</loc><lastmod>${today}</lastmod><changefreq>yearly</changefreq><priority>0.2</priority></url>
</urlset>
`;

const llms = `# readm3

> A terminal markdown reader. A file browser on the left, the rendered document on the
> right. Runs on Bun and Node, built on HQTUI, MIT licensed, currently v${VERSION}.

## What it is

readm3 opens a directory of markdown files and renders them in the terminal in truecolor.
CSV and TSV files open as a grid with a cell cursor, sort, row filter, row sheet and column
statistics. The browser pane shows only markdown and tables, prunes directories with nothing beneath them, never
walks node_modules, and sorts README first. The reader pane renders headings, emphasis,
inline code, links, fenced and indented code blocks, nested and task lists, blockquotes,
tables with per-column alignment, rules, images as labelled placeholders, and YAML front
matter.

## Read a document at a URL

\`GET ${SITE}/api/v1/read?url=<url>\` (or POST {url, maxChars}) returns the text of a PDF,
web page, office document, EPUB or text file as JSON: title, kind, pages, chars, truncated,
text. The hosted MCP server at ${SITE}/mcp (Streamable HTTP, no login) has one tool,
read_url. No account: 20 reads an hour per address, then 402 with an x402 offer for a $1
day pass (${SITE}/read/pass). The CLI is \`readm3 read URL\`.

## Install

    curl -fsSL ${SITE}/install.sh | sh

The script installs under ~/.local, never asks for sudo, and fetches a private Node if needed.
Or install the package directly:

    bun add -g @profullstack/readm3
    npm install -g @profullstack/readm3

Or run it without installing with bunx or npx.

## Print mode

\`readm3 --print FILE\` renders to stdout and exits, so it works in a pipe and as a cat for
markdown. Color is on for a terminal and off for a pipe; NO_COLOR and FORCE_COLOR are
honored, and --color always|never|auto overrides.

## As a library

renderMarkdown(source, width) returns lines of spans carrying a semantic role such as h1,
code, link or quote rather than a color, so a document can be re-themed without being
re-parsed. scan() and files() expose the pruned file tree. Both are pure and need no
terminal.

## Links

- Editor: ${SITE}/viewer (installable, offline text editor for Markdown and code: multiple cursors, find and replace, Ctrl+P quick open, command palette, saves back to files on disk)
- Desktop app: ${REPO}/releases/latest (the same editor for Linux as AppImage and Flatpak, macOS dmg, Windows installer); \`readm3 edit PATH...\` opens files and folders in it
- Summaries: Summarize in ${SITE}/viewer, or POST /api/v1/summaries/document { path, text } signed in (10 free documents a week, then pay as you go)
- Excel: .xlsx and .xlsm open in ${SITE}/viewer and the desktop app with sheets, charts and cell editing (formulas recalculated on the device); the terminal reader and \`readm3 --print book.xlsx\` read them; MCP table_query takes a workbook with \`sheet\`
- Tables: CSV and TSV (also .tab, .psv) open as a sortable, filterable grid in the terminal reader (hqtui data grid), ${SITE}/viewer, the desktop app and paste links; \`readm3 --print data.csv\` prints an aligned table. Filter language: free text, col:text, col=v, col!=v, col>n, col<=n, !negate, #3 for the third column
- Document codes: every share link has a six-digit code that lasts as long as the link (optional expiry); ${SITE}/c/<code> or GET /api/v1/codes/<code> opens it read-only, no account (for voice: "open document 437301")
- Ask AI: ${SITE}/talk, or Ask AI in ${SITE}/viewer: questions about a file, a folder or the workspace; POST /api/v1/ask { question, files: [{ path, text }], history? } signed in; asked for a spreadsheet or charts it returns file { name, mime, data (base64 .xlsx) } made from the table in the question or files, free (otherwise 10 free questions a day, then pay as you go)
- Pricing: ${SITE}${PRICING_PATH} (what is free, and the current price of everything sold: top-ups, storage over the free allowance, AI summaries and answers, passes for agents and crawlers)
- Paste: ${SITE}/paste (anonymous pastes of any text, PDF or image behind an expiring secret link; CLI, curl, API and MCP examples)
- Site: ${SITE}
- Source: ${REPO}
- Package: ${NPM}
- Built on: ${HQTUI}
`;

const favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="12" fill="#05070a"/>
  <rect x="8" y="8" width="18" height="48" rx="3" fill="#101720"/>
  <path d="M13 18h8M13 26h8M13 34h6" stroke="#5fd7ff" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M32 18h20M32 27h20M32 36h14M32 45h18" stroke="#c8d3e0" stroke-width="3" stroke-linecap="round"/>
  <path d="M32 18h20" stroke="#ffd75f" stroke-width="3" stroke-linecap="round"/>
</svg>
`;

/* ----------------------------------------------------------------- emit --- */

function write(name: string, body: string): void {
  const target = join(out, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

if (existsSync(out)) rmSync(out, { recursive: true });
mkdirSync(out, { recursive: true });

const css = readFileSync(join(here, "assets", "styles.css"), "utf8").replace(
  "/* THEMES */",
  themeBlocks(),
);

write("index.html", home());
write("docs/index.html", docs());
write("sharing/index.html", shell({
  title: "Sharing, teams, API and MCP — readm3",
  description: "Edit and share Markdown with view/edit permissions, version history, organizations, teams, CLI, API and MCP.",
  path: "/sharing",
  main: `<section class="hero hero-tight"><p class="eyebrow">Working together</p><h1>Editing, sharing, and your tools.</h1>${INSTALL_BOX}<p class="lede">The same documents and permissions, wherever you work.</p></section>${pane({ title: "sharing.md", body: render(readFileSync(join(here, "content/sharing.md"), "utf8"), 100), percent: "100%" })}`,
  jsonLd: { "@context": "https://schema.org", "@type": "TechArticle", headline: "Markdown sharing, teams, CLI, API and MCP" },
}));
write("privacy/index.html", shell({
  title: "Privacy Policy | readm3",
  description: "What readm3 stores, why, and who else is involved, including its API and MCP server.",
  path: "/privacy",
  main: privacyMain(SITE),
  jsonLd: { "@context": "https://schema.org", "@type": "WebPage", name: "Privacy Policy", url: `${SITE}/privacy` },
}));
write("terms/index.html", shell({
  title: "Terms of Service | readm3",
  description: "The terms for using readm3, its API and its MCP server.",
  path: "/terms",
  main: termsMain(SITE),
  jsonLd: { "@context": "https://schema.org", "@type": "WebPage", name: "Terms of Service", url: `${SITE}/terms` },
}));
write("styles.css", css);
write("robots.txt", robots);
write("sitemap.xml", sitemap);
write("llms.txt", llms);
write("favicon.svg", favicon);
write("pfs-footer.json", JSON.stringify(FOOTER_OPTIONS));
write(".well-known/openwebring.json", JSON.stringify({
  openwebring: "0.1",
  site: { url: "https://readm3.com/", name: "readm3" },
  made_by: "both",
  rings: [{ ring: "https://rssamplifier.com/ring/profullstack", slug: "readm3-com" }],
}, null, 2) + "\n");
cpSync(join(here, "assets", "app.js"), join(out, "app.js"));
// The CLI installer: curl -fsSL https://readm3.com/install.sh | sh
cpSync(join(here, "assets", "install.sh"), join(out, "install.sh"));

// Browser assets are content-addressed so existing workers and open tabs stay
// coherent across deploys. Local document contents never enter this cache.
function asset(name: string, body: string): string {
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const dot = name.lastIndexOf(".");
  const path = `viewer-assets/${name.slice(0, dot)}-${hash}${name.slice(dot)}`;
  write(path, body);
  return `/${path}`;
}
const seed = asset("documents.json", JSON.stringify({
  name: "readm3 / getting started",
  active: "Welcome.md",
  documents: [
    { path: "Welcome.md", source: readFileSync(join(here, "content/welcome.md"), "utf8") },
    { path: "README.md", source: readFileSync(join(root, "README.md"), "utf8") },
    { path: "examples/demo.md", source: readFileSync(join(here, "content/demo.md"), "utf8") },
  ],
}));
// The spreadsheet engine (sk33p, WebAssembly) is fetched the first time a workbook is edited.
const engineWasm = readFileSync(join(root, "node_modules/@profullstack/sk33p-engine/dist/sk33p.wasm"));
const engineAsset = `/viewer-assets/sk33p-${createHash("sha256").update(engineWasm).digest("hex").slice(0, 12)}.wasm`;
mkdirSync(join(out, "viewer-assets"), { recursive: true });
writeFileSync(join(out, engineAsset), engineWasm);
// Split: the editor (CodeMirror) and each language grammar are chunks fetched on first
// use, so reading a document never downloads them. Chunks import the entry back by its
// name, so Bun names (and hashes) every file itself and the seed URL goes in by define.
const bundled = await Bun.build({
  entrypoints: [join(here, "viewer.ts")], target: "browser", minify: true, splitting: true,
  naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
  // The engine's loader imports this only when it finds itself in Node.
  external: ["module"],
  define: { __SEED_URL__: JSON.stringify(seed), __ENGINE_WASM__: JSON.stringify(engineAsset) },
});
if (!bundled.success) throw new AggregateError(bundled.logs, "Viewer build failed");
const chunks: string[] = [];
let script = "";
// The player's streaming engines (hls.js, mpegts.js: ~880 KB) load only for an HLS or
// MPEG-TS source, which readm3 never plays (audio and MP4 use the browser's own decoder),
// so they stay out of the offline precache rather than ride along with every install.
const streamingEngine = (text: string) => /hls\.js version|mpegts\.js\.LICENSE/.test(text);
for (const output of bundled.outputs) {
  const path = `/viewer-assets/${output.path.replace(/^\.\//, "")}`;
  const text = await output.text();
  write(path.slice(1), text);
  if (output.kind === "entry-point") script = path; else if (!streamingEngine(text)) chunks.push(path);
}
// The media player's own control bar (@profullstack/player) rides along with the editor's styles.
const playerCss = readFileSync(join(root, "node_modules/@profullstack/player/dist/player.css"), "utf8");
const viewerCss = asset("viewer.css", `${readFileSync(join(here, "assets/viewer.css"), "utf8")}\n${playerCss}`);
const accountBundle = await Bun.build({ entrypoints: [join(here, "account.ts")], target: "browser", minify: true });
if (!accountBundle.success) throw new AggregateError(accountBundle.logs, "Account build failed");
const accountScript = asset("account.js", await accountBundle.outputs[0].text());
const accountCss = asset("account.css", readFileSync(join(here, "assets/account.css"), "utf8"));
// The shared @profullstack/profile fields: asked for when creating an account (the
// form's own email box is the email) and editable on the account panel. The
// company-from-work-email helper is a file because the page allows no inline script.
const profileFields = PROFILE_COLUMNS.filter(name => name !== "email");
const profileScript = asset("profile.js", PROFILE_ENHANCE_SCRIPT);
write("account/index.html", readFileSync(join(here, "assets/account.html"), "utf8")
  .replace("__ACCOUNT_SCRIPT__", accountScript).replace("__ACCOUNT_STYLES__", accountCss)
  .replace("__PROFILE_SCRIPT__", profileScript)
  .replace("__SIGNUP_FIELDS__", renderProfileFields({ fields: profileFields, idPrefix: "signup-" }))
  .replace("__DETAILS_FIELDS__", renderProfileFields({ fields: profileFields, idPrefix: "details-", importOpenProfile: true })));
// readm3.com/checkout (server/checkout.ts): the site page around the Add funds form. The
// stylesheet and the one-file browser script are @profullstack/checkout's own, served
// from here; the server puts the form where CHECKOUT_SLOT is, per request.
const checkoutPackage = join(root, "node_modules/@profullstack/checkout");
const checkoutCss = asset("checkout.css", `${readFileSync(join(checkoutPackage, "checkout.css"), "utf8")}\n${readFileSync(join(here, "assets/checkout.css"), "utf8")}`);
const checkoutScript = asset("checkout.js", readFileSync(join(checkoutPackage, "dist/browser.js"), "utf8"));
write("checkout/index.html", shell({
  title: "Add funds | readm3",
  description: "Add to your readm3 balance: pay as you go for AI summaries and storage over the free allowance.",
  path: CHECKOUT_PATH,
  main: CHECKOUT_SLOT,
  app: true,
  head: `<link rel="stylesheet" href="${checkoutCss}">\n<script type="module" src="${checkoutScript}"></script>`,
}));
// readm3.com/pricing (server/pricing.ts): the site page around the price list. The server
// fills PRICING_SLOT per request from what charges each price, so no number is baked in here.
write("pricing/index.html", shell({
  title: "Pricing | readm3",
  description: "What readm3 costs: what is free, the top-up packs, storage over the free allowance, AI summaries and answers, and passes for agents and crawlers.",
  path: PRICING_PATH,
  main: `${PRICING_SLOT}\n${storageComparison()}`,
  jsonLd: { "@context": "https://schema.org", "@type": "WebPage", name: "Pricing", url: `${SITE}${PRICING_PATH}` },
}));
const sharedCss = asset("styles.css", css);
const adminCss = asset("admin.css", readFileSync(join(here, "assets/admin.css"), "utf8"));
const adminBundle = await Bun.build({ entrypoints: [join(here, "admin.ts")], target: "browser", minify: true });
if (!adminBundle.success) throw new AggregateError(adminBundle.logs, "Admin build failed");
const adminScript = asset("admin.js", await adminBundle.outputs[0].text());
write("admin/index.html", readFileSync(join(here, "assets/admin.html"), "utf8")
  .replace("__STYLES__", sharedCss).replace("__VIEWER_STYLES__", viewerCss)
  .replace("__ADMIN_STYLES__", adminCss).replace("__ADMIN_SCRIPT__", adminScript));
const viewerHtml = readFileSync(join(here, "assets/viewer.html"), "utf8")
  .replace("__STYLES__", sharedCss).replace("__VIEWER_STYLES__", viewerCss)
  .replace("__VIEWER_SCRIPT__", script).replace("__ADMIN_STYLES__", adminCss)
  .replace("__THEMES__", themeList.map((entry) => `<option value="${escape(entry.name)}">${escape(entry.name)}</option>`).join(""));
write("viewer/index.html", viewerHtml);

// readm3.com/paste: the front door to anonymous pastes. A site page (nav, footer,
// styles) with a small bundle for the form; everything it does is the public API.
const pasteBundle = await Bun.build({ entrypoints: [join(here, "paste.ts")], target: "browser", minify: true });
if (!pasteBundle.success) throw new AggregateError(pasteBundle.logs, "Paste page build failed");
const pasteScript = asset("paste.js", await pasteBundle.outputs[0].text());
function pastePage(): string {
  const cli = codeBlock("CLI", [
    "npm i -g @profullstack/readm3",
    "",
    "# prints https://readm3.com/p/<token>",
    "readm3 paste notes.md",
    "# any file: the extension decides the language",
    "readm3 paste config.json",
    "# no name: the content is sniffed (YAML here)",
    "kubectl get pods -o yaml | readm3 paste",
    "# a PDF or image is shown as itself",
    "readm3 paste spec.pdf",
    "readm3 paste app.log --expires 1h --title crash.log",
    "readm3 paste get https://readm3.com/p/<token> --raw",
    "readm3 paste delete https://readm3.com/p/<token>",
  ]);
  const curl = codeBlock("curl", [
    "# a file from disk: its name decides the language",
    "curl -s -F file=@app.log https://readm3.com/api/v1/pastes",
    "# any type: logs, code, config, Markdown, a PDF or image",
    "curl -s -F file=@spec.pdf -F expiresIn=1d \\",
    "  https://readm3.com/api/v1/pastes",
    "# or the bare bytes, with the name in the query",
    "tail -n 500 app.log | curl -s --data-binary @- \\",
    "  'https://readm3.com/api/v1/pastes?title=app.log&expiresIn=1h'",
    "",
    "# create from JSON: any text; the language is detected,",
    "# title and expiresIn (1h, 1d, 7d, 30d) are optional",
    "curl -s https://readm3.com/api/v1/pastes \\",
    "  -H 'content-type: application/json' \\",
    "  -d '{\"source\":\"{\\\"live\\\":true}\",\"title\":\"status.json\"}'",
    "# → {\"url\":\"https://readm3.com/p/<token>\",",
    "#    \"raw\":\"https://readm3.com/p/<token>/raw\",",
    "#    \"language\":\"json\",\"mime\":\"application/json\",…}",
    "",
    "# the text itself, always text/plain",
    "curl https://readm3.com/p/<token>/raw",
    "# the file with its own type and name",
    "curl -OJ 'https://readm3.com/p/<token>/raw?download=1'",
    "",
    "# the paste as JSON: title, source, language, mime, expiresAt",
    "curl https://readm3.com/api/v1/pastes/<token>",
    "",
    "# gone for everyone",
    "curl -X DELETE https://readm3.com/api/v1/pastes/<token>",
  ]);
  const api = codeBlock("API", [
    "POST   /api/v1/pastes",
    "       { source, title?, expiresIn?, language? }",
    "       or a file: multipart (-F file=@x) or raw",
    "       bytes, options in the query string",
    "GET    /api/v1/pastes/<token>        the paste as JSON",
    "GET    /api/v1/pastes/<token>/raw    the text, or the bytes",
    "                                     of a PDF or image",
    "DELETE /api/v1/pastes/<token>        delete by link",
    "",
    "256 KB per paste. 10 creates a minute per address.",
    "Only the hash of the token is stored: a lost link is gone.",
    "A PDF or image is sent as base64 with its file name.",
  ]);
  const mcp = codeBlock("MCP", [
    "readm3 mcp        # stdio server; add it to your agent",
    "",
    "paste_create { source, title?, expiresIn?, language? }",
    "             → url, raw, title, language, expiresAt",
    "paste_get    { url }  → title, source, language, mime",
    "paste_delete { url }",
  ]);
  const main = `<section class="hero hero-tight">
  <p class="eyebrow">Paste</p>
  <h1>Paste anything.<br>Get a private link.</h1>
  ${INSTALL_BOX}
  <p class="lede">Text of any kind, a PDF or an image, behind a secret link. No account.
  Markdown renders as a document, code is highlighted and folds, and the link expires when
  you say. Only a hash of the secret is kept, so nobody can list or find it.</p>
</section>
<section class="section paste-section">
  <div class="paste-grid">
    <form id="paste-form" class="paste-form" novalidate>
      <label class="paste-drop" id="paste-drop"><span class="visually-hidden">Paste text or drop a file</span><textarea id="paste-source" placeholder="Paste text here, or drop a file on this box…" spellcheck="false" autofocus></textarea></label>
      <div class="paste-row">
        <label class="grow">File name (optional)<input id="paste-title" placeholder="notes.md, config.json, deploy.sh…" maxlength="200" autocomplete="off"></label>
        <label>Expires<select id="paste-expires"><option value="1h">1 hour</option><option value="1d">1 day</option><option value="7d" selected>7 days</option><option value="30d">30 days</option></select></label>
        <label class="paste-file"><input type="file" id="paste-file" hidden><span class="ghost">Choose a file</span></label>
      </div>
      <p class="paste-meta" id="paste-meta">The language is detected from the name or the content. Up to 256 KB.</p>
      <div id="paste-sensitive" role="status" aria-live="polite" hidden></div>
      <p class="error" id="paste-error" role="alert"></p>
      <div class="cta"><button class="ghost primary" id="paste-submit" type="submit">Create private link</button><span class="paste-meta">Ctrl / ⌘ Enter</span></div>
    </form>
    <div id="paste-result" class="paste-result" hidden></div>
    <aside class="paste-open" aria-label="Open a paste">
      <h2>Open a paste</h2>
      <form id="open-form"><input id="open-input" placeholder="https://readm3.com/p/…" aria-label="Paste link or token" autocomplete="off"><button class="ghost" type="submit">Open</button></form>
      <p class="error" id="open-error" role="alert"></p>
      <p>A paste page shows the file with Copy, Raw and Download, and Delete for whoever holds the link. Anonymous is the point; an account is optional. <a href="/admin">Sign in</a> and use Share in the <a href="/viewer">editor</a> when a file should keep editors and history instead.</p>
    </aside>
  </div>
</section>
<section class="section">
  <div class="section-head"><h2>From the terminal, a script, or an agent</h2>
  <p>The page above is a form over one endpoint. Everything it does, these do too.</p></div>
  <div class="example-grid">${cli}${curl}${api}${mcp}</div>
</section>
<script type="module" src="${pasteScript}"></script>`;
  return shell({
    title: "Paste anything, get a private link — readm3",
    description: "Paste text, code, JSON, a PDF or an image behind a secret link with no account. Markdown renders, code is highlighted and folds, and the link expires. CLI, curl, API and MCP examples.",
    path: "/paste",
    main,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: "readm3 paste",
      url: `${SITE}/paste`,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Any",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      description: "Anonymous pastes of any text, PDF or image behind an expiring secret link.",
    },
  });
}
write("paste/index.html", pastePage());
for (const size of [192, 512]) cpSync(join(here, `assets/icon-${size}.png`), join(out, `viewer-assets/icon-${size}.png`));
write("viewer.webmanifest", JSON.stringify({
  id: "/viewer", name: "readm3 — text editor", short_name: "readm3",
  description: "A plain, fast text editor for Markdown and code. Opens files from disk, saves back to them, and works offline.",
  start_url: "/viewer", scope: "/", display: "standalone",
  background_color: "#05070a", theme_color: "#05070a", lang: "en",
  icons: [192, 512].map((size) => ({ src: `/viewer-assets/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" })),
  // Installed, readm3 is offered in the system's "Open with" for every text kind it knows.
  file_handlers: [{
    action: "/viewer",
    accept: { "text/plain": [...new Set(LANGUAGES.flatMap((language) => language.extensions.map((extension) => `.${extension}`)))] },
    launch_type: "single-client",
  }],
}));
// The site-wide manifest: every page but the editor links it, so readm3.com installs from its homepage.
write("manifest.webmanifest", JSON.stringify({
  id: "/", name: "readm3", short_name: "readm3",
  description: "Markdown editing and sharing for people and teams.",
  start_url: "/", scope: "/", display: "standalone",
  background_color: "#05070a", theme_color: "#05070a", lang: "en",
  icons: [192, 512].flatMap((size) => ["any", "maskable"].map((purpose) => ({ src: `/viewer-assets/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose }))),
}));
const precache = ["/viewer", script, ...chunks, engineAsset, viewerCss, sharedCss, adminCss, seed, "/viewer.webmanifest", "/favicon.svg", "/viewer-assets/icon-192.png", "/viewer-assets/icon-512.png"];
const cacheVersion = createHash("sha256").update(viewerHtml + precache.join("|")).digest("hex").slice(0, 16);
write("viewer-sw.js", readFileSync(join(here, "assets/viewer-sw.js"), "utf8")
  .replace("__CACHE_NAME__", `readm3-viewer-${cacheVersion}`).replace("__PRECACHE__", JSON.stringify(precache)));

console.log(`built readm3.com v${VERSION} into ${out} (${themeList.length} themes)`);
