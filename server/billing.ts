/**
 * Pay-as-you-go AI summaries: of how a file changed, and of a whole document.
 *
 * A signed-in account holds a prepaid balance (topped up through CoinPay) in a
 * ledger of signed micro-dollar amounts; the balance is their sum. Each summary is
 * priced at what the model call actually cost times a multiplier, and the multiplier
 * is the price experiment: every account is assigned once, deterministically, to
 * one arm, so a person always sees one price and the arms can be compared on
 * top-ups, summaries and revenue (GET /billing/experiment, admins only).
 *
 * A change summary gives the model only the changed hunks (src/diff.ts), never the whole
 * file. A document summary gives it the document, cut to a budget; the first few each
 * week are free (FREE_DOCUMENTS_PER_WEEK), then they are charged like any other.
 *
 * c0mpute writes text summaries; Claude and then OpenAI are the fallbacks, and the only
 * readers of an attached PDF or image, which c0mpute cannot take.
 *
 * Every summary is kept per account, keyed by a hash of exactly what the model was given,
 * so the same document (or change) asked for again is answered from the cache: no call,
 * no charge, no free summary used. A kept summary can be read aloud (ElevenLabs); its
 * audio is kept too, so it is paid for once and replays free.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { C0mputeProvider } from "@profullstack/ai-providers";
import { createHash } from "node:crypto";
import { diffLines, type Diff } from "../src/diff.ts";
import { binaryType } from "../src/code.ts";
import { documentText, extractable } from "./extract.ts";
import { HttpError, id, now, type Store, type User } from "./store.ts";
import { chooseTables, findTables, wantsWorkbook, workbookAnswer } from "./workbook.ts";

export const BILLING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS billing_ledger (id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('topup','charge','refund')), amountMicros INTEGER NOT NULL, ref TEXT UNIQUE, arm TEXT, detail TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS billing_ledger_user ON billing_ledger(userId,createdAt);
  CREATE TABLE IF NOT EXISTS pricing_arms (userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, arm TEXT NOT NULL, assignedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS summary_cache (id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, keyHash TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, summary TEXT NOT NULL, model TEXT NOT NULL, createdAt TEXT NOT NULL, UNIQUE(userId,keyHash));
  CREATE TABLE IF NOT EXISTS summary_audio (summaryId TEXT PRIMARY KEY REFERENCES summary_cache(id) ON DELETE CASCADE, voice TEXT NOT NULL, chars INTEGER NOT NULL, audio BLOB NOT NULL, createdAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS summary_audio_day ON summary_audio(createdAt);
`;

/** The price experiment: each arm's multiple of the model's real cost. */
export const ARMS = { "2x": 2, "4x": 4 } as const;
export type Arm = keyof typeof ARMS;
const ARM_NAMES = Object.keys(ARMS) as Arm[];

/** How a c0mpute answer is recorded: the peer model varies by node, the price does not. */
export const C0MPUTE_MODEL = "c0mpute";
/** Micro-dollars per token for each model the summaries may use (Anthropic list prices). */
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  // The OpenAI fallback (OpenAI list prices).
  "gpt-5.2": { input: 1.75, output: 14 },
  "gpt-5-mini": { input: 0.25, output: 2 },
  // c0mpute bills per job. Rates fitted to its ledger on 2026-11-07: about 40 micro-dollars
  // for a short answer, 527 for 4,700 tokens.
  [C0MPUTE_MODEL]: { input: 0.05, output: 0.11 },
};
export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-5.2";
/** Whole-document summaries each account gets free per week (Monday 00:00 UTC to the next). */
export const FREE_DOCUMENTS_PER_WEEK = 10;
/** Ask AI questions each account gets free per UTC day. */
export const FREE_QUESTIONS_PER_DAY = 10;
/** Text of the files one question may carry, and the earlier turns it may repeat. */
export const MAX_ASK_CHARS = 400 * 1024;
export const MAX_ASK_FILES = 500;
export const MAX_QUESTION_CHARS = 4_000;
export const MAX_ASK_TURNS = 10;
/** Longest text sent per side, and the most of the diff the model is shown. */
export const MAX_SOURCE = 400 * 1024;
/** The largest PDF or office file a summary reads, and the largest image (the models' own per-image cap). */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 3_750_000;
/** Images the models read as they are; the editor converts any other kind to PNG first. */
export const MODEL_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_OUTPUT_TOKENS = 2_000;
/** What c0mpute reads in one call; a node read 40,000 characters and answered in a minute (measured 2026-12-24). */
export const C0MPUTE_MAX_PROMPT_CHARS = 40_000;
/** A document or a diff in a summary, leaving room for its heading, so c0mpute can always take it. */
const MAX_PROMPT_CHARS = 38_000;
const C0MPUTE_MAX_OUTPUT_TOKENS = 450;
const C0MPUTE_TIMEOUT_MS = 270_000;

