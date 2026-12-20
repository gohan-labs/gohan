// docs/gohan/61 §3 step 6 (6b), 61-ink-step6-brief §3 「取原句（B2）」「引句核对（B2）」 and prereview-security S1-1..S1-3,
// 7-5..7-7, 8 S2-1..S2-3, 9-3, 9-4: quote_own_words and the quote check, on FICTIONAL data in temp folders, with fake models
// (no network, no cost). Runs in Asia/Shanghai (UTC+8). The streamed path goes through the real NDJSON route
// (sendTurnStream) on 127.0.0.1 with a free port (never 4321); what is "handed to speech" is what the page speaks: the
// streamed sentences, then `early.rest` (or `reply` when nothing was read early) — src/web/assistant.js:1138. No audio.
// PROVES: the tool gives the author's own line of an item, re-judged now (an item with a held / revoked source, an excluded
// day, a draft page, page-written and example lines, cc:/git:/answer: sources, bad or forged refs, a 4th call → the same
// fixed sentence); masks; no conversation id / chat: id / path in what the model gets; readPrivate + taint; approved
// quotes per turn (two conversations at once, an earlier turn's id); the quote check a–e (replace on a marker, keep a
// whole clause, keep her words of this conversation, someone else's words untouched, unverified → the fixed line); a fake
// model that changes her words — normal and streamed: what is spoken is the approved quote, and reply = speech = log text
// = history (= transcript()), `quotes` names the same line; early reading holds a quote written before a tool.
// DOES NOT PROVE: a real model's use of the tool or the marker, the page's card (B3), real data, real audio.
process.env.TZ = "Asia/Shanghai";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, QUOTE_NONE, QUOTE_TOOL, type CreateMessage, type TurnResult } from "../src/core/assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import type { DayTraces, Trace } from "../src/core/traces";
import { createDaySendable } from "../src/core/daySendable";
import { authorLineAt } from "../src/core/dayWords";
import { EXAMPLES } from "../src/core/examples";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import { UNVERIFIED_LINE, checkQuotes, holdsQuote, isClausesOf, type ApprovedQuote } from "../src/core/quoteCheck";
import { SentenceRelease } from "../src/core/wp1cSpeakEarly";
import { sendTurnStream } from "../src/server/wp1cReplyStream";

