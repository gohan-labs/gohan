import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { CalendarRecords, GCalApi, calendarConnector } from "../src/core/gcalActions";
import { NightlyPaths, answerGuard, memoryOnly, sendScope, writeJsonAtomic } from "../src/core/nightly";
import { addDays, type DayTraces, type Trace } from "../src/core/traces";
import { purgeProject } from "../src/core/purge";
import { onceHidden, type LogLine, type ReadLogDay } from "../src/core/onceReplies";
import { createDaySendable } from "../src/core/daySendable";
import { ANSWER_ALONE, DAY_ITEM_MAX_CHARS, DAY_MAX_ITEMS, DAY_TEXT_MAX_CHARS, JsonWikiStore, NOT_VERBATIM, SEARCH_MAX_HITS, WORDED_DAYS_CHECKED_MAX, WORDED_DAYS_MAX, type DayReview, type SearchHit } from "../src/core/wikiStore";

// docs/gohan/61 §3 step 1 「验收」 + 61-ink-step1-brief §3 #4 #5 #6 #8 #10 #11 (B2): daily pages in the ordinary search, only
// what can be traced to records that may be sent now. Fictional data in temp folders; the model is a fake `create`, and
// every 「搜不到」 is asserted on the WHOLE tool_result the fake model received (calls[n].messages, the tool_result block).
// PROVES: search_wiki("加需求") finds yesterday's item by words, with a reference and no conversation id or summary; items
// held by daySendable (a follow-up after a 「只这一次」 read, mixed sources with a revoked project — kept or purged —, a
// revoked project's kept record) are nowhere in the tool result, nor through a topic entry pointing at them (itemRef), by
// words or by date; an answers-only day sends the answer alone; a word after the 600th character is found; a day once;
// the caps; 做法 A taint (only when daily words are sent) and the session's later always-allowed calendar action needs a
// click; a worded hit on a transcript-derived topic entry taints; the turn's `read` gets the projects behind sent items;
// excludeDays; draft pages; answerGuard's fallback shape (the daySendable dependency); performance counts on 90 days.
// DOES NOT PROVE: what a real model does with the results (61 step 2), the browser (tests/e2e/ink1_search_ui.py), or how
// many of the author's real items pass (no real data was looked at).