export type Usage = { input_tokens: number; output_tokens: number };
/**
 * One model call: the prompt in, the text and token usage out, and which model answered
 * (so the price follows the fallback). Injected so tests never call the API.
 */
export type Summarize = (system: string, prompt: string, attachment?: Attachment) => Promise<{ text: string; usage: Usage; refused: boolean; model?: string }>;
/** A PDF or image the model reads itself, sent beside the prompt as base64. */
export type Attachment = { mime: string; data: string; name: string };

/** Text to speech: the words in, MP3 bytes out. Injected so tests never call the API. */
export type Speak = (text: string) => Promise<Uint8Array>;
/** Matilda, a premade "knowledgeable, professional" narration voice; READM3_TTS_VOICE picks another. */
export const DEFAULT_VOICE = "XrExE9yKIg1WjnnlVkGX";
export const DEFAULT_TTS_MODEL = "eleven_flash_v2_5";
/** What a spoken character costs us on ElevenLabs (Flash is half a credit a character), in micro-dollars. */
export const TTS_MICROS_PER_CHAR = 100;
/** Characters read aloud per day across the whole server, so the ElevenLabs plan cannot run dry. */
export const TTS_DAILY_CHARS = 5_000;
const MAX_SPOKEN = 2_500;

export function elevenlabsSpeaker(apiKey: string, voice = DEFAULT_VOICE, model = DEFAULT_TTS_MODEL, fetchImpl: typeof fetch = fetch): Speak {
  return async (text) => {
    const response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "content-type": "application/json", "xi-api-key": apiKey, accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: model }),
    });
    if (!response.ok) throw new Error(`ElevenLabs ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return new Uint8Array(await response.arrayBuffer());
  };
}

/** A summary as it should be heard: bullet marks dropped, cut to a length worth listening to. */
export function spokenText(summary: string): string {
  return summary.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "").replace(/\n{2,}/g, "\n").trim().slice(0, MAX_SPOKEN);
}

export function anthropicSummarizer(apiKey: string, model: string): Summarize {
  const client = new Anthropic({ apiKey });
  return async (system, prompt, attachment) => {
    const file = attachment && (attachment.mime === "application/pdf"
      ? { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: attachment.data } }
      : { type: "image" as const, source: { type: "base64" as const, media_type: attachment.mime as "image/png", data: attachment.data } });
    const response = await client.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      // A short abstract of a diff is simple work; low effort keeps the cost (and price) small.
      output_config: { effort: "low" },
      system,
      messages: [{ role: "user", content: file ? [file, { type: "text", text: prompt }] : prompt }],
    });
    const text = response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("").trim();
    return { text, usage: response.usage, refused: response.stop_reason === "refusal", model };
  };
}

/** The same call on OpenAI's chat completions; current models take max_completion_tokens, not max_tokens. */
export function openaiSummarizer(apiKey: string, model: string, fetchImpl: typeof fetch = fetch): Summarize {
  return async (system, prompt, attachment) => {
    const url = attachment && `data:${attachment.mime};base64,${attachment.data}`;
    const file = attachment && (attachment.mime === "application/pdf"
      ? { type: "file", file: { filename: attachment.name, file_data: url } }
      : { type: "image_url", image_url: { url } });
    const response = await fetchImpl("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        reasoning_effort: "low",
        messages: [{ role: "system", content: system }, { role: "user", content: file ? [file, { type: "text", text: prompt }] : prompt }],
      }),
    });
    if (!response.ok) throw new Error(`OpenAI ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const data = await response.json() as { choices?: { message?: { content?: string | null; refusal?: string | null } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const message = data.choices?.[0]?.message;
    return {
      text: (message?.content ?? "").trim(),
      usage: { input_tokens: data.usage?.prompt_tokens ?? 0, output_tokens: data.usage?.completion_tokens ?? 0 },
      refused: !!message?.refusal,
      model,
    };
  };
}

/**
 * The same call on c0mpute, for what a peer node can finish inside nginx's 300 s read
 * timeout: it writes about 2 tokens a second. Callers cut their text to fit. An attachment or a longer prompt throws, so
 * the fallback chain takes it.
 */
export function c0mputeSummarizer(provider: Pick<C0mputeProvider, "generate">): Summarize {
  return async (system, prompt, attachment) => {
    if (attachment) throw new Error("c0mpute reads no attachments");
    if (prompt.length > C0MPUTE_MAX_PROMPT_CHARS) throw new Error(`prompt over ${C0MPUTE_MAX_PROMPT_CHARS} characters`);
    const { text, usage } = await provider.generate({ system, user: prompt, maxTokens: C0MPUTE_MAX_OUTPUT_TOKENS, timeoutMs: C0MPUTE_TIMEOUT_MS });
    return {
      text: text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim(),
      usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens },
      refused: false,
      model: C0MPUTE_MODEL,
    };
  };
}