const TODAY = "2026-12-11";
const Y = "2026-12-10"; // 昨天
const D2 = "2026-12-09"; // 前天
const at = (day: string, hh: number, mm = 0, ss = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.000`).toISOString();
const ID = (n: number) => `i_${n.toString(16).padStart(10, "0")}`; // dailyReview itemId shape: "i_" + 10 hex
const OWN = "今天又被临时加需求，有点烦";
const WRONG = "今天又被临时加需求，特别生气";

const dirs: string[] = [];
after(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink6-quote-"));
  dirs.push(dir);
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const p = new NightlyPaths(dir);
  const secret = `proj:${path.join(dir, "code", "quiet-heron")}`;
  const open = `proj:${path.join(dir, "code", "open-kite")}`;
  return { dir, w, p, secret, open };
}
type W = Awaited<ReturnType<typeof world>>;
async function consent(x: W, secret: "granted" | "revoked") {
  await writeJsonAtomic(path.join(x.dir, "consent.json"), {
    [x.open]: { granted: true, at: "x", label: "open-kite", path: x.open.slice(5) },
    [x.secret]: { granted: secret !== "revoked", at: "x", label: "quiet-heron", path: x.secret.slice(5) },
  });
}
const traces = (x: W, day: string, ts: Trace[]) => writeJsonAtomic(x.p.traces(day), { date: day, collectedAt: "", sources: [], traces: ts } satisfies DayTraces);
async function log(x: W, lines: Record<string, unknown>[]) {
  const d = path.join(x.dir, "assistant");
  await fs.mkdir(d, { recursive: true });
  for (const e of lines) await fs.appendFile(path.join(d, `${String(e.at).slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
}
const said = (conv: string, when: string, text: string): Trace => ({ id: `chat:${conv}:${when}`, source: "assistant", at: when, text: `author said: ${text}`, untrusted: false, meta: { session: conv } });
const replied = (conv: string, when: string, text: string, read: string[] = []): Trace => ({ id: `chat:${conv}:${when}`, source: "assistant", at: when, text: `assistant replied: ${text}`, untrusted: false, meta: { session: conv, read } });
const page = (date: string, items: DayReview["items"], over: Partial<DayReview> = {}): DayReview =>
  ({ date, summary: `SUMMARY-${date}`, summarySources: [], items, observed: [], questions: [], answers: [], status: "done", created_at: `${date}T22:00:00Z`, ...over });
const u = (conv: string, when: string, text: string, extra: Record<string, unknown> = {}) => ({ at: when, conversationId: conv, role: "user", text, ...extra });
const r = (conv: string, when: string, text: string, extra: Record<string, unknown> = {}) => ({ at: when, conversationId: conv, role: "assistant", text, read: [], ...extra });

/** the 61 story: 周二 the author said OWN; the day page has a summary item (not her words) backed by that line */
async function story(x: W) {
  await consent(x, "granted");
  const s1 = at(Y, 18);
  await log(x, [u("s_tue", s1, OWN), r("s_tue", at(Y, 18, 0, 5), "听起来挺烦的")]);
  await traces(x, Y, [said("s_tue", s1, OWN), replied("s_tue", at(Y, 18, 0, 5), "听起来挺烦的")]);
  await x.w.saveDay(page(Y, [{ id: ID(1), kind: "felt", text: "对临时加需求感到烦躁", sources: [`chat:s_tue:${s1}`], verbatim: false }]));
  return { s1, ref: `${Y}#${ID(1)}` };
}

// ---- fake models ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as any as Anthropic.Message);
const tool = (name: string, input: any, pre = "") => msg([...(pre ? [{ type: "text", text: pre }] : []), { type: "tool_use", id: "t" + Math.random(), name, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const quote = (...refs: unknown[]) => tool(QUOTE_TOOL, { refs });

function assistant(x: W, script: Anthropic.Message[] | ((p: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>)) {
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(x.dir, "actions")), new AlwaysAllow(path.join(x.dir, "actions", "always.json")));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p, opts) => {
    calls.push(structuredClone(p));
    const m = typeof script === "function" ? await script(p) : script.shift()!;
    // a streaming model: the text is written (through onText) before the message is returned
    if (opts?.onText) for (const b of m.content) if (b.type === "text") for (const ch of b.text.match(/[\s\S]{1,3}/g) ?? []) opts.onText(ch);
    return structuredClone(m);
  };
  const a = new Assistant(x.w, create, {
    model: "m", logDir: path.join(x.dir, "assistant"), actions, now: () => new Date(`${TODAY}T10:00:00`),
    daySendable: () => createDaySendable({ dataDir: x.dir }),
    authorLine: (d, c, t) => authorLineAt(x.dir, d, c, t),
  });
  const session = sessions.get(undefined) as SessionState;
  return { a, calls, session };
}
/** the tool_result the fake model got in call n */
function toolResult(calls: Anthropic.MessageCreateParamsNonStreaming[], n = 1): string {
  const res = (calls[n]!.messages.at(-1)!.content as any[]).find((c) => c.type === "tool_result");
  return typeof res.content === "string" ? res.content : JSON.stringify(res.content);
}
async function quoteResult(x: W, refs: unknown[]) {
  const s = assistant(x, [quote(...refs), text("好。")]);
  await s.a.turn(s.session.id, "我昨天怎么说的？", s.session);
  return { ...s, raw: toolResult(s.calls) };
}
async function todayLog(x: W) {
  return (await fs.readFile(path.join(x.dir, "assistant", `${new Date(`${TODAY}T10:00:00`).toISOString().slice(0, 10)}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
}
const lastAssistantLog = async (x: W) => (await todayLog(x)).filter((e) => e.role === "assistant").at(-1);

// =============================== quote_own_words ===============================

test("quote_own_words: the author's own line behind an item — only {quoteId, date, text}; no conversation id, chat: id or path; readPrivate + taint", async () => {
  const x = await world();
  const { ref } = await story(x);
  const { raw, session } = await quoteResult(x, [ref]);
  const got = JSON.parse(raw);
  assert.deepEqual(got, [{ quoteId: "q1", date: Y, text: OWN }]);
  for (const no of ["s_tue", "chat:", x.dir, "听起来挺烦的", "SUMMARY", "anchor"]) assert.ok(!raw.includes(no), `${no} must not reach the model`);
  assert.equal(session.readPrivate, true);
  assert.equal(session.tainted, true);
  assert.ok(session.taintReasons.includes("wiki text: the author's own words"));
});

test("quote_own_words: an item with a held source (a revoked project, a reply after a 「只这一次」 read) gives nothing — control: granted gives her line", async () => {
  const x = await world();
  const a1 = at(Y, 9), u2 = at(Y, 15, 2), r1 = at(Y, 15, 1), r2 = at(Y, 15, 3);
  await log(x, [
    u("s_a", a1, "heron 那边弄完了，又加需求"),
    u("s_once", at(Y, 15), "读一下 heron"), r("s_once", r1, "heron 里写着 SECRET-ONE", { read: [x.secret] }),
    u("s_once", u2, "第二点详细说说"), r("s_once", r2, "第二点是 SECRET-TWO"),
  ]);
  await traces(x, Y, [
    said("s_a", a1, "heron 那边弄完了，又加需求"),
    { id: "cc:heron-1", source: "claude-code", projectId: x.secret, at: at(Y, 10), text: "改了登录", untrusted: true },
    said("s_once", u2, "第二点详细说说"), replied("s_once", r2, "第二点是 SECRET-TWO"),
  ]);
  await x.w.saveDay(page(Y, [
    { id: ID(2), kind: "did", text: "把 heron 的登录改完了，又加需求", sources: [`chat:s_a:${a1}`, "cc:heron-1"] },
    { id: ID(3), kind: "learned", text: "第二点和加需求有关", sources: [`chat:s_once:${u2}`, `chat:s_once:${r2}`] },
  ]));
  await consent(x, "granted");
  assert.deepEqual(JSON.parse((await quoteResult(x, [`${Y}#${ID(2)}`])).raw), [{ quoteId: "q1", date: Y, text: "heron 那边弄完了，又加需求" }], "control: granted");
  assert.deepEqual(JSON.parse((await quoteResult(x, [`${Y}#${ID(3)}`])).raw), [{ quoteId: "q1", date: Y, text: "第二点详细说说" }], "control: granted (memory on)");
  await consent(x, "revoked");
  assert.equal((await quoteResult(x, [`${Y}#${ID(2)}`])).raw, QUOTE_NONE, "mixed with a revoked project");
  assert.equal((await quoteResult(x, [`${Y}#${ID(3)}`])).raw, QUOTE_NONE, "with a reply held by 「只这一次」");
});

test("quote_own_words: an excluded day (「今晚先别写」) and a draft page give nothing", async () => {
  const x = await world();
  const { ref } = await story(x);
  await writeJsonAtomic(path.join(x.dir, "nightly", "config.json"), { enabled: true, skippedDays: [Y] });
  assert.equal((await quoteResult(x, [ref])).raw, QUOTE_NONE, "excluded");
  await writeJsonAtomic(path.join(x.dir, "nightly", "config.json"), { enabled: true, skippedDays: [] });
  assert.match((await quoteResult(x, [ref])).raw, /q1/, "control: not excluded");
  await x.w.saveDay(page(Y, (await x.w.getDay(Y))!.items, { status: "draft" }));
  assert.equal((await quoteResult(x, [ref])).raw, QUOTE_NONE, "draft");
});

test("quote_own_words: page-written sentences and home-page examples are not her words; cc: / git: / answer: sources give nothing", async () => {
  const x = await world();
  await consent(x, "granted");
  const lines = [
    ["s_p", at(Y, 8), "（练习结束：讲了项目的结构）"],
    ["s_p", at(Y, 8, 5), `（我允许你读取 open-kite）`],
    ["s_p", at(Y, 8, 10), EXAMPLES.chat],
  ] as const;
  await log(x, lines.map(([c, t, s], i) => u(c, t, s, i === 2 ? { example: "chat" } : {})));
  await traces(x, Y, [
    ...lines.map(([c, t, s]) => said(c, t, s)),
    { id: "cc:kite-1", source: "claude-code", projectId: x.open, at: at(Y, 11), text: "改了上传", untrusted: true },
    { id: "git:kite-abc", source: "git", projectId: x.open, at: at(Y, 12), text: "fix upload", untrusted: false },
  ]);
  await x.w.saveDay(page(Y, [
    { id: ID(4), kind: "did", text: "练习讲项目", sources: [`chat:s_p:${lines[0][1]}`] },
    { id: ID(5), kind: "did", text: "允许读取", sources: [`chat:s_p:${lines[1][1]}`] },
    { id: ID(6), kind: "did", text: "示例", sources: [`chat:s_p:${lines[2][1]}`] },
    { id: ID(7), kind: "did", text: "改了上传", sources: ["cc:kite-1", "git:kite-abc"] },
    { id: ID(8), kind: "did", text: "回答", sources: ["answer:2026-12-10#q_0000000000"] },
  ]));
  for (const n of [4, 5, 6, 7, 8]) assert.equal((await quoteResult(x, [`${Y}#${ID(n)}`])).raw, QUOTE_NONE, `item ${n}`);
});

test("quote_own_words: bad, forged or too many refs, an unknown item, and a 4th call in one turn → the same fixed sentence", async () => {
  const x = await world();
  const { ref } = await story(x);
  for (const refs of [[], ["x"], [`${Y}#i_felt1`], [`chat:s_tue:${at(Y, 18)}`], [`${Y}#../../consent`], [`${Y}#${ID(1)}`, ref, ref, ref], [42], [`${Y}#${ID(99)}`], [`2026-02-31#${ID(1)}`]])
    assert.equal((await quoteResult(x, refs)).raw, QUOTE_NONE, JSON.stringify(refs));
  const notArray = assistant(x, [tool(QUOTE_TOOL, { refs: ref }), text("好。")]);
  await notArray.a.turn(notArray.session.id, "x", notArray.session);
  assert.equal(toolResult(notArray.calls), QUOTE_NONE, "refs not a list");
  // four calls in one turn (one message with four tool_use blocks): the 4th gets the fixed sentence
  const many = msg([1, 2, 3, 4].map((i) => ({ type: "tool_use", id: `t${i}`, name: QUOTE_TOOL, input: { refs: [ref] } })), "tool_use");
  const four = assistant(x, [many, text("好。")]);
  await four.a.turn(four.session.id, "x", four.session);
  const results = (four.calls[1]!.messages.at(-1)!.content as any[]).filter((c) => c.type === "tool_result").map((c) => c.content);
  assert.equal(results.length, 4);
  assert.deepEqual(results.slice(0, 3).map((t) => JSON.parse(t)[0].quoteId), ["q1", "q1", "q1"], "the first three answer (the same line keeps its id)");
  assert.equal(results[3], QUOTE_NONE, "the 4th does not");
});

test("quote_own_words: an invented email and phone are masked in the tool result (the nightly's clean)", async () => {
  const x = await world();
  await consent(x, "granted");
  const t = at(Y, 20);
  const words = "发到 lin.test@example.com 或者打 +86 138 0013 8000";
  await log(x, [u("s_m", t, words)]);
  await traces(x, Y, [said("s_m", t, words)]);
  await x.w.saveDay(page(Y, [{ id: ID(9), kind: "next", text: "要联系对方", sources: [`chat:s_m:${t}`] }]));
  const { raw } = await quoteResult(x, [`${Y}#${ID(9)}`]);
  assert.deepEqual(JSON.parse(raw), [{ quoteId: "q1", date: Y, text: "发到 «email» 或者打 «phone»" }]);
  assert.ok(!raw.includes("example.com") && !raw.includes("138"), raw);
});

test("approved quotes belong to one turn of one conversation: two conversations at once don't mix, an earlier turn's id is not valid", async () => {
  const x = await world();
  const { ref } = await story(x);
  const t2 = at(D2, 21);
  await log(x, [u("s_mon", t2, "周一也被加了需求，算了")]);
  await traces(x, D2, [said("s_mon", t2, "周一也被加了需求，算了")]);
  await x.w.saveDay(page(D2, [{ id: ID(10), kind: "felt", text: "周一也加需求", sources: [`chat:s_mon:${t2}`] }]));
  const ref2 = `${D2}#${ID(10)}`;
  // one Assistant, two conversations whose turns interleave: each writes a changed quote under its own q1
  let gate!: () => void;
  const both = new Promise<void>((res) => { let n = 0; gate = () => { if (++n === 2) res(); }; });
  const s = assistant(x, async (p) => {
    const first = p.messages[0]!.content as string;
    const mine = first.includes("A") ? ref : ref2;
    if (p.messages.length === 1) return quote(mine);
    gate(); await both; // both conversations have their approved quote before either answers
    return text("你那天说「随便改的词」⟦q1⟧。");
  });
  const [ra, rb] = await Promise.all([s.a.turn("conv-A", "A 我那天怎么说的", s.session), s.a.turn("conv-B", "B 我那天怎么说的", s.session)]);
  assert.equal(ra.reply, `你那天说「${OWN}」。`);
  assert.equal(rb.reply, "你那天说「周一也被加了需求，算了」。");
  assert.deepEqual(ra.quotes, [{ date: Y, anchor: "180000", text: OWN }]);
  assert.deepEqual(rb.quotes, [{ date: D2, anchor: "210000", text: "周一也被加了需求，算了" }]);
  // the next turn of conversation A, no tool call: last turn's q1 is not valid → unverified, marker gone
  const next = assistant(x, [quote(ref), text("好。"), text(`你说「${WRONG}」⟦q1⟧。还有⟦q9⟧。`)]);
  await next.a.turn("conv-C", "我那天怎么说的", next.session);
  const r2 = await next.a.turn("conv-C", "再说一遍", next.session);
  // B4 (brief §6 游离标记): ⟦q9⟧ not right after a closing quote makes its own sentence unverified too — one fixed line
  assert.equal(r2.reply, UNVERIFIED_LINE);
  assert.equal(r2.quotes, undefined);
});

// =============================== the quote check ===============================

test("假模型改词 (normal path): the approved quote is what is said; reply = log text = history = transcript(); quotes names that line", async () => {
  const x = await world();
  const { ref } = await story(x);
  const s = assistant(x, [tool("search_wiki", { query: "加需求" }), quote(ref), text(`你昨天说「${WRONG}」⟦q1⟧。`), text("嗯。")]);
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？", s.session);
  const spoken = res.reply; // the normal path speaks `reply` (no early reading)
  assert.equal(spoken, `你昨天说「${OWN}」。`);
  assert.ok(!spoken.includes("特别生气") && !spoken.includes("⟦"));
  assert.equal((await lastAssistantLog(x)).text, spoken, "log text");
  assert.equal(s.a.transcript(s.session.id).at(-1)!.text, spoken, "transcript()");
  assert.deepEqual(res.quotes, [{ date: Y, anchor: "180000", text: OWN }]);
  assert.equal(res.early, undefined);
  // the history the next call carries holds the same text
  await s.a.turn(s.session.id, "好", s.session);
  const hist = s.calls.at(-1)!.messages;
  const lastText = (hist.at(-2)!.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  assert.equal(lastText, spoken, "history");
  // the log has no new field
  const keys = Object.keys((await todayLog(x)).filter((e) => e.role === "assistant").at(-2)!).sort();
  assert.ok(!keys.some((k) => /quote/i.test(k)), keys.join(","));
});

/** the NDJSON route, as the page gets it: sentences, then the final; what is spoken = sentences + early.rest (or reply) */
async function streamed(run: (signal: AbortSignal, say: (t: string) => void) => Promise<TurnResult>) {
  const srv = http.createServer((_req, res) => sendTurnStream(res, { id: "s1" }, run));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  try {
    const port = (srv.address() as any).port;
    assert.notEqual(port, 4321);
    const lines = (await (await fetch(`http://127.0.0.1:${port}/`)).text()).trim().split("\n").map((l) => JSON.parse(l));
    const sentences = lines.filter((l) => l.t === "sentence").map((l) => l.text as string);
    const final = lines.find((l) => l.t === "final");
    const rest = final.early ? final.early.rest : final.reply;
    return { sentences, final, spoken: sentences.join("") + rest, rest };
  } finally { srv.close(); }
}

test("假模型改词 (streamed path): a changed quote written before the tool is never read early; what is spoken has the approved quote; rest = reply = log = history", async () => {
  const x = await world();
  const { ref } = await story(x);
  // the first call writes three sentences, the 2nd quotes her (changed), then calls the tool
  const script = [tool(QUOTE_TOOL, { refs: [ref] }, `好的。你昨天说「${WRONG}」。我查一下。`), text(`你昨天说「${WRONG}」⟦q1⟧。`)];
  const t = assistant(x, script);
  const out = await streamed((signal, say) => t.a.turn(t.session.id, "我昨天怎么说的？", t.session, undefined, { signal, onSentence: say }));
  assert.deepEqual(out.sentences, ["好的。"], "the quoted sentence (and what follows) waits for the check");
  assert.ok(!out.spoken.includes("特别生气"), out.spoken);
  assert.equal(out.spoken, `好的。你昨天说「${OWN}」。`);
  assert.equal(out.rest, out.final.reply, "rest = reply");
  assert.equal((await lastAssistantLog(x)).text, out.final.reply, "log text");
  assert.equal(t.a.transcript(t.session.id).at(-1)!.text, out.final.reply, "history");
  assert.deepEqual(out.final.quotes, [{ date: Y, anchor: "180000", text: OWN }]);
  // the first call's text in the history no longer holds the changed words either
  assert.ok(!JSON.stringify(t.a.transcript(t.session.id)).includes("特别生气"));
});

test("streamed, a tool turn: a relay (no 你, no marker) or a dated quote written before the lookup is never read early", async () => {
  for (const first of [`有人写「${OWN}」，还说「不想干了」。我查一下。`, `12 月 10 日那句「特别生气」我记得。我查一下。`]) {
    const x = await world();
    const { ref } = await story(x);
    const t = assistant(x, [tool(QUOTE_TOOL, { refs: [ref] }, first), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
    const out = await streamed((signal, say) => t.a.turn(t.session.id, "我昨天怎么说的？", t.session, undefined, { signal, onSentence: say }));
    assert.deepEqual(out.sentences, [], first);
    assert.equal(out.spoken, `你昨天说「${OWN}」。`);
    assert.deepEqual(out.final.quotes, [{ date: Y, anchor: "180000", text: OWN }]);
  }
});

test("streamed, one call only: the rest is cut from the CHECKED text (an unverified 你说「…」 becomes the fixed line)", async () => {
  const x = await world();
  await story(x);
  const t = assistant(x, [text(`嗯。你说「${WRONG}」。`)]);
  const out = await streamed((signal, say) => t.a.turn(t.session.id, "我昨天怎么说的？", t.session, undefined, { signal, onSentence: say }));
  assert.deepEqual(out.sentences, ["嗯。"]);
  assert.equal(out.final.early.rest, UNVERIFIED_LINE);
  assert.equal(out.spoken, `嗯。${UNVERIFIED_LINE}`);
  assert.equal(out.final.reply, out.spoken, "screen = speech");
  assert.equal((await lastAssistantLog(x)).text, out.final.reply);
  assert.equal(out.final.quotes, undefined);
});

test("early reading: a sentence that opens a quote or carries a marker, and everything after it, is held", () => {
  const rel = new SentenceRelease();
  assert.deepEqual(rel.push("好的。你说「有点烦」。我查一下。还有"), ["好的。"]);
  assert.deepEqual(rel.end("end_turn"), []);
  const m = new SentenceRelease();
  assert.deepEqual(m.push("嗯。有点烦⟦q1⟧。后面。"), ["嗯。"]);
  for (const s of ["「", "『", "“", "‘", '"', "⟦"]) assert.ok(holdsQuote(`x${s}y`), s);
  assert.ok(!holdsQuote("今天没有安排。"));
});

test("two days with the same word: the marker decides which line; a whole clause is kept as is; the day page's summary is not her words", async () => {
  const approved = new Map<string, ApprovedQuote>([["q1", { date: Y, anchor: "180000", text: OWN }], ["q2", { date: D2, anchor: "210000", text: "周一也被加了需求，算了" }]]);
  // the model put Monday's words under Tuesday's id: Tuesday's line is said
  let c = checkQuotes("你昨天说「周一也被加了需求，算了」⟦q1⟧。", approved);
  assert.equal(c.text, `你昨天说「${OWN}」。`);
  assert.deepEqual(c.used.map((q) => q.date), [Y]);
  // no marker, exactly Monday's line → kept, Monday counts
  c = checkQuotes("你前天说「周一也被加了需求，算了」。", approved);
  assert.equal(c.text, "你前天说「周一也被加了需求，算了」。");
  assert.deepEqual(c.used.map((q) => q.date), [D2]);
  // a whole clause of the approved line is kept (no marker or with it)
  assert.equal(checkQuotes("你说「有点烦」⟦q1⟧。", approved).text, "你说「有点烦」。");
  assert.equal(checkQuotes("你说「有点烦」。", approved).used.length, 1);
  // half a clause is not a clause
  assert.equal(checkQuotes("你说「点烦」。", approved).text, UNVERIFIED_LINE);
  assert.ok(isClausesOf("今天又被临时加需求", OWN) && !isClausesOf("又被临时", OWN));
  // the day page's summary written as her words: unverified (no marker) / replaced (with one)
  assert.equal(checkQuotes("你说「对临时加需求感到烦躁」。", approved).text, UNVERIFIED_LINE);
  assert.equal(checkQuotes("你说「对临时加需求感到烦躁」⟦q1⟧。", approved).text, `你说「${OWN}」。`);
});

test("several quotes are judged one by one; someone else's words are left alone and give no quotes", () => {
  const approved = new Map<string, ApprovedQuote>([["q1", { date: Y, anchor: "180000", text: OWN }], ["q2", { date: D2, anchor: "210000", text: "周一也被加了需求，算了" }]]);
  let c = checkQuotes("你说「乱写的一」⟦q1⟧，后来又说「乱写的二」⟦q2⟧。", approved);
  assert.equal(c.text, `你说「${OWN}」，后来又说「周一也被加了需求，算了」。`);
  assert.deepEqual(c.used.map((q) => q.quoteId), ["q1", "q2"]);
  c = checkQuotes("你说「乱写的一」⟦q1⟧。你也说过「编的」。还有别的。", approved);
  assert.equal(c.text, `你说「${OWN}」。${UNVERIFIED_LINE}还有别的。`);
  assert.deepEqual(c.used.map((q) => q.quoteId), ["q1"]);
  c = checkQuotes("你说「编的一」，又说「编的二」。你昨天说「编的三」。", approved);
  assert.equal(c.text, UNVERIFIED_LINE, "the fixed line is said once");
  for (const other of ["你同事说「先别急」。", "他说「明天再说」。", "这本书叫「活着」。", "The sign said \"closed\"."]) {
    const o = checkQuotes(other, approved);
    assert.equal(o.text, other, other);
    assert.equal(o.used.length, 0);
  }
  assert.equal(checkQuotes('You said "I am furious".', approved).text, UNVERIFIED_LINE, "English hint");
});

test("someone else's words in a reply with a real quote this turn: not replaced, no quotes", async () => {
  const x = await world();
  const { ref } = await story(x);
  const s = assistant(x, [quote(ref), text("你同事说「先别急」。")]);
  const res = await s.a.turn(s.session.id, "我同事怎么说的", s.session);
  assert.equal(res.reply, "你同事说「先别急」。");
  assert.equal(res.quotes, undefined, "取了原句但最后没用: no quotes");
  assert.equal(s.session.readPrivate, true, "the tool still marked the session");
  assert.equal(s.session.tainted, true);
});

test("a revoked source: nothing approved, so 你说「…」 becomes the fixed line and nothing is quoted", async () => {
  const x = await world();
  const a1 = at(Y, 9);
  await log(x, [u("s_a", a1, "heron 那边弄完了，又加需求")]);
  await traces(x, Y, [said("s_a", a1, "heron 那边弄完了，又加需求"), { id: "cc:heron-1", source: "claude-code", projectId: x.secret, at: at(Y, 10), text: "改了登录", untrusted: true }]);
  await x.w.saveDay(page(Y, [{ id: ID(2), kind: "did", text: "把 heron 的登录改完了", sources: [`chat:s_a:${a1}`, "cc:heron-1"] }]));
  await consent(x, "revoked");
  const s = assistant(x, [quote(`${Y}#${ID(2)}`), text("你说「heron 那边弄完了，又加需求」⟦q1⟧。")]);
  const res = await s.a.turn(s.session.id, "我那天怎么说的", s.session);
  assert.equal(toolResult(s.calls), QUOTE_NONE);
  assert.equal(res.reply, UNVERIFIED_LINE);
  assert.equal(res.quotes, undefined);
  assert.equal((await lastAssistantLog(x)).text, UNVERIFIED_LINE);
});

test("her own words of this conversation are kept and give no quotes; a 你说「…」 that matches nothing becomes the fixed line", async () => {
  const x = await world();
  await story(x);
  const s = assistant(x, [text("嗯。"), text("你刚才说「我今天有点累」，那就早点休息。"), text("你说「我想辞职」。")]);
  await s.a.turn(s.session.id, "我今天有点累", s.session);
  const kept = await s.a.turn(s.session.id, "怎么办", s.session);
  assert.equal(kept.reply, "你刚才说「我今天有点累」，那就早点休息。");
  assert.equal(kept.quotes, undefined);
  const bad = await s.a.turn(s.session.id, "我之前说过什么", s.session);
  assert.equal(bad.reply, UNVERIFIED_LINE);
  assert.equal((await lastAssistantLog(x)).text, UNVERIFIED_LINE);
});

test("B2 收尾: an instruction (你说「开始」就行) is not her words — kept, no quotes; with a past-time word, or no tail, it is still checked", () => {
  const approved = new Map<string, ApprovedQuote>([["q1", { date: Y, anchor: "180000", text: OWN }]]);
  for (const t of ["你说「开始」就行。", "你就说「关掉」吧。", "想收起的话你说「关掉」一声。", "你也说「好了」就可以。", "Just say “stop”.", 'Say "stop" to end it.']) {
    const c = checkQuotes(t, approved);
    assert.equal(c.text, t, t);
    assert.equal(c.used.length, 0, t);
  }
  for (const t of ["你那天说「特别生气」就行了吗？", "你说「特别生气」。", "你昨天说「特别生气」吧。", "你说过「特别生气」就好。", "You said “so angry”."])
    assert.equal(checkQuotes(t, approved).text, UNVERIFIED_LINE, t);
});

test("B2 收尾, through a turn: 你说「开始」就行 stays as written, in the reply and the log", async () => {
  const x = await world();
  await story(x);
  const s = assistant(x, [text("卡片在屏幕上，你说「开始」就行。")]);
  const res = await s.a.turn(s.session.id, "怎么开始", s.session);
  assert.equal(res.reply, "卡片在屏幕上，你说「开始」就行。");
  assert.equal(res.quotes, undefined);
  assert.equal((await lastAssistantLog(x)).text, res.reply);
});

// =============================== B4 (brief §6, post-review §2) ===============================
// Every sentence the post-review reproduced is a case below; each kind also goes through a whole turn, normal and streamed
// (screen = speech = log = history).

const Q = (text: string, date = Y, anchor = "180000"): Map<string, ApprovedQuote> => new Map([["q1", { date, anchor, text }]]);
const LONG = "今天好累。又加需求"; // an approved line with a full stop inside it

test("B4 hints: 你那天晚上说 / 你昨晚说 / 您说 / 你当时的说法是 / 你吐槽说 / 你那天说，「」 / 「」——这是你那天的原话 → the fixed line (nothing approved); 你同事说 / 你妈说 → untouched", () => {
  // all cases in one comparison: a failure names every sentence that was not replaced, not just the first
  const fixedOnes = ["你那天晚上说「特别生气」。", "你昨晚说「特别生气」。", "您说「特别生气」。", "你当时的说法是「特别生气」。", "你吐槽说「特别生气」。", "你那天说，「特别生气」。", "「特别生气」——这是你那天的原话。"];
  assert.deepEqual(Object.fromEntries(fixedOnes.map((t) => [t, checkQuotes(t, new Map()).text])), Object.fromEntries(fixedOnes.map((t) => [t, UNVERIFIED_LINE])));
  for (const t of fixedOnes) assert.equal(checkQuotes(t, new Map()).used.length, 0, t);
  for (const t of ["你同事说「特别生气」。", "你妈说「早点睡，别熬夜」。"]) {
    const c = checkQuotes(t, new Map());
    assert.equal(c.text, t, t);
    assert.equal(c.used.length, 0, t);
  }
});

test("B4 cutting: a full stop inside her words never cuts the quote (the inside is masked before sentences are cut)", () => {
  // as written in the post-review: both quotes sit in ONE sentence (cut at 。！？ only), so the unverified second one turns
  // that whole sentence into the fixed line — no quote is cut in half, 「我想辞职」 is never said, nothing is counted
  let c = checkQuotes("你说「今天好累。又改需求」⟦q1⟧，你还说「我想辞职」。", Q(LONG));
  assert.equal(c.text, UNVERIFIED_LINE);
  assert.ok(!c.text.includes("我想辞职") && !c.text.includes("「今天好累。那天"));
  assert.equal(c.used.length, 0);
  // the same two quotes in two sentences: the first becomes the approved line (whole, its 。 kept), the second the fixed line
  c = checkQuotes("你说「今天好累。又改需求」⟦q1⟧。你还说「我想辞职」。", Q(LONG));
  assert.equal(c.text, `你说「${LONG}」。${UNVERIFIED_LINE}`);
  assert.deepEqual(c.used.map((u) => u.text), [LONG]);
  // the approved line as is: kept (marker out), counted
  c = checkQuotes("你说「今天好累。又加需求」⟦q1⟧。", Q(LONG));
  assert.equal(c.text, `你说「${LONG}」。`);
  assert.deepEqual(c.used.map((u) => u.text), [LONG]);
});

test("B4 relay: 你那天说「真原句」⟦q1⟧，还说「编的」 → the sentence becomes the fixed line; 还说 after someone else's words stays e", () => {
  let c = checkQuotes("你那天说「有点烦」⟦q1⟧，还说「特别生气」。", Q("有点烦"));
  assert.equal(c.text, UNVERIFIED_LINE);
  assert.equal(c.used.length, 0);
  c = checkQuotes("你那天说「有点烦」⟦q1⟧。后来还说「特别生气」。", Q("有点烦")); // another sentence: no relay, no hint → e
  assert.equal(c.text, "你那天说「有点烦」。后来还说「特别生气」。");
  c = checkQuotes("你同事说「先别急」，还说「明天再说」。", new Map());
  assert.equal(c.text, "你同事说「先别急」，还说「明天再说」。");
});

test("B4 instruction exception: only with no past time, nothing between the hint and the quote, a tail right after, and not 吧？", () => {
  const checked = ["昨天你说「特别生气」吧？", "你说的是「特别生气」吧？", "你说「特别生气」吧？", "你那天晚上说「特别生气」就行了吗？"];
  assert.deepEqual(Object.fromEntries(checked.map((t) => [t, checkQuotes(t, new Map()).text])), Object.fromEntries(checked.map((t) => [t, UNVERIFIED_LINE])));
  const kept = ["你说「开始」就行", "你就说「关掉」吧", "你说「开始」就行。", "你就说「关掉」吧。"];
  assert.deepEqual(kept.map((t) => checkQuotes(t, new Map()).text), kept);
});

test("B4 stray marker: a marker not right after a closing quote → its sentence is the fixed line (even a valid one)", () => {
  assert.equal(checkQuotes("你那天说我很累⟦q1⟧。", Q("我很累")).text, UNVERIFIED_LINE);
  assert.equal(checkQuotes("好的。你那天说我很累⟦q1⟧。别担心。", Q("我很累")).text, `好的。${UNVERIFIED_LINE}别担心。`);
});

test("B4 rule c: 2+ characters running on in her words of this conversation are kept (no quotes) — not with a past day, not a page-written sentence or an example", () => {
  const own = ["帮我找一下上传那个问题"];
  let c = checkQuotes("你说的「上传那个问题」是指哪个？", new Map(), own);
  assert.equal(c.text, "你说的「上传那个问题」是指哪个？");
  assert.equal(c.used.length, 0);
  // she led it (你那天是不是说「X」); the reply gives X as her words of that day: not c
  c = checkQuotes("你那天说「上传那个问题」。", new Map(), ["你那天是不是说「上传那个问题」"]);
  assert.equal(c.text, UNVERIFIED_LINE);
  // a sentence the page wrote for her, an example: not her words
  assert.equal(checkQuotes("你说「讲了项目的结构」。", new Map(), ["（练习结束：讲了项目的结构）"]).text, UNVERIFIED_LINE);
  assert.equal(checkQuotes("你说「没再加需求」。", new Map(), [EXAMPLES.chat]).text, UNVERIFIED_LINE);
  // one character is not enough
  assert.equal(checkQuotes("你说「传」。", new Map(), own).text, UNVERIFIED_LINE);
});

test("B4 quote kinds and zero-width: ASCII ' , ＂＂, ｢｣, 〝〞 and 你\\u200b说 are checked; apostrophes are not quotes", () => {
  for (const t of ["you said 'so angry'.", "你说＂特别生气＂。", "你说｢特别生气｣。", "你说〝特别生气〞。", "你​说「特别生气」。", "你说‍「特别生气」。"])
    assert.equal(checkQuotes(t, new Map()).text, UNVERIFIED_LINE, JSON.stringify(t));
  for (const t of ["It's fine, don't worry.", "The sign said 'closed'.", "Just say 'stop'."]) assert.equal(checkQuotes(t, new Map()).text, t, t);
  assert.ok(holdsQuote("you said 'so angry'.") && holdsQuote("你说｢x｣") && holdsQuote("你说〝x〞") && holdsQuote("你说＂x＂") && !holdsQuote("It's fine, don't worry."));
  // an approved line in the new kinds: kept, counted
  assert.deepEqual(checkQuotes("你说｢有点烦｣⟦q1⟧。", Q("有点烦")).used.map((u) => u.text), ["有点烦"]);
});

/** a day with one line of hers (`words`) behind one item; returns the ref */
async function storyWith(x: W, words: string, hh = 18) {
  await consent(x, "granted");
  const s1 = at(Y, hh);
  await log(x, [u("s_b4", s1, words), r("s_b4", at(Y, hh, 0, 5), "嗯")]);
  await traces(x, Y, [said("s_b4", s1, words)]);
  await x.w.saveDay(page(Y, [{ id: ID(40), kind: "felt", text: "一条概括", sources: [`chat:s_b4:${s1}`] }]));
  return `${Y}#${ID(40)}`;
}
/** one whole turn, normal or streamed: returns what was shown / spoken / logged / kept in the history (asserted equal) */
async function whole(x: W, script: Anthropic.Message[], said: string, streamedPath: boolean, before: string[] = []) {
  const s = assistant(x, [...before.map(() => text("好。")), ...script]);
  for (const b of before) await s.a.turn(s.session.id, b, s.session);
  let screen: string, speech: string, quotes: TurnResult["quotes"];
  if (streamedPath) {
    const out = await streamed((signal, say) => s.a.turn(s.session.id, said, s.session, undefined, { signal, onSentence: say }));
    screen = out.final.reply; speech = out.spoken; quotes = out.final.quotes;
  } else {
    const res = await s.a.turn(s.session.id, said, s.session);
    screen = res.reply; speech = res.reply; quotes = res.quotes;
  }
  const logged = (await lastAssistantLog(x)).text;
  const hist = s.a.transcript(s.session.id).at(-1)!.text;
  assert.equal(speech, screen, "screen = speech");
  assert.equal(logged, screen, "log = screen");
  assert.equal(hist, screen, "history = screen");
  assert.ok(!screen.includes("⟦"), screen);
  return { screen, quotes };
}

for (const streamedPath of [false, true]) {
  const how = streamedPath ? "streamed" : "normal";
  test(`B4 whole turn (${how}): hints — 你昨晚说「编的」 → the fixed line; 你同事说「…」 untouched`, async () => {
    const x = await world();
    await story(x);
    let w = await whole(x, [text(`嗯。你昨晚说「${WRONG}」。`)], "我昨晚怎么说的", streamedPath);
    assert.equal(w.screen, `嗯。${UNVERIFIED_LINE}`);
    assert.equal(w.quotes, undefined);
    w = await whole(x, [text("嗯。你同事说「先别急」。")], "同事怎么说", streamedPath);
    assert.equal(w.screen, "嗯。你同事说「先别急」。");
  });
  test(`B4 whole turn (${how}): an approved line with a full stop — said whole, counted; a second unverified quote in its own sentence → the fixed line`, async () => {
    const x = await world();
    const ref = await storyWith(x, LONG);
    const w = await whole(x, [quote(ref), text("你说「今天好累。又改需求」⟦q1⟧。你还说「我想辞职」。")], "我那天怎么说的", streamedPath);
    assert.equal(w.screen, `你说「${LONG}」。${UNVERIFIED_LINE}`);
    assert.deepEqual(w.quotes, [{ date: Y, anchor: "180000", text: LONG }]);
  });
  test(`B4 whole turn (${how}): relay — 你那天说「真」⟦q1⟧，还说「编的」 → the fixed line, no card`, async () => {
    const x = await world();
    const ref = await storyWith(x, "有点烦");
    const w = await whole(x, [quote(ref), text("你那天说「有点烦」⟦q1⟧，还说「特别生气」。")], "我那天怎么说的", streamedPath);
    assert.equal(w.screen, UNVERIFIED_LINE);
    assert.equal(w.quotes, undefined);
  });
  test(`B4 whole turn (${how}): 你说的是「编的」吧？ → the fixed line; 你就说「关掉」吧 → as written`, async () => {
    const x = await world();
    await story(x);
    let w = await whole(x, [text("嗯。你说的是「特别生气」吧？")], "我说过什么", streamedPath);
    assert.equal(w.screen, `嗯。${UNVERIFIED_LINE}`);
    w = await whole(x, [text("想收起，你就说「关掉」吧。")], "怎么收起", streamedPath);
    assert.equal(w.screen, "想收起，你就说「关掉」吧。");
  });
  test(`B4 whole turn (${how}): a stray marker — 你那天说我很累⟦q1⟧ → the fixed line, no card`, async () => {
    const x = await world();
    const ref = await storyWith(x, "我很累");
    const w = await whole(x, [quote(ref), text("嗯。你那天说我很累⟦q1⟧。")], "我那天怎么说的", streamedPath);
    assert.equal(w.screen, `嗯。${UNVERIFIED_LINE}`);
    assert.equal(w.quotes, undefined);
  });
  test(`B4 whole turn (${how}): rule c — her words of this conversation kept; led to a past day → fixed; a page-written sentence is not hers`, async () => {
    const x = await world();
    await story(x);
    let w = await whole(x, [text("你说的「上传那个问题」是指哪个？")], "就是那个", streamedPath, ["帮我找一下上传那个问题"]);
    assert.equal(w.screen, "你说的「上传那个问题」是指哪个？");
    assert.equal(w.quotes, undefined);
    w = await whole(x, [text("对，你那天说「上传那个问题」。")], "对吗", streamedPath, ["你那天是不是说「上传那个问题」"]);
    assert.equal(w.screen, UNVERIFIED_LINE);
    w = await whole(x, [text("你说「讲了项目的结构」。")], "我刚才练了什么", streamedPath, ["（练习结束：讲了项目的结构）"]);
    assert.equal(w.screen, UNVERIFIED_LINE);
  });
  test(`B4 whole turn (${how}): quote kinds and zero-width — you said 'so angry' / ＂＂ / ｢｣ / 〝〞 / 你\\u200b说 → the fixed line`, async () => {
    const x = await world();
    await story(x);
    for (const t of ["you said 'so angry'.", "你说＂特别生气＂。", "你说｢特别生气｣。", "你说〝特别生气〞。", "你​说「特别生气」。"]) {
      const w = await whole(x, [text(`嗯。${t}`)], "我说过什么", streamedPath);
      assert.equal(w.screen, `嗯。${UNVERIFIED_LINE}`, JSON.stringify(t));
    }
  });
}

// =============================== B4 收尾 (coordinator 12-12): how Gohan teaches her what to say ===============================
const TEACH = ["你可以说「打开详情」。", "你说「打开详情」就能看到。", "你可以问「明天天气怎么样」。", "想看的话，你直接说「打开详情」。", "你可以说「关掉」，我就收起来。"];

test("B4 收尾: teaching what to say (a modal word, a 就能 / 我就 … tail, a 「…的话，」 condition) is left alone, no quotes; with a past day it is still checked", () => {
  const got = TEACH.map((t) => checkQuotes(t, new Map()));
  assert.deepEqual(got.map((c) => c.text), TEACH);
  assert.deepEqual(got.map((c) => c.used.length), TEACH.map(() => 0));
  const still = ["你那天可以说「特别生气」吗", "你昨天说「特别生气」，我就记下了。", "你那天晚上说「特别生气」。", "你说的是「特别生气」吧？", "你说过「特别生气」就好。"];
  assert.deepEqual(Object.fromEntries(still.map((t) => [t, checkQuotes(t, new Map()).text])), Object.fromEntries(still.map((t) => [t, UNVERIFIED_LINE])));
});

for (const streamedPath of [false, true]) {
  test(`B4 收尾 whole turn (${streamedPath ? "streamed" : "normal"}): 好的。你可以说「打开详情」。 is said as written; 你昨天说「编的」，我就记下了。 → the fixed line`, async () => {
    const x = await world();
    await story(x);
    let w = await whole(x, [text("好的。你可以说「打开详情」。想看的话，你直接说「打开详情」。")], "怎么看详情", streamedPath);
    assert.equal(w.screen, "好的。你可以说「打开详情」。想看的话，你直接说「打开详情」。");
    assert.equal(w.quotes, undefined);
    w = await whole(x, [text("嗯。你昨天说「特别生气」，我就记下了。")], "我昨天说了什么", streamedPath);
    assert.equal(w.screen, `嗯。${UNVERIFIED_LINE}`);
  });
}