const TODAY = "2026-12-08";
const Y = "2026-12-07"; // 昨天
const D2 = "2026-12-06"; // 前天
const at = (day: string, hh: number, mm = 0, ss = 0, ms = 0) =>
  new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(ms).padStart(3, "0")}`).toISOString();

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink1-search-"));
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const p = new NightlyPaths(dir);
  const secret = `proj:${path.join(dir, "code", "quiet-heron")}`;
  const open = `proj:${path.join(dir, "code", "open-kite")}`;
  return { dir, w, p, secret, open };
}
type W = Awaited<ReturnType<typeof world>>;
async function consent(x: W, secret: "granted" | "revoked" | "memory-off", openMemory = true) {
  await writeJsonAtomic(path.join(x.dir, "consent.json"), {
    [x.open]: { granted: true, at: "x", label: "open-kite", path: x.open.slice(5) },
    [x.secret]: { granted: secret !== "revoked", at: "x", label: "quiet-heron", path: x.secret.slice(5) },
    ...(secret === "memory-off" ? { [`memory:${x.secret}`]: { granted: false, at: "x", label: "quiet-heron", path: x.secret.slice(5) } } : {}),
    ...(!openMemory ? { [`memory:${x.open}`]: { granted: false, at: "x", label: "open-kite", path: x.open.slice(5) } } : {}),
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
const cc = (project: string, id: string, when: string): Trace => ({ id, source: "claude-code", projectId: project, at: when, text: "改了登录", untrusted: true });
const page = (date: string, items: DayReview["items"], over: Partial<DayReview> = {}): DayReview =>
  ({ date, summary: `SUMMARY-SECRET-${date} 模型写的一段话`, summarySources: [], items, observed: [], questions: [], answers: [], status: "done", created_at: `${date}T22:00:00Z`, ...over });

// ---- the assistant with a fake model ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const tool = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random(), name, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");

function fakeCalendar() {
  const posts: any[] = [];
  const f = (async (url: string, init: any) => {
    if (init.method === "POST") { const b = JSON.parse(init.body); posts.push(b); return new Response(JSON.stringify({ ...b, etag: '"e1"', htmlLink: "https://calendar.google.com/x", status: "confirmed" })); }
    return new Response(JSON.stringify({ items: [] }));
  }) as unknown as typeof fetch;
  return { api: new GCalApi({ accessToken: async () => "ya29.fake", forget: () => {} } as any, f), posts };
}

async function assistant(x: W, script: Anthropic.Message[], o: { calendar?: boolean } = {}) {
  const reg = new Registry();
  const cal = fakeCalendar();
  if (o.calendar) reg.register(calendarConnector({ api: () => cal.api, records: new CalendarRecords(path.join(x.dir, "google")), zone: () => "Europe/London", now: () => new Date(`${TODAY}T12:00:00Z`), pollMs: 1 }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(x.dir, "actions")), new AlwaysAllow(path.join(x.dir, "actions", "always.json")));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift()!; };
  const a = new Assistant(x.w, create, { model: "m", logDir: path.join(x.dir, "assistant"), actions, now: () => new Date(`${TODAY}T23:30:00`), daySendable: () => createDaySendable({ dataDir: x.dir }) });
  return { a, calls, session: sessions.get(undefined) as SessionState, actions, cal };
}
/** the whole tool_result the fake model got in call n (as a string), and its hits when it is JSON */
function toolResult(calls: Anthropic.MessageCreateParamsNonStreaming[], n = 1): { raw: string; hits: (SearchHit & Record<string, unknown>)[] } {
  const res = (calls[n]!.messages.at(-1)!.content as any[]).find((c) => c.type === "tool_result");
  const raw = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
  let hits: any[] = [];
  try { hits = JSON.parse(raw); } catch { /* "No matching pages." */ }
  return { raw, hits };
}
async function searchWiki(x: W, q: string) {
  const r = await assistant(x, [tool("search_wiki", { query: q }), text("好。")]);
  await r.a.turn(r.session.id, q, r.session);
  return { ...r, ...toolResult(r.calls) };
}

// the 61 user story: 周二 「今天又被临时加需求，有点烦」; 周三 the author only says 「今天还好，没再加需求」
async function story(x: W) {
  await consent(x, "granted");
  const s1 = at(Y, 18);
  await traces(x, Y, [said("s_tue", s1, "今天又被临时加需求，有点烦")]);
  await x.w.saveDay(page(Y, [{ id: "i_felt1", kind: "felt", text: "今天又被临时加需求，有点烦", sources: [`chat:s_tue:${s1}`], verbatim: true }]));
  return { s1 };
}

test("61 story: search_wiki(「加需求」) finds yesterday's item by words — with a reference, no conversation id, no summary", async () => {
  const x = await world();
  await story(x);
  const { raw, hits, session } = await searchWiki(x, "加需求");
  assert.equal(hits[0]?.slug, `day:${Y}`);
  assert.deepEqual(hits[0]!.items, [{ ref: `${Y}#i_felt1`, kind: "felt", text: "今天又被临时加需求，有点烦" }]);
  assert.equal(hits[0]!.snippet, undefined, "a day goes to the model as its items");
  for (const no of [/s_tue/, /chat:/, /SUMMARY-SECRET/, /"untrusted"/, /"projects"/]) assert.doesNotMatch(raw, no);
  assert.equal(session.tainted, true, "a day's words were sent: the session is marked");
  assert.equal(session.readPrivate, true);
});

test("61: after a worded day hit, an always-allowed calendar action still needs a click (control: the same without the search runs)", async () => {
  const x = await world();
  await story(x);
  const solo = { title: "给房东打电话", date: "2026-12-09", start: "14:00", end: "", minutes: 0, all_day: false, attendees: [], meet: false, description: "" };
  const r = await assistant(x, [tool("search_wiki", { query: "加需求" }), tool("calendar_create", solo), text("好。")], { calendar: true });
  await r.actions.always.set("calendar_create", true);
  const out = await r.a.turn(r.session.id, "查一下加需求，再提醒我明天下午两点给房东打电话", r.session);
  assert.equal(out.pending?.[0]?.action, "calendar_create", "a card");
  assert.equal(out.executed, undefined);
  assert.equal(r.cal.posts.length, 0, "nothing created");
  const c = await assistant(x, [tool("calendar_create", solo), text("好。")], { calendar: true });
  await c.actions.always.set("calendar_create", true);
  const ok = await c.a.turn(c.session.id, "提醒我明天下午两点给房东打电话", c.session);
  assert.equal(ok.pending, undefined, "control: an untouched session runs the always-allowed action");
  assert.equal(c.cal.posts.length, 1);
});