/**
 * Tries each provider in turn and returns the first answer. A failed call (no credits,
 * an outage, a bad key) moves on to the next; the reason is logged server-side only.
 */
export function fallbackSummarizer(providers: { name: string; summarize: Summarize }[]): Summarize | null {
  if (!providers.length) return null;
  return async (system, prompt, attachment) => {
    let last: unknown;
    for (const provider of providers) {
      try { return await provider.summarize(system, prompt, attachment); }
      catch (error) { last = error; console.error(`summary: ${provider.name} failed:`, error instanceof Error ? error.message : error); }
    }
    throw last;
  };
}

export const costMicros = (model: string, usage: Usage) => {
  const price = MODEL_PRICES[model] ?? MODEL_PRICES[DEFAULT_MODEL]!;
  return usage.input_tokens * price.input + usage.output_tokens * price.output;
};
export const priceMicros = (cost: number, arm: Arm) => Math.ceil(cost * ARMS[arm]);

export const SYSTEM = `You describe how a file changed between two versions, for its owner's history.
Write a one or two sentence abstract of what changed and what it means, then up to three short bullet points naming the specific changes (values, keys, functions, sections).
Be concrete and literal; say "values changed" rather than guessing why. Plain text, no heading, no preamble.`;

export const DOCUMENT_SYSTEM = `You summarize a document for the person reading it.
Write a two or three sentence abstract of what the document is and says, then up to five short bullet points with its key points, decisions, numbers or steps.
Be concrete and stay with what the document says; do not add advice of your own. Plain text, no heading, no preamble.`;

export const ASK_SYSTEM = `You answer questions about the person's own files, which are given to you below with their paths.
Answer from what the files say; quote or name the file (by path) a fact comes from. If the files do not answer the question, say so plainly instead of guessing.
Be direct and concise. Plain text; short lists are fine.`;

/** The prompt for one question: every file under its path, then the conversation so far, then the question. */
export function askPrompt(files: { path: string; text: string }[], history: { question: string; answer: string }[], question: string, skipped = 0): string {
  const parts = files.map((file) => `=== ${file.path} ===\n${file.text}\n`);
  if (skipped) parts.push(`(${skipped.toLocaleString("en-US")} more file(s) were left out: too large, or not text.)\n`);
  for (const turn of history) parts.push(`Earlier question: ${turn.question}\nYour answer: ${turn.answer}\n`);
  parts.push(`Question: ${question}`);
  return parts.join("\n");
}

/** Added to ASK_SYSTEM when a spreadsheet is wanted and nothing sent holds a table to make it from. */
const TABLE_SYSTEM = `
The person wants a spreadsheet. Answer with one Markdown table of the data that answers them: a header row, then one row per item, each number alone in its cell. Take every value from the files; if they do not hold the data, say so and write no table.`;

const EXCERPT_CHARS = 1_000;
const PARTIAL = "(These files are longer than one question can read, so this comes from the parts closest to your question. Ask about one file or a smaller folder for a full reading.)";

/**
 * The same question cut to what c0mpute reads: the pieces of the files that share the
 * most, and the rarest, words with the question, in their own order, and the last turn.
 */
export function excerptPrompt(files: { path: string; text: string }[], history: { question: string; answer: string }[], question: string, budget = C0MPUTE_MAX_PROMPT_CHARS): string {
  const pieces: { file: number; path: string; text: string; words: Set<string>; score: number }[] = [];
  const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  for (const [file, { path, text }] of files.entries()) {
    for (let at = 0; at < text.length;) {
      const line = text.lastIndexOf("\n", at + EXCERPT_CHARS);
      const end = at + EXCERPT_CHARS >= text.length ? text.length : line > at ? line + 1 : at + EXCERPT_CHARS;
      const piece = text.slice(at, end);
      pieces.push({ file, path, text: piece, words: wordsOf(`${path} ${piece}`), score: 0 });
      at = end;
    }
  }
  const last = history.slice(-1).map((turn) => ({ question: turn.question.slice(0, 500), answer: turn.answer.slice(0, 1_500) }));
  for (const word of wordsOf(question)) {
    const holding = pieces.filter((piece) => piece.words.has(word));
    for (const piece of holding) piece.score += Math.log(1 + pieces.length / holding.length);
  }
  const kept = new Set<(typeof pieces)[number]>();
  let room = budget - askPrompt([], last, question).length - 200;
  for (const piece of [...pieces].sort((a, b) => b.score - a.score)) {
    const size = piece.text.length + piece.path.length + 20;
    if (size <= room) { kept.add(piece); room -= size; }
  }
  const parts = pieces.filter((piece) => kept.has(piece)).map(({ path, text }) => ({ path, text }));
  return `(Excerpts: the files are longer than this.)\n${askPrompt(parts, last, question)}`;
}

