// docs/gohan/61 §3 step 7, 61-ink-step7-brief §2 §3 「对话工具」 §4 (author 1a 2a), prereview-security S1-3 / S1-4 / S2-3 / 9
// (B2): the week_summary tool in a real Assistant turn, checked on the NEXT MODEL INPUT (the tool_result the fake model gets),
// the session's marks, the turn's log line and TurnResult. Fictional data in temp folders (the same world as
// tests/inkStep7Week.test.ts), the real weekSummary reader (today's grants), scripted fake models (no network, no cost).
// PROVES:
//   · all granted: the model gets {state, from, to, lines:[{text, days}]} — the three lines without any quote mark, no
//     pattern / item / conversation id, no path; readPrivate and taint are set; the project behind a line is in the
//     turn's logged `read`; the screen gets the 「上周」 card (show.kind week) and the log line carries no shown / note;
//   · 撤授权保留记录 (memory off, reading revoked; records kept): only the line not resting on the project, which shares a day
//     page with the project's item (同一日页一项来源失效); the project is not in `read`;
//   · 「不对」 then 撤销: the rejected line is not in the next model input of the same conversation, and is back after undo;
//   · the weekly patterns switched off → {state: off, say, lines: []}, no card; a broken consent file → unreadable;
//   · any error (a throwing reader with a path in its message) → the one fixed sentence, no path, no message; nothing
//     injected → the same; a third call in one turn → the same;
//   · marks are set BEFORE the read (a reader that throws still leaves readPrivate + taint);
//   · a fake model that retells the line (你上周两次在面试后都觉得很累。) → reply unchanged, TurnResult.quotes empty (not the
//     「那天的原话我没核对上」 line); the pattern's own words in 「」 as hers are still replaced (never an approved quote).
// DOES NOT PROVE: a real model choosing the tool, saying only the first line or offering the rest (SYSTEM wording); the
// page's card and panel (tests/e2e/ink7_week_talk_ui.py); real data.
process.env.TZ = "Asia/Shanghai";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, WEEK_NONE, WEEK_TOOL, type CreateMessage } from "../src/core/assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import { answerPattern, unrejectPattern, weekFile, weekStateLine, weekSummary, type WeekSummary } from "../src/core/weeklyRun";
import type { Pattern, WeekPatterns } from "../src/core/weeklyPatterns";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import type { DayTraces, Trace } from "../src/core/traces";
import { UNVERIFIED_LINE } from "../src/core/quoteCheck";

