import { test, expect, describe } from "bun:test";
import { createHmac } from "node:crypto";
import { Store, id } from "../store.ts";
import { createApi } from "../api.ts";
import { ARMS, Billing, c0mputeSummarizer, costMicros, documentPrompt, elevenlabsSpeaker, priceMicros, prompt, spokenText, weekStart, type Speak, type Summarize } from "../billing.ts";
import { DOCX, zip } from "./zip.ts";
import { Payments, verifySignature } from "../payments.ts";
import { diffLines } from "../../src/diff.ts";
import { verifiedAccount } from "./fixtures.ts";

const SECRET = "whsec_test";
const API_KEY = `cp_test_${"a".repeat(32)}`;

function sign(body: string, at = Math.floor(Date.now() / 1000)) {
  return `t=${at},v1=${createHmac("sha256", SECRET).update(`${at}.${body}`).digest("hex")}`;
}

async function fixture(summarize: Summarize | null = async () => ({ text: "Ports changed.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false })) {
  const store = new Store(":memory:");
  const billing = new Billing(store, summarize, "c0mpute");
  const payments = new Payments(store, billing, { apiKey: API_KEY, businessId: "biz_1", webhookSecret: SECRET, url: "http://coinpay.test" });
  const api = createApi(store, "http://localhost", undefined, { billing, payments });
  const { user, token } = await verifiedAccount(store, `Ada${id().slice(0, 6)}`);
  const address = id();
  async function call(route: string, method = "GET", data?: unknown, headers: Record<string, string> = {}, raw?: string) {
    const response = (await api(new Request(`http://localhost/api/v1/${route}`, {
      method,
      headers: { ...(data !== undefined || raw ? { "content-type": "application/json" } : {}), ...headers },
      body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
    }), address))!;
    return { status: response.status, data: (await response.json()) as any };
  }
  const auth = { authorization: `Bearer ${token}` };
  return { store, billing, payments, user, call, auth };
}

describe("pricing", () => {
  test("a charge is the model's cost times the account's arm, rounded up to a micro-dollar", () => {
    const cost = costMicros("c0mpute", { input_tokens: 1000, output_tokens: 100 });
    expect(cost).toBeCloseTo(1000 * 0.05 + 100 * 0.11);
    expect(priceMicros(cost, "2x")).toBe(122);
    expect(priceMicros(cost, "4x")).toBe(244);
    expect(priceMicros(1.2, "2x")).toBe(3);
  });

  test("arms are sticky per account and split accounts between both prices", async () => {
    const store = new Store(":memory:");
    const billing = new Billing(store, null);
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const user = { id: id(), username: `u${i}`, displayName: `U${i}`, admin: 0, createdAt: "2026-10-17" };
      store.run("INSERT INTO users (id,username,displayName,passwordHash,recoveryHash,createdAt) VALUES (?,?,?,'','','2026-10-17')", user.id, `u${i}`, `U${i}`);
      const arm = billing.arm(user);
      expect(billing.arm(user)).toBe(arm);
      seen.add(arm);
    }
    expect([...seen].sort()).toEqual(Object.keys(ARMS).sort());
  });

  test("the prompt carries the change, not the file, and says what was cut", () => {
    const before = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const after = before.replace("line 20", "line twenty");
    const text = prompt("config.json", diffLines(before, after));
    expect(text).toContain("+1 -1");
    expect(text).toContain("- line 20");
    expect(text).toContain("+ line twenty");
    expect(text).not.toContain("line 40");
  });
});

describe("summaries", () => {
  test("refuses without balance, charges the arm's price once funded, and records the arm", async () => {
    let calls = 0;
    const f = await fixture(async () => { calls++; return { text: "Ports changed.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false }; });
    const args = { path: "app.json", before: '{"port":80}', after: '{"port":443}' };
    const empty = await f.call("summaries", "POST", args, f.auth);
    expect(empty.status).toBe(402);
    expect(calls).toBe(0);
    f.billing.credit(f.user.id, 1_000_000, "test:1", "test");
    const done = await f.call("summaries", "POST", args, f.auth);
    expect(done.status).toBe(200);
    expect(done.data.summary).toBe("Ports changed.");
    expect(done.data.chargedMicros).toBe(61 * ARMS[done.data.arm as keyof typeof ARMS]);
    expect(done.data.balanceMicros).toBe(1_000_000 - done.data.chargedMicros);
    const account = await f.call("billing", "GET", undefined, f.auth);
    expect(account.data.arm).toBe(done.data.arm);
    expect(account.data.ledger[0].kind).toBe("charge");
  });

  test("a refusal or a failed call costs nothing", async () => {
    const refused = await fixture(async () => ({ text: "", usage: { input_tokens: 10, output_tokens: 0 }, refused: true }));
    refused.billing.credit(refused.user.id, 1_000_000, "test:2", "test");
    expect((await refused.call("summaries", "POST", { before: "a", after: "b" }, refused.auth)).status).toBe(422);
    expect(refused.billing.balance(refused.user.id)).toBe(1_000_000);
    const broken = await fixture(async () => { throw new Error("upstream"); });
    broken.billing.credit(broken.user.id, 1_000_000, "test:3", "test");
    expect((await broken.call("summaries", "POST", { before: "a", after: "b" }, broken.auth)).status).toBe(502);
    expect(broken.billing.balance(broken.user.id)).toBe(1_000_000);
  });

  test("is unavailable without a model key, and refuses identical versions", async () => {
    const off = await fixture(null);
    expect((await off.call("summaries", "POST", { before: "a", after: "b" }, off.auth)).status).toBe(503);
    expect((await off.call("billing", "GET", undefined, off.auth)).data.enabled).toBe(false);
    const on = await fixture();
    on.billing.credit(on.user.id, 1_000_000, "test:4", "test");
    expect((await on.call("summaries", "POST", { before: "same", after: "same" }, on.auth)).status).toBe(400);
  });

  test("needs an account", async () => {
    const f = await fixture();
    expect((await f.call("summaries", "POST", { before: "a", after: "b" })).status).toBe(401);
  });
});

describe("document summaries", () => {
  test("the first ten a week are free, then they come out of the balance at the arm's price", async () => {
    const prompts: string[] = [];
    const f = await fixture(async (_system, text) => { prompts.push(text); return { text: "A plan.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false }; });
    const args = { path: "plan.md", text: "# Plan\n\nShip it." };
    for (let i = 0; i < 10; i++) {
      const done = await f.call("summaries/document", "POST", { ...args, text: `${args.text} ${i}` }, f.auth);
      expect(done.status).toBe(200);
      expect(done.data.free).toBe(true);
      expect(done.data.chargedMicros).toBe(0);
      expect(done.data.freeSummaries.left).toBe(9 - i);
    }
    expect(prompts[0]).toContain("Ship it.");
    const empty = await f.call("summaries/document", "POST", args, f.auth);
    expect(empty.status).toBe(402);
    expect(JSON.stringify(empty.data)).toContain("free summaries are used");
    expect(prompts).toHaveLength(10);
    // A document already summarized is answered from the kept copy even with no free summaries left.
    const kept = await f.call("summaries/document", "POST", { ...args, text: `${args.text} 3` }, f.auth);
    expect(kept.status).toBe(200);
    expect(kept.data).toMatchObject({ cached: true, chargedMicros: 0, free: false });
    expect(prompts).toHaveLength(10);
    f.billing.credit(f.user.id, 1_000_000, "test:doc", "test");
    const paid = await f.call("summaries/document", "POST", args, f.auth);
    expect(paid.status).toBe(200);
    expect(paid.data.free).toBe(false);
    expect(paid.data.chargedMicros).toBe(priceMicros(costMicros("c0mpute", { input_tokens: 1000, output_tokens: 100 }), paid.data.arm));
    expect(f.billing.balance(f.user.id)).toBe(1_000_000 - paid.data.chargedMicros);
    // Free summaries carry no arm, so the experiment counts only paid ones.
    expect(f.billing.experiment().reduce((n, arm) => n + arm.summaries, 0)).toBe(1);
    expect((await f.call("billing", "GET", undefined, f.auth)).data.freeSummaries.left).toBe(0);
  });

  test("the allowance starts again on Monday 00:00 UTC", async () => {
    expect(weekStart(new Date("2026-10-21T15:00:00Z")).toISOString()).toBe("2026-10-19T00:00:00.000Z");
    expect(weekStart(new Date("2026-10-25T23:59:59Z")).toISOString()).toBe("2026-10-19T00:00:00.000Z");
    expect(weekStart(new Date("2026-10-26T00:00:00Z")).toISOString()).toBe("2026-10-26T00:00:00.000Z");
    const f = await fixture();
    f.store.run("INSERT INTO billing_ledger (id,userId,kind,amountMicros,ref,arm,detail,createdAt) VALUES (?,?,?,?,?,NULL,'{}',?)", id(), f.user.id, "charge", 0, `free-summary:${id()}`, "2026-01-05T10:00:00.000Z");
    expect(f.billing.free(f.user.id).left).toBe(10);
  });

  test("a long document is cut to the budget and says so; empty and failed ones cost nothing", async () => {
    const text = documentPrompt("big.md", "x".repeat(100_000));
    expect(text.length).toBeLessThan(61_000);
    expect(text).toContain("Only the first 38,000 of 100,000 characters");
    const f = await fixture(async () => { throw new Error("down"); });
    expect((await f.call("summaries/document", "POST", { path: "a.md", text: "  " }, f.auth)).status).toBe(400);
    expect((await f.call("summaries/document", "POST", { path: "a.md", text: "hello" }, f.auth)).status).toBe(502);
    expect(f.billing.free(f.user.id).left).toBe(10);
    expect((await f.call("summaries/document", "POST", { path: "a.md", text: "hello" })).status).toBe(401);
  });
});

describe("kept summaries and Listen", () => {
  async function listening(speak: Speak, speech = { voice: "v", microsPerChar: 100, dailyChars: 5_000 }) {
    const f = await fixture();
    const billing = new Billing(f.store, async () => ({ text: "- Ships Friday.\n- Budget $4,200.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false }), "c0mpute", 10, speak, speech);
    const api = createApi(f.store, "http://localhost", undefined, { billing, payments: f.payments });
    const post = async (route: string, data?: unknown, auth: Record<string, string> = f.auth) => (await api(new Request(`http://localhost/api/v1/${route}`, {
      method: "POST", headers: { ...(data ? { "content-type": "application/json" } : {}), ...auth }, body: data ? JSON.stringify(data) : undefined,
    }), id()))!;
    return { ...f, billing, post };
  }

  test("a summary is kept per account: the same document again is no call and no charge, another account is its own", async () => {
    let calls = 0;
    const f = await fixture(async () => { calls++; return { text: "A plan.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false }; });
    const first = await f.call("summaries/document", "POST", { path: "a.md", text: "hello" }, f.auth);
    const again = await f.call("summaries/document", "POST", { path: "a.md", text: "hello" }, f.auth);
    expect(again.data).toMatchObject({ summary: "A plan.", summaryId: first.data.summaryId, cached: true, chargedMicros: 0 });
    expect(calls).toBe(1);
    expect(f.billing.free(f.user.id).left).toBe(9);
    // A change summary is kept the same way.
    f.billing.credit(f.user.id, 1_000_000, "test:k", "test");
    await f.call("summaries", "POST", { path: "a.md", before: "a\n", after: "b\n" }, f.auth);
    const change = await f.call("summaries", "POST", { path: "a.md", before: "a\n", after: "b\n" }, f.auth);
    expect(change.data).toMatchObject({ cached: true, chargedMicros: 0, added: 1, removed: 1 });
    expect(calls).toBe(2);
    const other = await verifiedAccount(f.store, `Bo${id().slice(0, 6)}`);
    expect((await f.call("summaries/document", "POST", { path: "a.md", text: "hello" }, { authorization: `Bearer ${other.token}` })).data.cached).toBe(false);
    expect(calls).toBe(3);
  });

  test("an Ask AI answer is kept like a summary, so Listen reads it aloud", async () => {
    let spoken = "";
    const f = await listening(async (text) => { spoken = text; return new Uint8Array([7]); });
    const asked = await (await f.post("ask", { question: "When?", files: [{ path: "plan.md", text: "Ships Friday." }] })).json() as any;
    expect(asked).toMatchObject({ listen: true, free: true });
    expect(asked.summaryId).toBeString();
    f.billing.credit(f.user.id, 1_000_000, "test:l", "test");
    const heard = await f.post(`summaries/${asked.summaryId}/speech`);
    expect(heard.status).toBe(200);
    expect([...new Uint8Array(await heard.arrayBuffer())]).toEqual([7]);
    expect(spoken).toContain("Ships Friday");
  });

  test("Listen reads a kept summary aloud once, charged at the arm's price, then replays free", async () => {
    const spoken: string[] = [];
    const f = await listening(async (text) => { spoken.push(text); return new Uint8Array([0xff, 0xfb, 1, 2]); });
    const made = await (await f.post("summaries/document", { path: "a.md", text: "hello" })).json() as any;
    expect(made.listen).toBe(true);
    expect((await f.post(`summaries/${made.summaryId}/speech`)).status).toBe(402);
    f.billing.credit(f.user.id, 1_000_000, "test:l", "test");
    const first = await f.post(`summaries/${made.summaryId}/speech`);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("audio/mpeg");
    expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([0xff, 0xfb, 1, 2]);
    expect(spoken).toEqual(["Ships Friday.\nBudget $4,200."]);
    const charged = Number(first.headers.get("x-charged-micros"));
    expect(charged).toBe(priceMicros(spoken[0]!.length * 100, f.billing.arm(f.user)));
    const replay = await f.post(`summaries/${made.summaryId}/speech`);
    expect(replay.headers.get("x-charged-micros")).toBe("0");
    expect(spoken).toHaveLength(1);
    expect(f.billing.balance(f.user.id)).toBe(1_000_000 - charged);
    // Only the account's own summaries, and only signed in.
    const other = await verifiedAccount(f.store, `Cy${id().slice(0, 6)}`);
    expect((await f.post(`summaries/${made.summaryId}/speech`, undefined, { authorization: `Bearer ${other.token}` })).status).toBe(404);
    expect((await f.post(`summaries/${made.summaryId}/speech`, undefined, {})).status).toBe(401);
  });

  test("the daily character cap pauses Listen, a failed voice costs nothing, and no voice means no button", async () => {
    const f = await listening(async () => new Uint8Array([1]), { voice: "v", microsPerChar: 100, dailyChars: 10 });
    f.billing.credit(f.user.id, 1_000_000, "test:c", "test");
    const made = await (await f.post("summaries/document", { path: "a.md", text: "hello" })).json() as any;
    expect((await f.post(`summaries/${made.summaryId}/speech`)).status).toBe(503);
    const failing = await listening(async () => { throw new Error("quota_exceeded"); });
    failing.billing.credit(failing.user.id, 1_000_000, "test:f", "test");
    const kept = await (await failing.post("summaries/document", { path: "a.md", text: "hello" })).json() as any;
    expect((await failing.post(`summaries/${kept.summaryId}/speech`)).status).toBe(502);
    expect(failing.billing.balance(failing.user.id)).toBe(1_000_000);
    const quiet = await fixture();
    const plain = await quiet.call("summaries/document", "POST", { path: "a.md", text: "hello" }, quiet.auth);
    expect(plain.data.listen).toBe(false);
    expect(spokenText("- one\n* two\n1. three\n\nend")).toBe("one\ntwo\nthree\nend");
  });

  test("ElevenLabs is asked for MP3 from the chosen voice and model", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const speak = elevenlabsSpeaker("xi-test", "voice1", "eleven_flash_v2_5", (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(new Uint8Array([9]), { headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch);
    expect([...await speak("Hi.")]).toEqual([9]);
    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice1?output_format=mp3_44100_64");
    expect((calls[0]!.init.headers as Record<string, string>)["xi-api-key"]).toBe("xi-test");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: "Hi.", model_id: "eleven_flash_v2_5" });
    const broken = elevenlabsSpeaker("xi-test", "v", "m", (async () => new Response("{\"detail\":\"quota\"}", { status: 401 })) as unknown as typeof fetch);
    await expect(broken("x")).rejects.toThrow("ElevenLabs 401");
  });
});

describe("file summaries", () => {
  const base64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64");

  /** A one-page PDF that says `line` (or nothing). */
  const pdfOf = (line: string) => {
    const stream = line ? `BT /F1 12 Tf 10 50 Td (${line}) Tj ET` : "";
    return `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>>>endobj\n4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`;
  };

  test("a PDF and a Word file go to the model as their text", async () => {
    const calls: string[] = [];
    const f = await fixture(async (_system, prompt) => { calls.push(prompt); return { text: "A plan.", usage: { input_tokens: 2000, output_tokens: 100 }, refused: false }; });
    const done = await f.call("summaries/document", "POST", { path: "docs/plan.pdf", data: base64(pdfOf("Ship the boat on Friday")) }, f.auth);
    expect(done.status).toBe(200);
    expect(done.data.free).toBe(true);
    expect(calls[0]).toContain("Ship the boat on Friday");
    expect((await f.call("summaries/document", "POST", { path: "plan.docx", data: base64(DOCX) }, f.auth)).status).toBe(200);
    expect(calls[1]).toContain("Budget: $4,200 & rising");
    expect(calls[1]).toContain("Text read out of the file");
    expect(f.billing.free(f.user.id).left).toBe(8);
  });

  test("unreadable, unsupported and oversized files are refused before any charge", async () => {
    let called = 0;
    const f = await fixture(async () => { called++; return { text: "x", usage: { input_tokens: 1, output_tokens: 1 }, refused: false }; });
    const post = (args: Record<string, unknown>) => f.call("summaries/document", "POST", args, f.auth);
    expect((await post({ path: "a.zip", data: base64("PK") })).status).toBe(415);
    expect((await post({ path: "a.svg", data: base64("<svg/>") })).status).toBe(415);
    expect((await post({ path: "a.pdf", data: "not base64!" })).status).toBe(400);
    expect((await post({ path: "a.docx", data: base64("garbage") })).status).toBe(422);
    expect((await post({ path: "a.docx", data: base64(zip({ "word/document.xml": "<w:document/>" })) })).status).toBe(422);
    expect((await post({ path: "a.pdf", data: base64("%PDF-1.7 fake") })).status).toBe(422);
    expect((await post({ path: "scan.pdf", data: base64(pdfOf("")) })).data.error).toContain("No text was found");
    expect((await post({ path: "shot.png", data: base64("PNG") })).data.error).toContain("Image summaries are unavailable");
    expect(called).toBe(0);
    expect(f.billing.free(f.user.id).left).toBe(10);
  });
});

describe("top-ups", () => {
  test("only listed packs, and the webhook credits the stored amount exactly once", async () => {
    const f = await fixture();
    expect((await f.call("billing/topups", "POST", { amountUsd: 7 }, f.auth)).status).toBe(400);
    const realFetch = globalThis.fetch;
    let sent: any;
    let sentUrl = "";
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sentUrl = String(url);
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ success: true, id: "cs_123", url: "http://coinpay.test/checkout/cs_123", methods: ["USDC_POL", "BTC", "PAYPAL"] }), { status: 201 });
    }) as typeof fetch;
    let created;
    try { created = await f.call("billing/topups", "POST", { amountUsd: 10 }, f.auth); }
    finally { globalThis.fetch = realFetch; }
    expect(created.status).toBe(201);
    expect(created.data.payUrl).toBe("http://coinpay.test/checkout/cs_123");
    expect(sentUrl).toBe("http://coinpay.test/api/checkout/sessions");
    const email = f.store.get<{ email: string }>("SELECT email FROM account_emails WHERE userId=?", f.user.id)!.email;
    expect(sent).toMatchObject({ amount: 10, currency: "USD", customer_email: email, account_id: f.user.id, property: "readm3.com", expires_in_minutes: 60, cancel_url: "http://localhost/viewer" });
    expect(sent.metadata).toMatchObject({ readm3_topup: created.data.id, user_id: f.user.id });
    expect(sent.success_url).toBe(`http://localhost/viewer?topup=${created.data.id}`);
    expect(sent.blockchain).toBeUndefined();
    expect(sent.merchant_wallet_address).toBeUndefined();

    // The webhook's own amount is ignored: the row says $10. It is found by checkout_session_id.
    const body = JSON.stringify({ id: "evt_1", type: "payment.confirmed", data: { payment_id: "pay_123", status: "confirmed", amount: 999, checkout_session_id: "cs_123", customer_email: email, account_id: f.user.id, property: "readm3.com" } });
    expect((await f.call("billing/coinpay/webhook", "POST", undefined, { "x-coinpay-signature": "t=1,v1=00" }, body)).status).toBe(401);
    const first = await f.call("billing/coinpay/webhook", "POST", undefined, { "x-coinpay-signature": sign(body) }, body);
    expect(first.data.credited).toBe(true);
    const again = await f.call("billing/coinpay/webhook", "POST", undefined, { "x-coinpay-signature": sign(body) }, body);
    expect(again.status).toBe(200);
    expect(again.data.credited).toBe(false);
    expect(f.billing.balance(f.user.id)).toBe(10_000_000);
    expect((await f.call(`billing/topups/${created.data.id}`, "GET", undefined, f.auth)).data.status).toBe("paid");
  });

  test("an off-site checkout URL is refused", async () => {
    const f = await fixture();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "cs_9", url: "https://evil.test/checkout/cs_9" }), { status: 201 })) as unknown as typeof fetch;
    try { expect((await f.call("billing/topups", "POST", { amountUsd: 5 }, f.auth)).status).toBe(502); }
    finally { globalThis.fetch = realFetch; }
    expect(f.store.get("SELECT 1 AS x FROM billing_topups")).toBeNull();
  });

  test("a top-up opened before sessions (payment id) still settles on a forwarded webhook", async () => {
    const f = await fixture();
    f.store.run("INSERT INTO billing_topups (id,userId,paymentRef,amountMicros,chain,status,createdAt) VALUES ('t0',?,'pay_old',5000000,'USDC_POL','pending','2026-10-17')", f.user.id);
    const body = JSON.stringify({ id: "evt_2", type: "payment.forwarded", data: { payment_id: "pay_old", status: "forwarded" } });
    expect((await f.call("billing/coinpay/webhook", "POST", undefined, { "x-coinpay-signature": sign(body) }, body)).data.credited).toBe(true);
    expect(f.billing.balance(f.user.id)).toBe(5_000_000);
  });

  test("detected is not paid", async () => {
    const f = await fixture();
    f.store.run("INSERT INTO billing_topups (id,userId,paymentRef,amountMicros,chain,status,createdAt) VALUES ('t1',?,'pay_9',5000000,'USDC_POL','pending','2026-10-17')", f.user.id);
    const body = JSON.stringify({ type: "payment.detected", data: { payment_id: "pay_9", status: "detected" } });
    expect((await f.call("billing/coinpay/webhook", "POST", undefined, { "x-coinpay-signature": sign(body) }, body)).data.credited).toBe(false);
    expect(f.billing.balance(f.user.id)).toBe(0);
  });

  test("signatures expire after five minutes", () => {
    const old = Math.floor(Date.now() / 1000) - 301;
    expect(verifySignature(SECRET, "{}", sign("{}", old))).toBe(false);
    expect(verifySignature(SECRET, "{}", sign("{}"))).toBe(true);
  });
});

describe("ask", () => {
  test("ten free questions a day, then the balance; the files and the earlier turns reach the model", async () => {
    const prompts: string[] = [];
    const f = await fixture(async (_system, text) => { prompts.push(text); return { text: "It is 443.", usage: { input_tokens: 1000, output_tokens: 100 }, refused: false }; });
    f.billing.freeQuestionsPerDay = 2;
    const args = { question: "Which port?", files: [{ path: "app/config.json", text: '{"port":443}' }], history: [{ question: "What is this?", answer: "A config." }] };
    for (let i = 0; i < 2; i++) {
      const done = await f.call("ask", "POST", args, f.auth);
      expect(done.status).toBe(200);
      expect(done.data).toMatchObject({ answer: "It is 443.", free: true, chargedMicros: 0 });
    }
    expect(prompts[0]).toContain("=== app/config.json ===");
    expect(prompts[0]).toContain("Earlier question: What is this?");
    expect(prompts[0]).toContain("Question: Which port?");
    const refused = await f.call("ask", "POST", args, f.auth);
    expect(refused.status).toBe(402);
    expect(refused.data.error).toContain("free questions are used");
    f.billing.credit(f.user.id, 1_000_000, "test:1", "test");
    const paid = await f.call("ask", "POST", args, f.auth);
    expect(paid.data.free).toBe(false);
    expect(paid.data.chargedMicros).toBeGreaterThan(0);
    expect((await f.call("ask", "POST", { ...args, files: [] }, f.auth)).status).toBe(400);
    expect((await f.call("ask", "POST", { ...args, files: [{ path: "big.txt", text: "x".repeat(401 * 1024) }] }, f.auth)).status).toBe(413);
  });
});

describe("ask for a spreadsheet", () => {
  const table = "make an xlsx with charts\n\nName\tSold\nPear\t4\nPlum\t9";
  test("made from the pasted table with no model, no charge and no free question used", async () => {
    let calls = 0;
    const f = await fixture(async () => { calls++; throw new Error("down"); });
    const done = await f.call("ask", "POST", { question: table, files: [] }, f.auth);
    expect(done.status).toBe(200);
    expect(done.data.file.name).toEndWith(".xlsx");
    expect(done.data).toMatchObject({ chargedMicros: 0, freeQuestions: { left: 10 } });
    expect(calls).toBe(0);
  });
  test("with no table to use, the model writes one and it becomes the file", async () => {
    const f = await fixture(async (system) => ({ text: system.includes("Markdown table") ? "| Port | Uses |\n| --- | --- |\n| web | 3 |\n| db | 5 |" : "no", usage: { input_tokens: 10, output_tokens: 10 }, refused: false }));
    const done = await f.call("ask", "POST", { question: "make a chart of port use", files: [{ path: "a.md", text: "web 3, db 5" }] }, f.auth);
    expect(done.data.file.mime).toContain("spreadsheetml");
    expect(done.data.freeQuestions.left).toBe(9);
  });
});

test("a long question is cut to what c0mpute reads, keeping the part that answers it", async () => {
  let sent = "";
  const f = await fixture(async (_system, text) => { sent = text; return { text: "4711", usage: { input_tokens: 10, output_tokens: 10 }, refused: false }; });
  const filler = "nothing to see on this line\n".repeat(5_000);
  const done = await f.call("ask", "POST", { question: "Which port does zebra use?", files: [{ path: "a.md", text: `${filler}zebra port 4711\n${filler}` }] }, f.auth);
  expect(sent.length).toBeLessThanOrEqual(40_000);
  expect(sent).toContain("zebra port 4711");
  expect(done.data.partial).toBe(true);
  expect(done.data.answer).toContain("longer than one question can read");
});

describe("admins", () => {
  test("an admin is never charged and never refused for an empty balance", async () => {
    const f = await fixture();
    f.store.run("UPDATE users SET admin=1 WHERE id=?", f.user.id);
    const done = await f.call("summaries", "POST", { before: "a", after: "b" }, f.auth);
    expect(done.status).toBe(200);
    expect(done.data.chargedMicros).toBe(0);
    expect(f.billing.balance(f.user.id)).toBe(0);
    expect((await f.call("billing", "GET", undefined, f.auth)).data.exempt).toBe(true);
  });
});

describe("experiment", () => {
  test("admins see per-arm accounts, payers, money in, summaries and model cost", async () => {
    const f = await fixture();
    f.billing.credit(f.user.id, 5_000_000, "test:5", "test");
    await f.call("summaries", "POST", { before: "a", after: "b" }, f.auth);
    expect((await f.call("billing/experiment", "GET", undefined, f.auth)).status).toBe(403);
    f.store.run("UPDATE users SET admin=1 WHERE id=?", f.user.id);
    const arms = (await f.call("billing/experiment", "GET", undefined, f.auth)).data.arms as any[];
    const mine = arms.find((row) => row.accounts === 1)!;
    expect(mine).toMatchObject({ payers: 1, topupMicros: 5_000_000, summaries: 1, costMicros: 61 });
    expect(mine.chargedMicros).toBe(61 * mine.multiplier);
  });
});

describe("c0mpute summaries", () => {
  const answer = async () => ({ text: "<think>hm</think> Short abstract.", model: "qwen", usage: { inputTokens: 100, outputTokens: 10, estimated: true } });

  test("strips the model's thinking and is priced as c0mpute", async () => {
    const result = await c0mputeSummarizer({ generate: answer })("system", "prompt");
    expect(result).toMatchObject({ text: "Short abstract.", model: "c0mpute", refused: false });
    expect(costMicros(result.model!, result.usage)).toBeCloseTo(100 * 0.05 + 10 * 0.11);
  });

  test("a failure is the caller's to see: no other provider answers", async () => {
    await expect(c0mputeSummarizer({ generate: async () => { throw new Error("no node"); } })("system", "prompt")).rejects.toThrow("no node");
    await expect(c0mputeSummarizer({ generate: answer })("system", "x".repeat(40_001))).rejects.toThrow("40000");
  });
});