/**
 * The prompt for a whole document: its name, and its text cut to the budget with a note
 * saying so. `note` says where the text came from when it was read out of a file.
 */
export function documentPrompt(path: string, text: string, note = ""): string {
  const body = text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
  const cut = body.length < text.length ? `\n\n(Only the first ${MAX_PROMPT_CHARS.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters are shown.)` : "";
  return `File: ${path}\n${note ? `(${note})\n` : ""}\n${body}${cut}\n`;
}

/** The prompt beside an attached PDF or image: its name, and what to do with a picture. */
export function attachmentPrompt(path: string, mime: string): string {
  return mime === "application/pdf"
    ? `File: ${path}\n\nSummarize the attached PDF.`
    : `File: ${path}\n\nThe attached image is the document. Describe what it shows, and summarize any text, chart or diagram in it.`;
}

/** The Monday 00:00 UTC that starts the free week holding `at`. */
export function weekStart(at = new Date()): Date {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  return start;
}

/** The prompt: the file's name, the size of the change, and its hunks, cut to a budget. */
export function prompt(path: string, diff: Diff): string {
  const head = `File: ${path}\nChange: +${diff.added} -${diff.removed} lines in ${diff.hunks.length} place(s).\n`;
  let body = "";
  let shown = 0;
  for (const hunk of diff.hunks) {
    const block = `@@ old line ${hunk.oldStart}, new line ${hunk.newStart}\n${hunk.removed.map((line) => `- ${line}`).join("\n")}${hunk.removed.length && hunk.added.length ? "\n" : ""}${hunk.added.map((line) => `+ ${line}`).join("\n")}\n`;
    if (body.length + block.length > MAX_PROMPT_CHARS) break;
    body += block;
    shown++;
  }
  const cut = shown < diff.hunks.length ? `\n(${diff.hunks.length - shown} more change(s) not shown.)\n` : "";
  return `${head}\n${body || "(The change is too large to show line by line.)\n"}${cut}`;
}

export class Billing {
  /** One summary at a time per account, so two requests cannot both spend the same balance. */
  private running = new Set<string>();
  constructor(
    private store: Store, private summarize: Summarize | null, readonly model = DEFAULT_MODEL, readonly freePerWeek = FREE_DOCUMENTS_PER_WEEK,
    private speak: Speak | null = null, readonly speech = { voice: DEFAULT_VOICE, microsPerChar: TTS_MICROS_PER_CHAR, dailyChars: TTS_DAILY_CHARS },
  ) {
    store.db.exec(BILLING_SCHEMA);
  }

  /** Ask AI questions free per UTC day (READM3_FREE_QUESTIONS_PER_DAY). */
  freeQuestionsPerDay = FREE_QUESTIONS_PER_DAY;