test("61 / 50: an item backed by a follow-up after a 「只这一次」 read is nowhere in the tool result (stored before 50; and after 50: not stored)", async () => {
  const x = await world();
  await consent(x, "revoked"); // quiet-heron was read 「只这一次」: no memory
  const [u1, r1, u2, r2] = [at(Y, 15), at(Y, 15, 1), at(Y, 15, 2), at(Y, 15, 3)];
  const [v1, v2] = [at(Y, 16), at(Y, 16, 1)];
  await log(x, [
    { at: u1, conversationId: "s_once", role: "user", text: "读一下 heron" },
    { at: r1, conversationId: "s_once", role: "assistant", text: "heron 里写着 SECRET-ONE", read: [x.secret] },
    { at: u2, conversationId: "s_once", role: "user", text: "第二点详细说说" },
    { at: r2, conversationId: "s_once", role: "assistant", text: "第二点是 SECRET-TWO", read: [] },
    { at: v1, conversationId: "s_ok", role: "user", text: "又加需求了" },
    { at: v2, conversationId: "s_ok", role: "assistant", text: "听起来挺累", read: [] },
  ]);
  // before 50: the follow-up stored with read: [] (memoryOnly lets it through) — the same record format as after 50
  await traces(x, Y, [said("s_once", u2, "第二点详细说说"), replied("s_once", r2, "第二点是 SECRET-TWO"), said("s_ok", v1, "又加需求了"), replied("s_ok", v2, "听起来挺累")]);
  await x.w.saveDay(page(Y, [
    { id: "i_follow", kind: "learned", text: "FOLLOWUP-ITEM 第二点和加需求有关", sources: [`chat:s_once:${r2}`] },
    { id: "i_ctrl", kind: "felt", text: "CONTROL-ITEM 又加需求了", sources: [`chat:s_ok:${v1}`, `chat:s_ok:${v2}`], verbatim: true },
  ]));
  // after 50: the nightly drops the hidden reply — the item can only cite an id that isn't stored that day
  await traces(x, D2, [said("s_ok2", at(D2, 9), "加需求")]);
  await x.w.saveDay(page(D2, [{ id: "i_after", kind: "learned", text: "AFTER50-ITEM 加需求的细节", sources: [`chat:s_once2:${at(D2, 9, 5)}`] }]));
  for (const q of ["加需求", "昨天", "前天 加需求"]) {
    const { raw } = await searchWiki(x, q);
    assert.doesNotMatch(raw, /FOLLOWUP-ITEM|SECRET-TWO|AFTER50-ITEM/, q);
    if (q !== "前天 加需求") assert.match(raw, /CONTROL-ITEM/, `${q}: control`);
  }
});

test("61: mixed sources (the author + a revoked project) and a revoked project's kept record are nowhere — kept, after purge, memory switched off", async () => {
  const x = await world();
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "heron 那边弄完了，又加需求"), cc(x.secret, "cc:heron-1", at(Y, 10))]);
  await x.w.saveDay(page(Y, [
    { id: "i_mixed", kind: "did", text: "MIXED-ITEM 把 quiet-heron 的登录改完了，又加需求", sources: [`chat:s_a:${a1}`, "cc:heron-1"] },
    { id: "i_heron", kind: "did", text: "HERON-ONLY quiet-heron 加需求", sources: ["cc:heron-1"] },
    { id: "i_own", kind: "felt", text: "OWN-ITEM 又加需求", sources: [`chat:s_a:${a1}`], verbatim: true },
  ]));
  await consent(x, "granted");
  assert.match((await searchWiki(x, "加需求")).raw, /MIXED-ITEM[\s\S]*HERON-ONLY|HERON-ONLY[\s\S]*MIXED-ITEM/, "control: memory on → sent");
  for (const state of ["memory-off", "revoked"] as const) {
    await consent(x, state);
    for (const q of ["加需求", "昨天"]) {
      const { raw } = await searchWiki(x, q);
      assert.doesNotMatch(raw, /MIXED-ITEM|HERON-ONLY|quiet-heron/, `${state} ${q}`);
      assert.match(raw, /OWN-ITEM/, `${state} ${q}: the author's own item still goes`);
    }
  }
  await purgeProject(x.dir, { id: x.secret, label: "quiet-heron" });
  const kept = (await x.w.getDay(Y))!.items.map((i) => i.id);
  assert.ok(kept.includes("i_mixed"), "purge keeps the mixed item (the case this guards)");
  for (const q of ["加需求", "昨天"]) assert.doesNotMatch((await searchWiki(x, q)).raw, /MIXED-ITEM|HERON-ONLY|quiet-heron/, `purged ${q}`);
});