const TODAY = "2026-12-14"; // Monday → the week 2026-12-07 … 2026-12-13 (2026-W50)
const W = "2026-W50";
const WED = "2026-12-09", FRI = "2026-12-11";
const NOW = new Date(`${TODAY}T09:00:00`);
const QUOTE_CHARS = /[「」『』“”‘’"＂｢｣〝〞〟⟦⟧]/;

const dirs: string[] = [];
after(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink7-tool-"));
  dirs.push(dir);
  return { dir, p: new NightlyPaths(dir), wiki: new JsonWikiStore(path.join(dir, "wiki")), proj: `proj:${path.join(dir, "code", "quiet-heron")}` };
}
type World = Awaited<ReturnType<typeof world>>;
async function consent(x: World, project: "on" | "memory-off" | "revoked" | "broken") {
  const f = path.join(x.dir, "consent.json");
  if (project === "broken") return fs.writeFile(f, "{ not json");
  await writeJsonAtomic(f, {
    [x.proj]: { granted: project !== "revoked", at: "x", label: "quiet-heron", path: x.proj.slice(5) },
    ...(project === "memory-off" ? { [`memory:${x.proj}`]: { granted: false, at: "x", label: "quiet-heron", path: x.proj.slice(5) } } : {}),
  });
}
const chatId = (conv: string, day: string) => `chat:${conv}:${day}T10:00:00.000Z`;
const said = (conv: string, day: string, text: string): Trace => ({ id: chatId(conv, day), source: "assistant", at: `${day}T10:00:00.000Z`, text: `author said: ${text}`, untrusted: false, meta: { session: conv } });
const cc = (x: World, id: string, day: string): Trace => ({ id, source: "claude-code", projectId: x.proj, at: `${day}T11:00:00.000Z`, text: "改了登录页", untrusted: true });
const page = (date: string, items: DayReview["items"]): DayReview => ({ date, summary: "", summarySources: [], items, observed: [], questions: [], answers: [], status: "done", created_at: `${date}T23:05:00` } as DayReview);
const pattern = (id: string, text: string, evidence: [string, string][], counter: [string, string][] = []): Pattern =>
  ({ id, kind: "other", text, evidence: evidence.map(([date, itemId]) => ({ date, itemId })), ...(counter.length ? { counter: counter.map(([date, itemId]) => ({ date, itemId })) } : {}), provenance: "inferred", status: "open", origin: `weekly:${W}` });

const TEXT_A = "你两次在面试后说「好累」。";
const TEXT_P = "你在登录页上来回改了两次。";
const TEXT_C = "你提到临时需求两次，但有一次你说“还好”。";
const MODEL_A = "你两次在面试后说好累。", MODEL_C = "你提到临时需求两次，但有一次你说还好。";
/** Wednesday: i_c (her words) and i_p (project P's record) on ONE page; Friday: i_d, i_e (her words).
 *  A rests on i_c + i_d; P on i_p + i_e; C on i_c + i_d with i_p as its counter-example. */
async function fixture(o: { project?: "on" | "memory-off" | "revoked" | "broken"; config?: unknown } = {}) {
  const x = await world();
  await consent(x, o.project ?? "on");
  if (o.config !== undefined) await writeJsonAtomic(x.p.config(), o.config);
  await writeJsonAtomic(x.p.traces(WED), { date: WED, collectedAt: "", sources: [], traces: [said("c1", WED, "面试完好累"), cc(x, "cc:s1", WED)] } satisfies DayTraces);
  await writeJsonAtomic(x.p.traces(FRI), { date: FRI, collectedAt: "", sources: [], traces: [said("c2", FRI, "又是临时需求，好累")] } satisfies DayTraces);
  await x.wiki.saveDay(page(WED, [{ id: "i_c", kind: "felt", text: "作者说「面试完好累」", sources: [chatId("c1", WED)], verbatim: true }, { id: "i_p", kind: "did", text: "改了登录页", sources: ["cc:s1"] }]));
  await x.wiki.saveDay(page(FRI, [{ id: "i_d", kind: "did", text: "又来了临时需求", sources: [chatId("c2", FRI)] }, { id: "i_e", kind: "did", text: "又改了登录页", sources: [chatId("c2", FRI)] }]));
  await writeJsonAtomic(weekFile(x.p, W), { week: W, status: "done", attempts: 1, runId: "wk_x_abc", model: "m", created_at: "", patterns: [
    pattern("pt_A", TEXT_A, [[WED, "i_c"], [FRI, "i_d"]]),
    pattern("pt_P", TEXT_P, [[WED, "i_p"], [FRI, "i_e"]]),
    pattern("pt_C", TEXT_C, [[WED, "i_c"], [FRI, "i_d"]], [[WED, "i_p"]]),
  ] } satisfies WeekPatterns);
  return x;
}

// ---- fake models ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as any as Anthropic.Message);
const callWeek = () => msg([{ type: "tool_use", id: "t" + Math.random(), name: WEEK_TOOL, input: {} }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");

type Reader = (today: string, now: Date) => Promise<WeekSummary>;
function assistant(x: World, script: Anthropic.Message[], reader: Reader | null = (today, now) => weekSummary(x.p, today, { now })) {
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(x.dir, "actions")), new AlwaysAllow(path.join(x.dir, "actions", "always.json")));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return structuredClone(script.shift()!); };
  const a = new Assistant(x.wiki, create, { model: "m", logDir: path.join(x.dir, "assistant"), actions, now: () => NOW, ...(reader ? { weekSummary: reader } : {}) });
  return { a, calls, session: sessions.get(undefined) as SessionState };
}
/** the tool_result the fake model got in call n (the next model input after the tool) */
function toolResults(calls: Anthropic.MessageCreateParamsNonStreaming[], n = 1): string[] {
  return (calls[n]!.messages.at(-1)!.content as any[]).filter((c) => c.type === "tool_result").map((c) => (typeof c.content === "string" ? c.content : JSON.stringify(c.content)));
}
const logLines = async (x: World) => (await fs.readFile(path.join(x.dir, "assistant", `${NOW.toISOString().slice(0, 10)}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
async function ask(x: World, reply = "好。", reader?: Reader | null) {
  const s = reader === undefined ? assistant(x, [callWeek(), text(reply)]) : assistant(x, [callWeek(), text(reply)], reader);
  const res = await s.a.turn(s.session.id, "这周怎么样？", s.session);
  return { ...s, res, raw: toolResults(s.calls)[0]! };
}
function noIds(x: World, raw: string) {
  for (const bad of ["pt_", "i_c", "i_d", "i_p", "i_e", "chat:", "cc:", "c1", "c2", x.dir, "proj:", "wk_", ".json", "W50", "quiet-heron"]) assert.ok(!raw.includes(bad), `${bad} in ${raw}`);
}
const noQuoteIn = (r: { lines: { text: string }[]; say?: string }) => { for (const t of [...r.lines.map((l) => l.text), r.say ?? ""]) assert.ok(!QUOTE_CHARS.test(t), `a quote mark in ${t}`); };

test("all granted: the next model input holds the three lines (no quote mark, no id, no path); readPrivate + taint; the project in `read`; the 上周 card; nothing of it logged as shown", async () => {
  const x = await fixture();
  const { raw, session, res } = await ask(x);
  const r = JSON.parse(raw);
  assert.deepEqual(r, { state: "ready", from: "2026-12-07", to: "2026-12-13", lines: [{ text: MODEL_A, days: [WED, FRI] }, { text: TEXT_P, days: [WED, FRI] }, { text: MODEL_C, days: [WED, FRI] }] });
  assert.deepEqual(Object.keys(r).sort(), ["from", "lines", "state", "to"]);
  for (const l of r.lines) assert.deepEqual(Object.keys(l).sort(), ["days", "text"]);
  noQuoteIn(r);
  noIds(x, raw);
  assert.equal(session.readPrivate, true);
  assert.equal(session.tainted, true);
  assert.ok(session.taintReasons.some((t) => /weekly patterns/.test(t)), session.taintReasons.join());
  assert.deepEqual(res.show, { kind: "week", from: "2026-12-07", to: "2026-12-13", lines: r.lines });
  const reply = (await logLines(x)).find((l) => l.role === "assistant")!;
  assert.deepEqual(reply.read, [x.proj], "P (evidence) and C (counter) rest on the project: read by this turn");
  assert.equal(reply.tainted, true);
  assert.ok(!("shown" in reply) && !("note" in reply), "the card is never logged (shownLog)");
  assert.ok(!JSON.stringify(reply).includes("登录页"), "the lines are not in the log line");
});

for (const how of ["memory-off", "revoked"] as const) {
  test(`撤授权保留记录 (${how}) and 同一日页一项来源失效: the next model input holds only A (its day page also holds the project's item); the project is not in read`, async () => {
    const x = await fixture({ project: how });
    const { raw, session } = await ask(x);
    const r = JSON.parse(raw);
    assert.deepEqual(r.lines, [{ text: MODEL_A, days: [WED, FRI] }]);
    assert.ok(!raw.includes("登录页") && !raw.includes("临时需求"), raw);
    assert.equal((await x.wiki.getDay(WED))!.items.length, 2, "the record is kept: the page still holds both items");
    assert.deepEqual((await logLines(x)).find((l) => l.role === "assistant")!.read, []);
    assert.equal(session.tainted, true);
  });
}

test("「不对」 then 撤销, in ONE conversation: the rejected line is not in the next model input, and is back after undo", async () => {
  const x = await fixture();
  const s = assistant(x, [callWeek(), text("好。"), callWeek(), text("好。"), callWeek(), text("好。")]);
  await s.a.turn(s.session.id, "这周怎么样？", s.session);
  assert.equal(JSON.parse(toolResults(s.calls, 1)[0]!).lines.length, 3);
  await answerPattern(x.p, W, "pt_A", "reject");
  await s.a.turn(s.session.id, "再说一遍这周", s.session);
  const second = toolResults(s.calls, 3)[0]!;
  assert.deepEqual(JSON.parse(second).lines.map((l: { text: string }) => l.text), [TEXT_P, MODEL_C]);
  assert.ok(!second.includes("面试"), second);
  await unrejectPattern(x.p, W, "pt_A");
  await s.a.turn(s.session.id, "这周到底怎么样？", s.session);
  assert.deepEqual(JSON.parse(toolResults(s.calls, 5)[0]!).lines.map((l: { text: string }) => l.text), [MODEL_A, TEXT_P, MODEL_C]);
});

test("the weekly patterns (or the nightly) switched off → {state: off, say, lines: []}; no card, nothing in read; still marked", async () => {
  for (const config of [{ enabled: true, weeklyPatterns: false }, { enabled: false }]) {
    const x = await fixture({ config });
    const { raw, res, session } = await ask(x);
    // B3 §6.3: the weekly switch and the whole nightly each say which is off
    const say = (config as { enabled?: boolean }).enabled === false ? "每晚整理关着，所以也没有每周小结。" : "每周找规律关着（设置 · 记忆）。";
    assert.deepEqual(JSON.parse(raw), { state: "off", from: "2026-12-07", to: "2026-12-13", say, lines: [] }, JSON.stringify(config));
    assert.ok(!raw.includes("面试") && !raw.includes("登录页"));
    assert.notEqual(res.show?.kind, "week");
    assert.deepEqual((await logLines(x)).find((l) => l.role === "assistant")!.read, []);
    assert.equal(session.readPrivate, true);
    assert.equal(session.tainted, true);
  }
});

test("a broken consent file → unreadable (its fixed sentence), no line, no path or error text", async () => {
  const x = await fixture({ project: "broken" });
  const { raw, res } = await ask(x);
  const r = JSON.parse(raw);
  assert.deepEqual(r, { state: "unreadable", from: "2026-12-07", to: "2026-12-13", say: weekStateLine("unreadable"), lines: [] });
  noQuoteIn(r);
  assert.ok(!raw.includes(x.dir) && !/corrupt|consent|\.json|\//i.test(raw.replace(/"(from|to)":"[^"]*"/g, "")), raw);
  assert.notEqual(res.show?.kind, "week");
});

test("errors: a reader that throws (a path in its message), no reader, a third call in one turn → the one fixed sentence; the marks are set before the read", async () => {
  const x = await fixture();
  const boom: Reader = async () => { throw new Error(`corrupt JSON: ${path.join(x.dir, "wiki", "patterns", "2026-W50.json")}`); };
  const t = await ask(x, "好。", boom);
  assert.equal(t.raw, WEEK_NONE);
  assert.ok(!t.raw.includes("/") && !/corrupt|\.json/.test(t.raw));
  assert.equal(t.session.readPrivate, true, "marked although nothing was read");
  assert.equal(t.session.tainted, true);
  assert.equal((await ask(x, "好。", null)).raw, WEEK_NONE, "nothing injected");
  const s = assistant(x, [msg([1, 2, 3].map((i) => ({ type: "tool_use", id: `t${i}`, name: WEEK_TOOL, input: {} })), "tool_use"), text("好。")]);
  await s.a.turn(s.session.id, "这周怎么样？", s.session);
  const three = toolResults(s.calls);
  assert.equal(three.length, 3);
  assert.equal(JSON.parse(three[0]!).state, "ready");
  assert.equal(JSON.parse(three[1]!).state, "ready");
  assert.equal(three[2], WEEK_NONE, "at most 2 calls a turn");
});

test("1a: a fake model retelling the line (你上周两次在面试后都觉得很累。) keeps its reply, quotes empty; the pattern's words in 「」 as hers are still replaced", async () => {
  const x = await fixture();
  const RETOLD = "你上周两次在面试后都觉得很累。还有两条，要听吗？";
  const { res, raw } = await ask(x, RETOLD);
  noQuoteIn(JSON.parse(raw));
  assert.equal(res.reply, RETOLD);
  assert.ok(!res.reply.includes(UNVERIFIED_LINE));
  assert.ok(!res.quotes?.length, "no approved quote");
  assert.notEqual(res.show?.kind, "quote");
  assert.equal((await logLines(x)).find((l) => l.role === "assistant")!.text, RETOLD);
  // the words D wrote, put in quotes as hers: not an approved quote, not her own words of this conversation → replaced
  const y = await fixture();
  const bad = await ask(y, TEXT_A);
  assert.equal(bad.res.reply, UNVERIFIED_LINE);
  assert.ok(!bad.res.quotes?.length);
});

test("B3 §6.7: the tool's say is weekSummary's say (one copy) — not-yet on Monday promises tonight, on Wednesday it does not", async () => {
  for (const [today, want] of [["2026-12-14", "上周还没整理到，今晚整理时会补上。"], ["2026-12-16", "上周的小结还没整理出来。"]] as const) {
    const x = await fixture();
    await fs.rm(weekFile(x.p, W)); // the week's run never happened
    const now = new Date(`${today}T09:00:00`);
    const home = await weekSummary(x.p, today, { now });
    const { raw } = await ask(x, "好。", () => weekSummary(x.p, today, { now }));
    const r = JSON.parse(raw);
    assert.deepEqual([r.state, r.say], ["not-yet", want], today);
    assert.equal(r.say, home.say, `${today}: the tool and the home say the same sentence`);
  }
});