  /** Today's free Ask AI questions: how many are left and when the count starts again (00:00 UTC). */
  freeQuestions(userId: string, at = new Date()) {
    const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
    const used = this.store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM billing_ledger WHERE userId=? AND ref LIKE 'free-question:%' AND createdAt>=?", userId, start.toISOString(),
    )?.n ?? 0;
    const resets = new Date(start);
    resets.setUTCDate(resets.getUTCDate() + 1);
    return { perDay: this.freeQuestionsPerDay, left: Math.max(0, this.freeQuestionsPerDay - used), resetsAt: resets.toISOString() };
  }

  /**
   * Ask AI: a question about the person's files (text they send: one file, a folder, or
   * the workspace), with the conversation so far. Free while today's allowance lasts,
   * then from the balance at the arm's price; admins are never charged.
   *
   * Asked for a spreadsheet or a chart, it answers with an Excel file made from the
   * tables in the question or the files (server/workbook.ts): no model, no charge, no
   * free question used. Only when there is no table does a model write one first.
   */
  async ask(user: User, args: Record<string, unknown>) {
    if (!this.summarize) throw new HttpError(503, "Ask AI is not configured on this server.");
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) throw new HttpError(400, "Ask a question.");
    if (question.length > MAX_QUESTION_CHARS) throw new HttpError(413, `A question may be up to ${MAX_QUESTION_CHARS.toLocaleString("en-US")} characters.`);
    const workbook = wantsWorkbook(question);
    if (!Array.isArray(args.files) || (!args.files.length && !(workbook && findTables(question).length))) throw new HttpError(400, "files must list the files to ask about.");
    if (args.files.length > MAX_ASK_FILES) throw new HttpError(413, `Ask about up to ${MAX_ASK_FILES} files at once.`);
    let total = 0;
    const files = args.files.map((file) => {
      const { path, text } = (file ?? {}) as Record<string, unknown>;
      if (typeof path !== "string" || !path.trim() || typeof text !== "string") throw new HttpError(400, "Each file needs a path and its text.");
      total += text.length;
      return { path: path.trim().slice(0, 1024), text };
    });
    if (total > MAX_ASK_CHARS) throw new HttpError(413, "The files may hold up to 400 KB of text for one question; ask about a smaller folder.");
    const history = (Array.isArray(args.history) ? args.history : []).slice(-MAX_ASK_TURNS).map((turn) => {
      const { question: q, answer: a } = (turn ?? {}) as Record<string, unknown>;
      return { question: typeof q === "string" ? q.slice(0, MAX_QUESTION_CHARS) : "", answer: typeof a === "string" ? a.slice(0, 16_000) : "" };
    }).filter((turn) => turn.question && turn.answer);
    const skipped = Number.isSafeInteger(args.skipped) && Number(args.skipped) > 0 ? Number(args.skipped) : 0;
    const exempt = this.exempt(user.id);
    if (workbook) {
      const tables = chooseTables(question, files, history);
      if (tables.length) {
        const made = workbookAnswer(tables, question);
        const summaryId = this.keep(user.id, createHash("sha256").update(`question\0${id()}`).digest("hex"), "question", made.file.name, made.answer, "none");
        return { ...made, summaryId, listen: !!this.speak, model: "none", chargedMicros: 0, free: true, exempt, freeQuestions: this.freeQuestions(user.id), balanceMicros: this.balance(user.id) };
      }
    }
    const system = workbook ? ASK_SYSTEM + TABLE_SYSTEM : ASK_SYSTEM;
    // c0mpute answers first, so the question is cut to what it reads instead of skipping it.
    const whole = askPrompt(files, history, question, skipped);
    const partial = whole.length > C0MPUTE_MAX_PROMPT_CHARS;
    const text = partial ? excerptPrompt(files, history, question) : whole;

    const arm = this.arm(user);
    const free = !exempt && this.freeQuestions(user.id).left > 0;
    const estimate = this.estimate(arm, text, system);
    if (!exempt && !free && this.balance(user.id) < estimate) {
      throw new HttpError(402, `Today's ${this.freeQuestionsPerDay} free questions are used. Not enough balance for another (about $${(estimate / 1e6).toFixed(4)}). Top up to continue, or come back tomorrow.`);
    }
    const result = await this.call(user, system, text, "answer");
    const model = result.model ?? this.model;
    const cost = costMicros(model, result.usage);
    const charged = free || exempt ? 0 : priceMicros(cost, arm);
    this.store.run(
      "INSERT INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,?,?,?)",
      id(), user.id, "charge", -charged, `${free ? "free-question" : "question"}:${id()}`, free || exempt ? null : arm,
      JSON.stringify({ kind: "question", files: files.length, model, costMicros: cost, input: result.usage.input_tokens, output: result.usage.output_tokens }), now(),
    );
    const written = workbook ? findTables(result.text) : [];
    const made = written.length ? workbookAnswer(written, question) : null;
    const answer = [made?.answer, result.text, partial && PARTIAL].filter(Boolean).join("\n\n");
    // Kept like a summary, so Listen reads it aloud through the same route (summaries/<id>/speech).
    const summaryId = this.keep(user.id, createHash("sha256").update(`question\0${id()}`).digest("hex"), "question", files.length === 1 ? files[0]!.path : `${files.length} files`, answer, model);
    return { answer, ...made && { file: made.file }, partial, summaryId, listen: !!this.speak, model, chargedMicros: charged, free, exempt, freeQuestions: this.freeQuestions(user.id), balanceMicros: this.balance(user.id) };
  }

  /** One model call at a time per account (two cannot spend one balance); a failure or a refusal is never charged. */
  private async call(user: User, system: string, text: string, what: "summary" | "answer", attachment?: Attachment, refusal = "this") {
    if (this.running.has(user.id)) throw new HttpError(429, `A${what === "answer" ? "n" : ""} ${what} is already being written for this account.`);
    this.running.add(user.id);
    let result: Awaited<ReturnType<Summarize>>;
    try { result = await this.summarize!(system, text, attachment); }
    catch { throw new HttpError(502, `The ${what} could not be written. You were not charged; try again.`); }
    finally { this.running.delete(user.id); }
    // A declined request is not the customer's to pay for.
    if (result.refused || !result.text) throw new HttpError(422, `The model declined to ${what === "answer" ? "answer" : "summarize"} ${refusal}. You were not charged.`);
    return result;
  }

  /** Keeps a summary or an answer for the account; its id is what Listen reads aloud. */
  private keep(userId: string, keyHash: string, kind: string, path: string, text: string, model: string): string {
    const summaryId = id();
    this.store.run(
      "INSERT OR REPLACE INTO summary_cache (id,userId,keyHash,kind,path,summary,model,createdAt) VALUES (?,?,?,?,?,?,?,?)",
      summaryId, userId, keyHash, kind, path, text, model, now(),
    );
    return summaryId;
  }

  /** This week's free document summaries: how many are left and when the count starts again. */
  free(userId: string, at = new Date()) {
    const start = weekStart(at);
    const used = this.store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM billing_ledger WHERE userId=? AND ref LIKE 'free-summary:%' AND createdAt>=?", userId, start.toISOString(),
    )?.n ?? 0;
    const resets = new Date(start);
    resets.setUTCDate(resets.getUTCDate() + 7);
    return { perWeek: this.freePerWeek, left: Math.max(0, this.freePerWeek - used), resetsAt: resets.toISOString() };
  }

  /** The account's price arm, assigned on first use from its id so it never changes. */
  arm(user: User): Arm {
    const found = this.store.get<{ arm: string }>("SELECT arm FROM pricing_arms WHERE userId=?", user.id);
    if (found && found.arm in ARMS) return found.arm as Arm;
    const arm = ARM_NAMES[createHash("sha256").update(`readm3-price-v1:${user.id}`).digest()[0]! % ARM_NAMES.length]!;
    this.store.run("INSERT OR IGNORE INTO pricing_arms (userId,arm,assignedAt) VALUES (?,?,?)", user.id, arm, now());
    return arm;
  }

  /** Admins run the service: nothing they do is charged, and nothing waits on a balance. */
  exempt(userId: string): boolean {
    return !!this.store.get<{ admin: number }>("SELECT admin FROM users WHERE id=?", userId)?.admin;
  }

  balance(userId: string): number {
    return this.store.get<{ total: number | null }>("SELECT SUM(amountMicros) AS total FROM billing_ledger WHERE userId=?", userId)?.total ?? 0;
  }

  /** Adds money once per payment reference; a repeated webhook changes nothing. */
  credit(userId: string, amountMicros: number, ref: string, detail: string): boolean {
    const result = this.store.run(
      "INSERT OR IGNORE INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,NULL,?,?)",
      id(), userId, "topup", amountMicros, ref, detail, now(),
    );
    return result.changes > 0;
  }

  /** Takes money once per reference (storage charges it by the hour); false when already taken. */
  debit(userId: string, amountMicros: number, ref: string, detail: string): boolean {
    const result = this.store.run(
      "INSERT OR IGNORE INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,NULL,?,?)",
      id(), userId, "charge", -amountMicros, ref, detail, now(),
    );
    return result.changes > 0;
  }

  account(user: User) {
    const arm = this.arm(user);
    return {
      balanceMicros: this.balance(user.id),
      exempt: this.exempt(user.id),
      arm,
      multiplier: ARMS[arm],
      model: this.model,
      enabled: !!this.summarize,
      listen: !!this.speak,
      freeSummaries: this.free(user.id),
      freeQuestions: this.freeQuestions(user.id),
      ledger: this.store.all<{ kind: string; amountMicros: number; detail: string; createdAt: string }>(
        "SELECT kind,amountMicros,detail,createdAt FROM billing_ledger WHERE userId=? ORDER BY createdAt DESC LIMIT 20", user.id,
      ),
    };
  }

  /** A rough upper bound for one summary, so an empty balance is refused before the call. */
  estimate(arm: Arm, promptText: string, system = SYSTEM, attachment?: Attachment): number {
    const price = MODEL_PRICES[this.model] ?? MODEL_PRICES[DEFAULT_MODEL]!;
    // An image is about 1,600 tokens; a PDF is read as text plus a picture of each page, roughly a token per 20 bytes.
    const attached = !attachment ? 0 : attachment.mime === "application/pdf" ? Math.ceil(attachment.data.length * 3 / 4 / 20) : 1_600;
    return priceMicros((Math.ceil((promptText.length + system.length) / 3) + attached) * price.input + 400 * price.output, arm);
  }

  async summary(user: User, args: Record<string, unknown>) {
    if (!this.summarize) throw new HttpError(503, "AI summaries are not configured on this server.");
    const path = typeof args.path === "string" && args.path.trim() ? args.path.trim().slice(0, 300) : "file";
    const before = args.before;
    const after = args.after;
    if (typeof before !== "string" || typeof after !== "string") throw new HttpError(400, "before and after must be the two versions' text.");
    if (before.length > MAX_SOURCE || after.length > MAX_SOURCE) throw new HttpError(413, "Each version may be up to 400 KB for a summary.");
    const diff = diffLines(before, after);
    if (!diff.hunks.length) throw new HttpError(400, "The two versions are the same.");
    const result = await this.charged(user, path, SYSTEM, prompt(path, diff), false, "change");
    return { ...result, added: diff.added, removed: diff.removed };
  }

  /**
   * A summary of a whole document; free while this week's allowance lasts, then from the
   * balance. Text arrives as `text`; a file as base64 `data` (with `mime`, or a name that
   * says what it is): a PDF or image goes to the model as it is, an office document or
   * e-book as the text read out of it.
   */
  async documentSummary(user: User, args: Record<string, unknown>) {
    if (!this.summarize) throw new HttpError(503, "AI summaries are not configured on this server.");
    const path = typeof args.path === "string" && args.path.trim() ? args.path.trim().slice(0, 300) : "document";
    if (args.data !== undefined) return this.fileSummary(user, path, args);
    const text = args.text;
    if (typeof text !== "string") throw new HttpError(400, "text must be the document's text.");
    if (!text.trim()) throw new HttpError(400, "The document is empty.");
    if (text.length > MAX_SOURCE) throw new HttpError(413, "A document may be up to 400 KB for a summary.");
    return this.charged(user, path, DOCUMENT_SYSTEM, documentPrompt(path, text), true, "document");
  }

  private async fileSummary(user: User, path: string, args: Record<string, unknown>) {
    const data = typeof args.data === "string" ? args.data.replace(/\s+/g, "") : "";
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new HttpError(400, "data must be the file's bytes as base64.");
    const size = Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    if (size > MAX_DOCUMENT_BYTES) throw new HttpError(413, `A file may be up to ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB for a summary.`);
    const mime = typeof args.mime === "string" && args.mime ? args.mime.split(";")[0]!.trim().toLowerCase() : binaryType(path)?.mime ?? "";
    if (mime === "application/pdf" || mime.startsWith("image/")) {
      if (mime !== "application/pdf" && !MODEL_IMAGES.has(mime)) throw new HttpError(415, "Images are read as PNG, JPEG, GIF or WebP; convert this one first.");
      if (mime !== "application/pdf" && size > MAX_IMAGE_BYTES) throw new HttpError(413, "An image may be up to 3.75 MB for a summary; scale it down first.");
      const attachment = { mime, data, name: path.split("/").at(-1)! };
      return this.charged(user, path, DOCUMENT_SYSTEM, attachmentPrompt(path, mime), true, "document", attachment);
    }
    if (!extractable(path)) throw new HttpError(415, "Summaries read text, PDFs, images, and Word, Excel, PowerPoint, OpenDocument and EPUB files.");
    let read: Awaited<ReturnType<typeof documentText>>;
    try { read = await documentText(path, Buffer.from(data, "base64")); }
    catch { throw new HttpError(422, "This file could not be read; it may be damaged or password-protected. You were not charged."); }
    if (!read.text.trim()) throw new HttpError(422, "No text was found in this file. You were not charged.");
    const note = read.legacy ? "Text recovered from an older Office file; it may include stray fragments, which you should ignore." : "Text read out of the file; layout and images are not included.";
    return this.charged(user, path, DOCUMENT_SYSTEM, documentPrompt(path, read.text, note), true, "document");
  }

  /** Runs one summary and records it: free (amount 0, no arm) when allowed and one is left, else at the arm's price. */
  private async charged(user: User, path: string, system: string, text: string, freeAllowed: boolean, kind: "change" | "document", attachment?: Attachment) {
    const arm = this.arm(user);
    const hash = createHash("sha256").update(system).update("\0").update(text);
    if (attachment) hash.update("\0").update(attachment.mime).update("\0").update(attachment.data);
    const keyHash = hash.digest("hex");
    const kept = this.store.get<{ id: string; summary: string; model: string }>("SELECT id,summary,model FROM summary_cache WHERE userId=? AND keyHash=?", user.id, keyHash);
    if (kept) {
      return { summary: kept.summary, summaryId: kept.id, cached: true, listen: !!this.speak, chargedMicros: 0, costMicros: 0, arm, model: kept.model, free: false, freeSummaries: this.free(user.id), balanceMicros: this.balance(user.id) };
    }
    const exempt = this.exempt(user.id);
    const free = !exempt && freeAllowed && this.free(user.id).left > 0;
    const estimate = this.estimate(arm, text, system, attachment);
    if (!exempt && !free && this.balance(user.id) < estimate) {
      const used = freeAllowed ? `This week's ${this.freePerWeek} free summaries are used. ` : "";
      throw new HttpError(402, `${used}Not enough balance for a summary (about $${(estimate / 1e6).toFixed(4)}). Top up to continue.`);
    }
    const result = await this.call(user, system, text, "summary", attachment, `this ${kind}`);
    const model = result.model ?? this.model;
    const cost = costMicros(model, result.usage);
    const charged = free || exempt ? 0 : priceMicros(cost, arm);
    // A free summary has no arm, so the price experiment counts only what was paid for.
    this.store.run(
      "INSERT INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,?,?,?)",
      id(), user.id, "charge", -charged, `${free ? "free-summary" : "summary"}:${id()}`, free ? null : arm,
      JSON.stringify({ kind, path, model, costMicros: cost, input: result.usage.input_tokens, output: result.usage.output_tokens }), now(),
    );
    const summaryId = this.keep(user.id, keyHash, kind, path, result.text, model);
    return { summary: result.text, summaryId, cached: false, listen: !!this.speak, chargedMicros: charged, costMicros: cost, arm, model, free, freeSummaries: this.free(user.id), balanceMicros: this.balance(user.id) };
  }

  /**
   * One of the account's kept summaries read aloud, as MP3. The first listen is charged
   * from the balance at the arm's price; the audio is kept, so every replay is free. The
   * whole server reads at most `speech.dailyChars` characters a day.
   */
  async listen(user: User, summaryId: string): Promise<{ audio: Uint8Array; chargedMicros: number; balanceMicros: number }> {
    if (!this.speak) throw new HttpError(503, "Listening is not configured on this server.");
    const kept = this.store.get<{ summary: string; path: string }>("SELECT summary,path FROM summary_cache WHERE id=? AND userId=?", summaryId, user.id);
    if (!kept) throw new HttpError(404, "No such summary.");
    const heard = this.store.get<{ audio: Uint8Array }>("SELECT audio FROM summary_audio WHERE summaryId=?", summaryId);
    if (heard) return { audio: new Uint8Array(heard.audio), chargedMicros: 0, balanceMicros: this.balance(user.id) };
    const text = spokenText(kept.summary);
    const today = new Date().toISOString().slice(0, 10);
    const spoken = this.store.get<{ n: number | null }>("SELECT SUM(chars) AS n FROM summary_audio WHERE createdAt>=?", today)?.n ?? 0;
    if (spoken + text.length > this.speech.dailyChars) throw new HttpError(503, "Listening is paused for today; it starts again at midnight UTC. Your summary is still here to read.");
    const arm = this.arm(user);
    const cost = text.length * this.speech.microsPerChar;
    const price = this.exempt(user.id) ? 0 : priceMicros(cost, arm);
    if (price && this.balance(user.id) < price) throw new HttpError(402, `Listening to this summary costs about ${(price / 1e6).toFixed(4)} dollars. Top up to continue.`);
    if (this.running.has(user.id)) throw new HttpError(429, "Something is already being prepared for this account.");
    this.running.add(user.id);
    let audio: Uint8Array;
    try { audio = await this.speak(text); }
    catch (error) { console.error("listen: ElevenLabs failed:", error instanceof Error ? error.message : error); throw new HttpError(502, "The audio could not be made. You were not charged; try again."); }
    finally { this.running.delete(user.id); }
    this.store.db.transaction(() => {
      this.store.db.query("INSERT OR IGNORE INTO summary_audio (summaryId,voice,chars,audio,createdAt) VALUES (?,?,?,?,?)").run(summaryId, this.speech.voice, text.length, audio, now());
      this.store.run(
        "INSERT INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,?,?,?)",
        id(), user.id, "charge", -price, `listen:${summaryId}`, arm, JSON.stringify({ kind: "listen", path: kept.path, chars: text.length, costMicros: cost }), now(),
      );
    })();
    return { audio, chargedMicros: price, balanceMicros: this.balance(user.id) };
  }

  /** The experiment so far, per arm: accounts assigned, how many paid, money in, summaries, model cost. */
  experiment() {
    return ARM_NAMES.map((arm) => {
      const row = this.store.get<{ accounts: number; payers: number; topups: number | null; summaries: number; charged: number | null; cost: number | null }>(
        `SELECT
          (SELECT COUNT(*) FROM pricing_arms WHERE arm=?1) AS accounts,
          (SELECT COUNT(DISTINCT l.userId) FROM billing_ledger l JOIN pricing_arms p ON p.userId=l.userId WHERE p.arm=?1 AND l.kind='topup' AND COALESCE(l.ref,'') NOT LIKE 'coinpay-pass:%') AS payers,
          (SELECT SUM(l.amountMicros) FROM billing_ledger l JOIN pricing_arms p ON p.userId=l.userId WHERE p.arm=?1 AND l.kind='topup' AND COALESCE(l.ref,'') NOT LIKE 'coinpay-pass:%') AS topups,
          (SELECT COUNT(*) FROM billing_ledger WHERE arm=?1 AND kind='charge' AND ref LIKE 'summary:%') AS summaries,
          (SELECT -SUM(amountMicros) FROM billing_ledger WHERE arm=?1 AND kind='charge') AS charged,
          (SELECT SUM(json_extract(detail,'$.costMicros')) FROM billing_ledger WHERE arm=?1 AND kind='charge') AS cost`,
        arm,
      )!;
      return { arm, multiplier: ARMS[arm], accounts: row.accounts, payers: row.payers, topupMicros: row.topups ?? 0, summaries: row.summaries, chargedMicros: row.charged ?? 0, costMicros: row.cost ?? 0 };
    });
  }
}