test("61: an answers-only day (undone night) sends only the answer, behind 「（你回答过一个问题）」", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(D2, 9);
  await traces(x, D2, [said("s_a", a1, "x")]);
  await x.w.saveDay(page(D2, [{ id: "i_gone", kind: "did", text: "UNDONE-ITEM 加需求", sources: [`chat:s_a:${a1}`] }], {
    questions: [{ id: "q_a", date: D2, text: "KEPT-QUESTION 面试怎么样", kind: "open" }],
    answers: [{ questionId: "q_a", question: "KEPT-QUESTION 面试怎么样", answer: "KEPT-ANSWER 还行，又加需求了", at: "t" }] }));
  assert.equal((await x.w.removeDay(D2)).action, "kept-answers");
  for (const q of ["前天", "加需求"]) {
    const { raw, hits } = await searchWiki(x, q);
    assert.deepEqual(hits.map((h) => h.slug), [`day:${D2}`], q);
    assert.deepEqual(hits[0]!.items!.map((i) => i.text), [`${ANSWER_ALONE}KEPT-ANSWER 还行，又加需求了`], q);
    assert.equal(hits[0]!.items![0]!.ref, `${D2}#q_a`);
    assert.doesNotMatch(raw, /KEPT-QUESTION|UNDONE-ITEM|SUMMARY-SECRET/, q);
  }
});

test("61: a word after the 600th character is found — the window around it, ≤140 chars", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  const long = "开头" + "很长的一段话".repeat(110) + "临时加需求" + "然后结尾" + "尾巴".repeat(60);
  assert.ok(long.indexOf("加需求") > 600);
  await x.w.saveDay(page(Y, [{ id: "i_long", kind: "felt", text: long, sources: [`chat:s_a:${a1}`], verbatim: true }]));
  const { hits } = await searchWiki(x, "加需求");
  const t = hits[0]!.items![0]!.text;
  assert.match(t, /临时加需求然后结尾/);
  assert.ok(t.startsWith("…") && t.endsWith("…"), t);
  assert.ok(t.length <= DAY_ITEM_MAX_CHARS, `${t.length}`);
  assert.doesNotMatch(t, /开头/);
});

test("61: the same day is never returned twice (「昨天 加需求」: by date and by words)", async () => {
  const x = await world();
  await story(x);
  const { hits } = await searchWiki(x, "昨天 加需求");
  assert.deepEqual(hits.map((h) => h.slug), [`day:${Y}`]);
  assert.equal(hits[0]!.items!.length, 1, "and each item once");
});

test("61 caps: ≤3 days by words (most words, then newest), ≤5 items a day, ≤1200 chars of daily text, ≤6 results", async () => {
  const x = await world();
  await consent(x, "granted");
  const days = ["2026-12-07", "2026-12-06", "2026-12-05", "2026-12-04", "2026-12-03"];
  for (const d of days) {
    const ts = Array.from({ length: 8 }, (_, i) => said("s_" + d.replace(/-/g, ""), at(d, 9, i), `加需求 ${i}`));
    await traces(x, d, ts);
    await x.w.saveDay(page(d, ts.map((t, i) => ({ id: `i_${i}`, kind: "felt" as const, text: `${d} 第${i}次 ` + "前情".repeat(20) + "加需求 " + "很烦".repeat(80), sources: [t.id], verbatim: true }))));
  }
  // one older day matching TWO words ranks first among the worded days
  const o1 = at("2026-11-20", 9);
  await traces(x, "2026-11-20", [said("s_old", o1, "加需求 加班")]);
  await x.w.saveDay(page("2026-11-20", [{ id: "i_two", kind: "felt", text: "OLD-TWO-WORDS 加需求又加班", sources: [`chat:s_old:${o1}`], verbatim: true }]));
  for (let i = 0; i < 8; i++) await x.w.upsertPage({ title: `加需求页${i}`, slug: `p${i}`, type: "topic", summary: "加需求", timeline: [] }, "test");
  const { hits } = await searchWiki(x, "加需求 加班");
  const dayHits = hits.filter((h) => h.slug.startsWith("day:"));
  assert.ok(hits.length <= SEARCH_MAX_HITS);
  assert.equal(dayHits.length, WORDED_DAYS_MAX);
  assert.deepEqual(dayHits.map((h) => h.slug), ["day:2026-11-20", "day:2026-12-07", "day:2026-12-06"]);
  for (const h of dayHits) assert.ok(h.items!.length <= DAY_MAX_ITEMS);
  const chars = dayHits.flatMap((h) => h.items!).reduce((a, i) => a + i.text.length, 0);
  assert.ok(chars <= DAY_TEXT_MAX_CHARS, `${chars}`);
  assert.ok(chars > DAY_TEXT_MAX_CHARS - DAY_ITEM_MAX_CHARS, `the budget is used, not skipped (${chars})`);
});

test("61: a felt item written as a summary (verbatim: false) is marked 「概括，不是原话」", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  await x.w.saveDay(page(Y, [{ id: "i_sum", kind: "felt", text: "作者对加需求感到烦躁", sources: [`chat:s_a:${a1}`], verbatim: false }]));
  assert.deepEqual((await searchWiki(x, "加需求")).hits[0]!.items, [{ ref: `${Y}#i_sum`, kind: "felt", text: "作者对加需求感到烦躁", note: NOT_VERBATIM }]);
});

test("61 §3 #5 做法 A: every candidate fails → no day in the result and no taint (readPrivate as always)", async () => {
  const x = await world();
  await consent(x, "revoked");
  await traces(x, Y, [cc(x.secret, "cc:heron-1", at(Y, 10))]);
  await x.w.saveDay(page(Y, [{ id: "i_h", kind: "did", text: "HERON 加需求", sources: ["cc:heron-1"] }, { id: "i_none", kind: "did", text: "NOSRC 加需求", sources: [] }]));
  for (const q of ["昨天", "加需求"]) {
    const { raw, session } = await searchWiki(x, q);
    assert.equal(raw, "No matching pages.", q);
    assert.equal(session.tainted, false, `${q}: nothing of a day was sent`);
    assert.equal(session.readPrivate, true);
  }
});

test("61 §3 #4: a topic entry pointing at a held day item (itemRef) is nowhere — by words and by date; one pointing at a passing item goes", async () => {
  const x = await world();
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x"), cc(x.secret, "cc:heron-1", at(Y, 10))]);
  await x.w.saveDay(page(Y, [
    { id: "i_mixed", kind: "did", text: "POINTED-MIXED quiet-heron 登录改完，又加需求", sources: [`chat:s_a:${a1}`, "cc:heron-1"] },
    { id: "i_own", kind: "felt", text: "POINTED-OWN 又加需求", sources: [`chat:s_a:${a1}`], verbatim: true },
  ]));
  await x.w.upsertPage({ title: "工作", slug: "work", type: "topic", summary: "", timeline: [
    { date: Y, text: "旧快照", provenance: "inferred", sources: ["cc:heron-1"], itemRef: { date: Y, itemId: "i_mixed" } },
  ] }, "test");
  await x.w.upsertPage({ title: "心情", slug: "mood", type: "topic", summary: "", timeline: [
    { date: Y, text: "旧快照二", provenance: "inferred", sources: [], itemRef: { date: Y, itemId: "i_own" } },
  ] }, "test");
  await consent(x, "granted");
  assert.match((await searchWiki(x, "登录改完")).raw, /POINTED-MIXED/, "control: memory on → the entry shows the item's words");
  await consent(x, "revoked");
  for (const q of ["登录改完", "加需求", "昨天"]) {
    const { raw, hits } = await searchWiki(x, q);
    assert.doesNotMatch(raw, /POINTED-MIXED|quiet-heron|旧快照/, q);
    assert.ok(!hits.some((h) => h.slug === "work"), q);
  }
  const { hits } = await searchWiki(x, "加需求");
  assert.ok(hits.some((h) => h.slug === "mood" && /POINTED-OWN/.test(h.snippet ?? "")), "control: the passing item's entry goes");
});

test("61 §3 #5 (Q5.4): a worded hit on a transcript-derived topic entry taints; a trusted one does not", async () => {
  const x = await world();
  await x.w.upsertPage({ title: "会话摘记", slug: "notes", type: "topic", summary: "", timeline: [{ date: "2026-11-01", text: "UNTRUSTED-ENTRY 加需求", provenance: "inferred", sources: ["session:s"], derivedFrom: "untrusted" }] }, "test");
  await x.w.upsertPage({ title: "花园", slug: "garden", type: "topic", summary: "", timeline: [{ date: "2026-11-01", text: "TRUSTED-ENTRY 浇水", provenance: "observed", sources: ["git:x"] }] }, "test");
  const u = await searchWiki(x, "加需求");
  assert.match(u.raw, /UNTRUSTED-ENTRY/);
  assert.doesNotMatch(u.raw, /"untrusted"/);
  assert.equal(u.session.tainted, true);
  const t = await searchWiki(x, "浇水");
  assert.match(t.raw, /TRUSTED-ENTRY/);
  assert.equal(t.session.tainted, false);
});

test("61 §3 #6 转述洗白: the projects behind sent items join the turn's `read` — the reply is then held once that memory is off", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x"), cc(x.open, "cc:kite-1", at(Y, 10))]);
  await x.w.saveDay(page(Y, [{ id: "i_kite", kind: "did", text: "KITE-ITEM open-kite 加需求", sources: [`chat:s_a:${a1}`, "cc:kite-1"] }]));
  const r = await searchWiki(x, "加需求");
  assert.match(r.raw, /KITE-ITEM/);
  const files = await fs.readdir(path.join(x.dir, "assistant"));
  const lines: LogLine[] = [];
  for (const f of files) for (const l of (await fs.readFile(path.join(x.dir, "assistant", f), "utf8")).split("\n")) if (l.trim()) lines.push(JSON.parse(l));
  const reply = lines.find((l: any) => l.role === "assistant" && l.conversationId === r.session.id) as any;
  assert.deepEqual(reply.read, [x.open], "the reply that retold it is logged as having read open-kite");
  assert.deepEqual(onceHidden([reply], new Set([x.open])), [false], "memory on: kept");
  assert.deepEqual(onceHidden([reply], new Set()), [true], "memory off: held by the nightly's rule (judgeLog)");
  const stored: Trace = replied(r.session.id, reply.at, reply.text, reply.read);
  assert.equal(memoryOnly({ date: TODAY, collectedAt: "", sources: [], traces: [stored] }, { memory: new Set(), readOnly: true }).traces.length, 0, "memoryOnly drops it too");
  // control: a search whose items cite only the author's words reads no project
  await consent(x, "granted");
  const x2 = await world();
  await story(x2);
  const r2 = await searchWiki(x2, "加需求");
  const l2 = (await fs.readFile(path.join(x2.dir, "assistant", (await fs.readdir(path.join(x2.dir, "assistant")))[0]!), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l: any) => l.role === "assistant" && l.conversationId === r2.session.id);
  assert.deepEqual(l2.read, []);
});

test("61 §3 #7 excludeDays: an excluded day gives nothing — its items, entries dated that day, entries pointing at it", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  await x.w.saveDay(page(Y, [{ id: "i_y", kind: "felt", text: "EXCL-ITEM 加需求", sources: [`chat:s_a:${a1}`], verbatim: true }]));
  await x.w.upsertPage({ title: "工作", slug: "work", type: "topic", summary: "", timeline: [
    { date: Y, text: "EXCL-DATED 加需求那天", provenance: "observed", sources: ["git:x"] },
    { date: D2, text: "快照", provenance: "inferred", sources: [], itemRef: { date: Y, itemId: "i_y" } },
  ] }, "test");
  const s = () => createDaySendable({ dataDir: x.dir });
  assert.match(JSON.stringify(await x.w.search("加需求", { today: TODAY, sendable: s() })), /EXCL-ITEM[\s\S]*EXCL-DATED|EXCL-DATED[\s\S]*EXCL-ITEM/, "control");
  for (const q of ["加需求", "昨天", "前天"]) {
    assert.doesNotMatch(JSON.stringify(await x.w.search(q, { today: TODAY, sendable: s(), excludeDays: new Set([Y]) })), /EXCL-/, `opts.excludeDays ${q}`);
    assert.doesNotMatch(JSON.stringify(await x.w.search(q, { today: TODAY, sendable: createDaySendable({ dataDir: x.dir, excludeDays: new Set([Y]) }) })), /EXCL-/, `sendable.excludeDays ${q}`);
  }
});

test("61 §3 #11: a draft day page is not searched (by words or date); a done page and an undone (no status) page are", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9), b1 = at(D2, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  await traces(x, D2, [said("s_b", b1, "y")]);
  await x.w.saveDay(page(Y, [{ id: "i_d", kind: "felt", text: "DRAFT-ITEM 加需求", sources: [`chat:s_a:${a1}`], verbatim: true }], { status: "draft" }));
  await x.w.saveDay(page(D2, [{ id: "i_n", kind: "felt", text: "DONE-ITEM 加需求", sources: [`chat:s_b:${b1}`], verbatim: true }]));
  for (const q of ["加需求", "昨天"]) assert.doesNotMatch((await searchWiki(x, q)).raw, /DRAFT-ITEM/, q);
  assert.match((await searchWiki(x, "加需求")).raw, /DONE-ITEM/);
  await x.w.saveDay(page(Y, [{ id: "i_d", kind: "felt", text: "DRAFT-ITEM 加需求", sources: [`chat:s_a:${a1}`], verbatim: true }], { status: undefined }));
  assert.match((await searchWiki(x, "昨天")).raw, /DRAFT-ITEM/, "no status (as undo leaves it) is not a draft");
});

test("61-ink-step1-brief §4: answerGuard with a broken stored file falls back WITHOUT answerHeld (daySendable reads that as 'guard unusable')", async () => {
  // if this fails, answerGuard's fallback changed: update daySendable.ts guard() (it treats "no answerHeld" as unusable)
  const x = await world();
  await consent(x, "granted");
  await traces(x, Y, [said("s_a", at(Y, 9), "x")]);
  const ok = await answerGuard(x.p, await sendScope(x.dir));
  assert.equal(typeof ok.answerHeld, "function", "control: readable files → answerHeld");
  await fs.writeFile(x.p.traces(D2), "{ broken");
  const g = await answerGuard(x.p, await sendScope(x.dir));
  assert.equal(g.answerHeld, undefined);
  assert.equal(g.unprovable?.("2026-01-01"), true);
});

test("post-review S3-a: a sent question is the checked row's words, not the copy kept on the answer", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  await x.w.saveDay(page(Y, [], { questions: [{ id: "q_r", date: Y, text: "ROW-TEXT 加需求那件事解决了吗", kind: "open", sources: [`chat:s_a:${a1}`] }],
    answers: [{ questionId: "q_r", question: "COPY-TEXT 旧的问法", answer: "解决了，加需求的事谈妥了", at: "t", sources: [`chat:s_a:${a1}`] }] }));
  const h = (await x.w.search("加需求", { today: TODAY, sendable: createDaySendable({ dataDir: x.dir }) }))[0]!;
  assert.equal(h.items?.[0]?.text, "问：ROW-TEXT 加需求那件事解决了吗 答：解决了，加需求的事谈妥了");
  assert.doesNotMatch(JSON.stringify(h), /COPY-TEXT/);
});

test("post-review S3-d: an answer sent alone — the projects behind its same-day sources join `read`", async () => {
  const x = await world();
  await consent(x, "granted");
  await traces(x, Y, [cc(x.open, "cc:kite-1", at(Y, 10))]);
  await x.w.saveDay(page(Y, [], { questions: [{ id: "q_k", date: Y, text: "kite 那边怎样", kind: "open" }],
    answers: [{ questionId: "q_k", question: "kite 那边怎样", answer: "KITE-ANSWER 又加需求了", at: "t", sources: ["cc:kite-1"] }] }));
  const r = await searchWiki(x, "加需求");
  assert.deepEqual(r.hits[0]!.items!.map((i) => i.text), [`${ANSWER_ALONE}KITE-ANSWER 又加需求了`]);
  const files = await fs.readdir(path.join(x.dir, "assistant"));
  const lines = (await Promise.all(files.map((f) => fs.readFile(path.join(x.dir, "assistant", f), "utf8")))).join("\n").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.find((l: any) => l.role === "assistant" && l.conversationId === r.session.id).read, [x.open]);
});

test("post-review S3-f: worded day candidates checked at most WORDED_DAYS_CHECKED_MAX (stopping only sends less)", async () => {
  const x = await world();
  await consent(x, "granted");
  // 35 newer days that match but fail (their source isn't stored), then one older day that would pass
  const days = Array.from({ length: 36 }, (_, i) => addDays("2026-12-07", -i));
  for (const d of days.slice(0, 35)) await x.w.saveDay(page(d, [{ id: "i_f", kind: "did", text: `FAIL-${d} 加需求`, sources: [`chat:s_none:${at(d, 9)}`] }]));
  const old = days[35]!;
  await traces(x, old, [said("s_old", at(old, 9), "x")]);
  await x.w.saveDay(page(old, [{ id: "i_ok", kind: "did", text: "OLD-PASS 加需求", sources: [`chat:s_old:${at(old, 9)}`] }]));
  let reads = 0;
  const readTraces = async (d: string) => { reads++; return (await fs.readFile(x.p.traces(d), "utf8").then(JSON.parse).catch(() => null)) as DayTraces | null; };
  const hits = await x.w.search("加需求", { today: TODAY, sendable: createDaySendable({ dataDir: x.dir, readTraces }) });
  assert.equal(reads, WORDED_DAYS_CHECKED_MAX, "30 days looked at, then it stops");
  assert.ok(!JSON.stringify(hits).includes("OLD-PASS"), "the 36th day is not reached");
  const control = await x.w.search("OLD-PASS", { today: TODAY, sendable: createDaySendable({ dataDir: x.dir }) });
  assert.match(JSON.stringify(control), /OLD-PASS/, "control: the old day passes when it is among the first 30");
});

test("61 performance: 90 fictional days through search() — each UTC log file read once, reads bounded, < 1 s", async (t) => {
  const x = await world(); // no consent file: nothing granted, nothing read-only
  const first = "2026-09-09";
  const days = Array.from({ length: 90 }, (_, i) => addDays(first, i));
  const files = new Map<string, LogLine[]>();
  const stored = new Map<string, DayTraces>();
  const put = (e: LogLine & { text: string }) => { const k = String(e.at).slice(0, 10); (files.get(k) ?? files.set(k, []).get(k)!).push(e); };
  for (const [n, day] of days.entries()) {
    const ts: Trace[] = [];
    for (let i = 0; i < 100; i++) {
      const u = at(day, 8 + Math.floor(i / 30), (i * 2) % 60), r = at(day, 8 + Math.floor(i / 30), (i * 2) % 60, 30);
      put({ at: u, conversationId: `s_${n}`, role: "user", text: `u${i}` });
      put({ at: r, conversationId: `s_${n}`, role: "assistant", text: `r${i}`, read: [] });
      ts.push(said(`s_${n}`, u, `u${i}`), replied(`s_${n}`, r, `r${i}`));
    }
    for (const [conv, from, to] of [["s_long1", 10, 40], ["s_long2", 30, 60], ["s_long3", 55, 89]] as const)
      if (n >= from && n <= to) put({ at: at(day, 21), conversationId: conv, role: "assistant", text: "长对话", read: [] });
    stored.set(day, { date: day, collectedAt: "", sources: [], traces: ts });
    // 12 items a day, 2–3 sources each, about half Gohan replies; every item has the worst-case word
    const items = Array.from({ length: 12 }, (_, k) => ({ id: `i_${k}`, kind: "felt" as const, text: `第${k}条 加需求 ${day}`, sources: [ts[16 * k]!.id, ts[16 * k + 1]!.id, ...(k % 2 ? [ts[16 * k + 2]!.id] : [])], verbatim: true }));
    await x.w.saveDay(page(day, items));
  }
  const run = async (q: string, today: string, hold = false) => {
    const reads = new Map<string, number>();
    let traceReads = 0;
    // hold = every Gohan reply in the log read a project with no memory (「只这一次」): every item fails AFTER its day's log
    // was judged — the search has to look at every day, the worst case
    const readLogDay: ReadLogDay = async (d) => { reads.set(d, (reads.get(d) ?? 0) + 1); return (files.get(d) ?? []).map((e) => (hold && e.role === "assistant" ? { ...e, read: ["proj:held"] } : e)); };
    const readTraces = async (d: string) => { traceReads++; return stored.get(d) ?? null; };
    const s = createDaySendable({ dataDir: x.dir, readLogDay, readTraces });
    const t0 = performance.now();
    const hits = await x.w.search(q, { today, sendable: s });
    const ms = performance.now() - t0;
    t.diagnostic(`「${q}」${hold ? " (all held)" : ""}: ${ms.toFixed(0)} ms, ${hits.filter((h) => h.slug.startsWith("day:")).length} day hits, ${[...reads.values()].reduce((a, b) => a + b, 0)} log reads (${reads.size} files), ${traceReads} record reads, ${s.stats.judgeLogs} judgeLog`);
    for (const [d, n] of reads) assert.equal(n, 1, `UTC file ${d} read ${n} times`);
    return { hits, ms, reads, traceReads, s };
  };
  const last = days.at(-1)!;
  const w1 = await run("加需求", addDays(last, 1));
  assert.equal(w1.hits.filter((h) => h.slug.startsWith("day:")).length, WORDED_DAYS_MAX, "not a vacuous pass");
  assert.ok(w1.traceReads <= WORDED_DAYS_MAX, "stops at the cap: only the days it needed");
  assert.ok(w1.reads.size <= WORDED_DAYS_MAX * (3 + 30));
  assert.ok(w1.ms < 1000, `${w1.ms}`);
  const d1 = await run("昨天 前天 大前天 加需求", addDays(last, 1));
  assert.deepEqual(d1.hits.slice(0, 3).map((h) => h.slug), [`day:${addDays(last, -2)}`, `day:${addDays(last, -1)}`, `day:${last}`], "the dated days (parse order: 大前天, 前天, 昨天)");
  assert.ok(d1.traceReads <= 3 + WORDED_DAYS_MAX && d1.ms < 1000, `${d1.traceReads} ${d1.ms}`);
  const worst = await run("加需求", addDays(last, 1), true);
  assert.equal(worst.hits.length, 0);
  // post-review S3-f: the worst case now stops after WORDED_DAYS_CHECKED_MAX candidate days (was every one of the 90)
  assert.equal(worst.traceReads, WORDED_DAYS_CHECKED_MAX, "30 days looked at once each, then it stops");
  assert.equal(worst.s.stats.judgeLogs, WORDED_DAYS_CHECKED_MAX, "each one's log judged once");
  assert.ok(worst.reads.size <= WORDED_DAYS_CHECKED_MAX + 3 + 30, `${worst.reads.size} files (the window, plus look-back for conversations running for days)`);
  assert.ok(worst.ms < 1000, `${worst.ms}`);
});
