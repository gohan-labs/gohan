import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, TOOLS, type CreateMessage } from "../src/core/assistant";
import { ANSWER_ALONE, DAY_ITEM_MAX_CHARS, DAY_MAX_ITEMS, DAY_MAX_QA, DAY_TEXT_MAX_CHARS, JsonWikiStore, parseDateWords, type DayReview } from "../src/core/wikiStore";
import { createDaySendable } from "../src/core/daySendable";
import { writeJsonAtomic } from "../src/core/jsonFile";
import type { DayTraces, Trace } from "../src/core/traces";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";

// docs/gohan/57 §8.2 / §8.2.1 (1d): search_wiki finds things by date. Fictional data only; the model is a fake `create`.
// What this does NOT prove: that a real model searches 「昨天」 when asked 「昨天我说了什么」 (that is the paid eval of 57 §8.3),
// or anything about the author's real wiki.
// 61 step 1 (B2) migration: a day now gives only its items and Q/A that daySendable lets through (never the summary), so
// every fictional item cites a stored record of the author's own words (wiki/traces/<day>.json), and the search gets a
// fresh daySendable (`search` below; the assistant gets `daySendable`). Changed assertions are listed in
// docs/gohan/61-ink-step1-b2-report.md; the new step-1 acceptance tests are in tests/inkStep1Search.test.ts.

const TODAY = "2026-12-08";

/** a fictional source: the author's own words in conversation SOURCE-ID-X at 09:00 + n seconds of `date` (stored by saveDay) */
const src = (date: string, n = 0) => `chat:SOURCE-ID-X:${date}T09:00:${String(n % 60).padStart(2, "0")}.${String(Math.floor(n / 60)).padStart(3, "0")}Z`;
async function store() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "say1d-"));
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  // 61 step 1: saveDay also stores, for the day, a record of the author's words for every chat source the page cites (the
  // nightly stores what it sent) — so the item passes daySendable; sources not of this form are left unstored
  const save = w.saveDay.bind(w);
  w.saveDay = async (d: DayReview) => {
    await save(d);
    const ids = new Set([...d.items.flatMap((i) => i.sources), ...d.questions.flatMap((q) => (typeof q === "string" ? [] : q.sources ?? [])), ...d.answers.flatMap((a) => a.sources ?? [])]);
    const traces: Trace[] = [...ids].filter((id) => id.startsWith("chat:SOURCE-ID-X:")).map((id) => ({ id, source: "assistant", at: id.slice("chat:SOURCE-ID-X:".length), text: "author said: 虚构", untrusted: false, meta: { session: "SOURCE-ID-X" } }));
    await writeJsonAtomic(path.join(dir, "wiki", "traces", `${d.date}.json`), { date: d.date, collectedAt: "", sources: [], traces } satisfies DayTraces);
  };
  const search = (q: string, o: { today?: string } = {}) => w.search(q, { ...o, sendable: createDaySendable({ dataDir: dir }) });
  return { w, dir, search };
}
function day(date: string, over: Partial<DayReview> = {}): DayReview {
  return {
    date, summary: `SUMMARY-${date} 虚构的一天`, summarySources: ["session:ses_fake"],
    items: [{ id: `i_${date.replace(/-/g, "")}a`, kind: "did", text: `ITEM-${date} 写了一首虚构的诗`, sources: [src(date)] }],
    observed: [{ text: `OBSERVED-${date}`, sources: [] }],
    questions: [{ id: "q_open", date, text: `UNANSWERED-${date} 还没回答的问题`, kind: "open" }],
    answers: [], status: "done", runId: "RUNID-SECRET", model: "MODEL-NAME-X", created_at: `${date}T22:00:00Z`, ...over,
  };
}
const slugs = (h: { slug: string }[]) => h.map((x) => x.slug);

test("1d DESIGNATED: 「昨天」 with today 2026-12-08 → first hit is day:2026-12-07 carrying that day's text", async () => {
  const { w, search } = await store();
  // 61 step 1: the day's text is its items (the summary is never sent)
  await w.saveDay(day("2026-12-07", { summary: "SUMMARY-NOT-SENT", items: [{ id: "i_z", kind: "did", text: "ZEBRA-TOKEN-1207 去了虚构的湖边", sources: [src("2026-12-07")] }] }));
  await w.saveDay(day("2026-12-06"));
  const hits = await search("昨天", { today: TODAY });
  assert.equal(hits[0]?.slug, "day:2026-12-07", "date parsing: 昨天 is the day before the caller's today");
  assert.match(hits[0]!.snippet, /ZEBRA-TOKEN-1207/);
  assert.doesNotMatch(JSON.stringify(hits), /SUMMARY-NOT-SENT/);
  assert.ok(!slugs(hits).includes("day:2026-12-06"));
});

test("1d: date-only question 「昨天我说了什么」 has results; the date word is not a literal term", async () => {
  const { w, search } = await store();
  await w.saveDay(day("2026-12-07"));
  const hits = await search("昨天我说了什么", { today: TODAY });
  assert.equal(hits[0]?.slug, "day:2026-12-07");
  // a page whose text contains the literal word 昨天 is NOT matched by it (the date word was taken out of the words)
  await w.upsertPage({ title: "随笔", slug: "essay", type: "topic", summary: "昨天 这个词在这里", timeline: [] }, "test");
  assert.deepEqual(slugs(await search("昨天", { today: TODAY })), ["day:2026-12-07"]);
});

test("1d: every supported form resolves to the right day", async () => {
  const { w, search } = await store();
  for (const d of ["2026-12-08", "2026-12-07", "2026-12-06", "2026-12-05", "2026-12-01"]) await w.saveDay(day(d));
  const first = async (q: string) => (await search(q, { today: TODAY }))[0]?.slug;
  assert.equal(await first("今天"), "day:2026-12-08");
  assert.equal(await first("昨天"), "day:2026-12-07");
  assert.equal(await first("前天"), "day:2026-12-06");
  assert.equal(await first("大前天"), "day:2026-12-05", "大前天 before 前天");
  assert.equal(await first("12月1日"), "day:2026-12-01");
  assert.equal(await first("12 月 1 日"), "day:2026-12-01");
  assert.equal(await first("12月1号"), "day:2026-12-01");
  assert.equal(await first("12-01"), "day:2026-12-01");
  assert.equal(await first("2026-12-01"), "day:2026-12-01");
  assert.equal(await first("what did I say yesterday"), "day:2026-12-07");
  assert.equal(await first("Today"), "day:2026-12-08");
  // 大前天 alone is ONE date, not also 前天
  assert.deepEqual(parseDateWords("大前天", TODAY).dates, ["2026-12-05"]);
});

test("1d: year boundary — 昨天 on 2027-01-01, 12月31日 on 2027-01-02, and a month-day not after today", async () => {
  assert.deepEqual(parseDateWords("昨天", "2027-01-01").dates, ["2026-12-31"]);
  assert.deepEqual(parseDateWords("前天", "2027-01-01").dates, ["2026-12-30"]);
  assert.deepEqual(parseDateWords("12月31日", "2027-01-02").dates, ["2026-12-31"]);
  assert.deepEqual(parseDateWords("12-31", "2027-01-02").dates, ["2026-12-31"]);
  assert.deepEqual(parseDateWords("12月8日", TODAY).dates, ["2026-12-08"], "today itself is not 'after today'");
  assert.deepEqual(parseDateWords("12月9日", TODAY).dates, ["2025-12-09"], "a later month-day is last year's");
  assert.deepEqual(parseDateWords("昨天", "2026-03-01").dates, ["2026-02-28"], "calendar arithmetic, not 86400000 ms");
  assert.deepEqual(parseDateWords("昨天", "2028-03-01").dates, ["2028-02-29"]);
  const { w, search } = await store();
  await w.saveDay(day("2026-12-31"));
  assert.equal((await search("昨天", { today: "2027-01-01" }))[0]?.slug, "day:2026-12-31");
});

test("1d: false positives and invalid dates are not dates", async () => {
  for (const q of ["v1.12-01", "2026-12-01T10:00", "一天", "天天", "todays", "yesterdays", "2026-02-30", "13-01", "02-30", "1-2", "a12-01", "12-01-03"])
    assert.deepEqual(parseDateWords(q, TODAY).dates, [], q);
  // ...and those queries go to the keyword search unchanged
  const { w, search } = await store();
  await w.saveDay(day("2026-12-01"));
  await w.upsertPage({ title: "发布", slug: "release", type: "topic", summary: "v1.12-01 版本说明", timeline: [] }, "test");
  assert.deepEqual(slugs(await search("v1.12-01", { today: TODAY })), ["release"]);
  assert.deepEqual(await search("2026-12-01T10:00", { today: TODAY }), []);
});

test("1d: at most 3 dates; only the parsed words are removed", () => {
  const r = parseDateWords("今天 昨天 前天 大前天 12-01 上传", TODAY);
  assert.deepEqual(r.dates, ["2026-12-01", "2026-12-05", "2026-12-06"]); // ISO / 月日 / MM-DD first, then 大前天, 前天
  assert.match(r.rest, /上传/);
  assert.equal(parseDateWords("昨天的上传 upload", TODAY).rest.trim(), "上传 upload");
});

test("1d (61 step 1): a day hit carries items and answered Q/A — never the summary, sources, unanswered questions, runId, model, observed", async () => {
  const { w, search } = await store();
  // 61 §3 #3: the question goes only with sources that all pass (here: a stored record of the author's words)
  await w.saveDay(day("2026-12-07", {
    questions: [{ id: "q_open", date: "2026-12-07", text: "UNANSWERED-2026-12-07 还没回答的问题", kind: "open" }, { id: "q_x", date: "2026-12-07", text: "QUESTION-ANSWERED 那件事做完了吗", kind: "open", sources: [src("2026-12-07", 1)] }],
    answers: [{ questionId: "q_x", question: "QUESTION-ANSWERED 那件事做完了吗", answer: "ANSWER-TEXT 做完了", at: "t", sources: [src("2026-12-07", 1)] }] }));
  const h = (await search("昨天", { today: TODAY }))[0]!;
  assert.equal(h.slug, "day:2026-12-07");
  assert.doesNotMatch(JSON.stringify(h), /SUMMARY-2026-12-07/, "61 §3: the summary is never sent");
  assert.match(h.snippet, /ITEM-2026-12-07/);
  assert.equal(h.items?.[0]?.kind, "did", "the kind rides with the item (was a [did] prefix in the text)");
  assert.match(h.snippet, /QUESTION-ANSWERED[\s\S]*ANSWER-TEXT/);
  for (const no of [/SOURCE-ID-X/, /ses_fake/, /ANS-SOURCE/, /UNANSWERED/, /RUNID-SECRET/, /MODEL-NAME-X/, /OBSERVED-/]) assert.doesNotMatch(JSON.stringify(h), no); // post-review S3-e: the whole hit, internal fields included
});

test("1d (61 step 1 caps): a day hit ≤5 items + ≤3 Q/A, each ≤140 chars, ≤1200 chars of daily text; the assistant sends ≤6 hits", async () => {
  const { w, search } = await store();
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `i_${i}`, kind: "did" as const, text: `长条目${i} `.repeat(10), sources: [src("2026-12-07", i)] }));
  const questions = Array.from({ length: 6 }, (_, i) => ({ id: `q_${i}`, date: "2026-12-07", text: `问题${i} `.repeat(20), kind: "open" as const, sources: [src("2026-12-07", 100 + i)] }));
  const answers = Array.from({ length: 6 }, (_, i) => ({ questionId: `q_${i}`, question: `问题${i} `.repeat(20), answer: `回答${i} `.repeat(20), at: "t", sources: [src("2026-12-07", 100 + i)] }));
  await w.saveDay(day("2026-12-07", { items, questions, answers }));
  const h = (await search("昨天", { today: TODAY }))[0]!;
  const s = h.snippet;
  const lines = s.split("\n");
  const qa = lines.filter((l) => l.startsWith("问："));
  assert.equal(qa.length, DAY_MAX_QA);
  assert.equal(lines.length - qa.length, DAY_MAX_ITEMS);
  for (const l of lines) assert.ok(l.length <= DAY_ITEM_MAX_CHARS, `${l.length}`);
  assert.ok(s.replace(/\n/g, "").length <= DAY_TEXT_MAX_CHARS, `${s.length}`);
  assert.doesNotMatch(s, /问题3/);
  assert.doesNotMatch(s, /长条目5 /, "the 6th item is not sent");
});

test("1d: timeline entries dated that day; deleted and itemGone entries skipped; e.date, not addedAt", async () => {
  const { w, search } = await store();
  await w.saveDay(day("2026-12-07"));
  await w.upsertPage({ title: "花园", slug: "garden", type: "topic", summary: "虚构的花园",
    timeline: [{ date: "2026-12-07", text: "GARDEN-ENTRY 种了虚构的番茄", provenance: "observed", sources: ["s"], addedAt: "2026-12-09T01:00:00Z" }] }, "test");
  await w.upsertPage({ title: "厨房", slug: "kitchen", type: "topic", summary: "",
    timeline: [{ date: "2026-12-07", text: "KITCHEN-DELETED 这条被删了", provenance: "observed", sources: ["s"] }] }, "test");
  const k = (await w.getPage("kitchen"))!;
  await w.deleteEntry("kitchen", k.timeline[0]!.id);
  await w.upsertPage({ title: "书房", slug: "study", type: "topic", summary: "",
    timeline: [{ date: "2026-12-07", text: "STUDY-GONE 快照", provenance: "inferred", sources: ["s"], itemRef: { date: "2026-12-07", itemId: "i_missing" } }] }, "test");
  await w.upsertPage({ title: "车库", slug: "garage", type: "topic", summary: "",
    timeline: [{ date: "2026-12-06", text: "GARAGE-OTHER-DAY", provenance: "observed", sources: ["s"], addedAt: "2026-12-07T10:00:00Z" }] }, "test");
  const hits = await search("昨天", { today: TODAY });
  assert.deepEqual(slugs(hits), ["day:2026-12-07", "garden"]);
  assert.match(hits[1]!.snippet, /2026-12-07 GARDEN-ENTRY/);
  assert.doesNotMatch(JSON.stringify(hits), /KITCHEN-DELETED|STUDY-GONE|原始记录找不到|GARAGE/);
  // a page with that day's entry AND the query's other word comes before one with only the date
  await w.upsertPage({ title: "番茄", slug: "tomato", type: "topic", summary: "番茄 notes", timeline: [{ date: "2026-12-07", text: "也是那天", provenance: "observed", sources: ["s"] }] }, "test");
  assert.deepEqual(slugs(await search("昨天 番茄", { today: TODAY })).slice(0, 2), ["day:2026-12-07", "tomato"]);
});

test("1d: entries alone are found when the day page is missing; no day and no entry → empty", async () => {
  const { w, search } = await store();
  await w.upsertPage({ title: "花园", slug: "garden", type: "topic", summary: "", timeline: [{ date: "2026-12-06", text: "浇水", provenance: "observed", sources: ["s"] }] }, "test");
  assert.deepEqual(slugs(await search("前天", { today: TODAY })), ["garden"]);
  assert.deepEqual(await search("大前天", { today: TODAY }), []);
  assert.deepEqual(await search("11月1日", { today: TODAY }), []);
});

test("1d: undo — a removed day's text (in trash) never appears; an answers-only day shows only the answers (61 §3 #3: a question without sources is not sent)", async () => {
  const { w, search } = await store();
  await w.saveDay(day("2026-12-07", { summary: "TRASHED-SUMMARY-07", items: [{ id: "i1", kind: "did", text: "TRASHED-ITEM-07", sources: [] }] }));
  await w.removeDay("2026-12-07");
  assert.deepEqual(await search("昨天", { today: TODAY }), []);
  await w.saveDay(day("2026-12-06", { summary: "TRASHED-SUMMARY-06", items: [{ id: "i2", kind: "did", text: "TRASHED-ITEM-06", sources: [] }],
    questions: [{ id: "q_a", date: "2026-12-06", text: "KEPT-QUESTION 去了吗", kind: "open" }], answers: [{ questionId: "q_a", question: "KEPT-QUESTION 去了吗", answer: "KEPT-ANSWER 去了", at: "t" }] }));
  assert.equal((await w.removeDay("2026-12-06")).action, "kept-answers");
  const hits = await search("前天", { today: TODAY });
  assert.deepEqual(slugs(hits), ["day:2026-12-06"]);
  // 61 §3 #3 (was: KEPT-QUESTION shown with its answer): this question has no sources → only the answer, behind the label
  assert.equal(hits[0]!.snippet, `${ANSWER_ALONE}KEPT-ANSWER 去了`);
  assert.doesNotMatch(JSON.stringify(hits), /KEPT-QUESTION/);
  assert.doesNotMatch(JSON.stringify(await search("昨天 前天 TRASHED", { today: TODAY })), /TRASHED/);
});

test("1d: a broken day file is skipped (no throw, nothing from it), other days still found", async () => {
  const { w, dir, search } = await store();
  await w.saveDay(day("2026-12-07"));
  await fs.writeFile(path.join(dir, "wiki", "days", "2026-12-06.json"), "{ not json BROKEN-DAY-TEXT");
  assert.deepEqual(await search("前天", { today: TODAY }), []);
  assert.equal((await search("昨天 前天", { today: TODAY }))[0]?.slug, "day:2026-12-07");
});

test("1d: without today date words are plain words (no date lookup); 61 step 1: a day's items are found by words", async () => {
  const { w, search } = await store();
  await w.saveDay(day("2026-12-07"));
  await w.upsertPage({ title: "随笔", slug: "essay", type: "topic", summary: "昨天 和 2026-12-07 这两个词", timeline: [{ date: "2026-12-07", text: "那天的条目", provenance: "observed", sources: ["s"] }] }, "test");
  assert.deepEqual(slugs(await search("昨天")), ["essay"]);
  // 61 step 1 (was ["essay"]): "2026-12-07" is a plain word here, and the day's item ITEM-2026-12-07 has it → the day by words
  assert.deepEqual(slugs(await search("2026-12-07")), ["day:2026-12-07", "essay"]);
  assert.deepEqual(slugs(await w.search("2026-12-07")), ["essay"], "without a daySendable check no daily text at all");
  assert.deepEqual(await search("前天"), []);
  // a malformed today is ignored the same way
  assert.deepEqual(slugs(await search("昨天", { today: "12/08/2026" })), ["essay"]);
  // with today but no date word: same result as without today
  assert.deepEqual(await search("随笔", { today: TODAY }), await search("随笔"));
});

// ---- the assistant's search_wiki ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const tool = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random(), name, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");

async function assistant(script: Anthropic.Message[], w: JsonWikiStore, dir: string) {
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift()!; };
  // 23:30 local on 12-08 — the author's day, whatever UTC says
  const a = new Assistant(w, create, { model: "m", logDir: path.join(dir, "log"), actions, now: () => new Date(`${TODAY}T23:30:00`), daySendable: () => createDaySendable({ dataDir: dir }) });
  const session = sessions.get(undefined);
  return { a, calls, session };
}

test("1d assistant: search_wiki passes the local day; a day hit sets readPrivate, taints the session, notes the private text", async () => {
  const { w, dir } = await store();
  await w.saveDay(day("2026-12-07", { items: [{ id: "i_p", kind: "did", text: "PRIVATE-DAY-TEXT 虚构的散步", sources: [src("2026-12-07")] }] })); // 61: an item (the summary is never sent)
  const { a, calls, session } = await assistant([tool("search_wiki", { query: "昨天我说了什么" }), text("你昨天去散步了。")], w, dir);
  await a.turn(session.id, "昨天我说了什么", session);
  const fed = JSON.stringify(calls[1]!.messages.at(-1));
  assert.match(fed, /day:2026-12-07/);
  assert.match(fed, /PRIVATE-DAY-TEXT/);
  const s = session as any;
  assert.equal(s.readPrivate, true);
  assert.equal(s.tainted, true, "a day hit taints the session");
  assert.ok(s.taintReasons.some((r: string) => r.startsWith("wiki text")));
  assert.ok(s.send.privateTexts.some((p: any) => p.source === "wiki:search" && /PRIVATE-DAY-TEXT/.test(p.text)));
});

test("1d assistant: a search with no day hit keeps readPrivate but does not taint", async () => {
  const { w, dir } = await store();
  await w.upsertPage({ title: "花园", slug: "garden", type: "topic", summary: "浇水", timeline: [] }, "test");
  const { a, session } = await assistant([tool("search_wiki", { query: "花园" }), text("找到了。")], w, dir);
  await a.turn(session.id, "花园", session);
  const s = session as any;
  assert.equal(s.readPrivate, true);
  assert.equal(s.tainted, false);
});

test("1d assistant: at most 6 hits reach the model, the day page first", async () => {
  const { w, dir } = await store();
  await w.saveDay(day("2026-12-07"));
  for (let i = 0; i < 9; i++) await w.upsertPage({ title: `页${i}`, slug: `p${i}`, type: "topic", summary: "", timeline: [{ date: "2026-12-07", text: `那天${i}`, provenance: "observed", sources: ["s"] }] }, "test");
  const { a, calls, session } = await assistant([tool("search_wiki", { query: "昨天" }), text("好。")], w, dir);
  await a.turn(session.id, "昨天", session);
  const res = (calls[1]!.messages.at(-1)!.content as any[]).find((c) => c.type === "tool_result");
  const hits = JSON.parse(typeof res.content === "string" ? res.content : res.content[0].text);
  assert.equal(hits.length, 6);
  assert.equal(hits[0].slug, "day:2026-12-07");
});

// ---- post-review fixes (12-08) ----
test("1d review S2-1: an untrusted dated entry (no day page) taints; the flag never reaches the model", async () => {
  const { w, dir } = await store();
  await w.upsertPage({ title: "会话摘记", slug: "notes", type: "topic", summary: "",
    timeline: [{ date: "2026-12-07", text: "UNTRUSTED-ENTRY 从会话记录来的", provenance: "inferred", sources: ["session:s"], derivedFrom: "untrusted" }] }, "test");
  const { a, calls, session } = await assistant([tool("search_wiki", { query: "昨天" }), text("好。")], w, dir);
  await a.turn(session.id, "昨天", session);
  const fed = JSON.stringify(calls[1]!.messages.at(-1));
  assert.match(fed, /UNTRUSTED-ENTRY/);
  assert.doesNotMatch(fed, /\\"untrusted\\"/, "the internal flag is stripped");
  assert.match(fed, /\\"slug\\":\\"notes\\"/, "(the pattern form matches a real key in this encoding)");
  assert.equal(session.tainted, true, "an untrusted dated entry taints the session");
  assert.ok(session.taintReasons.some((r) => r.startsWith("wiki text")));
});

test("1d review S2-1: a trusted-only dated entry (no day page) does not taint", async () => {
  const { w, dir } = await store();
  await w.upsertPage({ title: "花园", slug: "garden", type: "topic", summary: "",
    timeline: [{ date: "2026-12-07", text: "TRUSTED-ENTRY 浇水", provenance: "observed", sources: ["git:x"] }] }, "test");
  const { a, calls, session } = await assistant([tool("search_wiki", { query: "昨天" }), text("好。")], w, dir);
  await a.turn(session.id, "昨天", session);
  assert.match(JSON.stringify(calls[1]!.messages.at(-1)), /TRUSTED-ENTRY/);
  assert.equal(session.readPrivate, true);
  assert.equal(session.tainted, false);
});

test("1d review S2-2: 前 ending another word is not 前天 — no date, query unchanged", () => {
  for (const q of ["目前天津那个项目", "以前天气很好", "提前天数", "眼前天色", "之前天上", "当前天数", "面前天空", "向前天边", "空前天才", "从前天真"]) {
    const r = parseDateWords(q, TODAY);
    assert.deepEqual(r.dates, [], q);
    assert.equal(r.rest, q, q);
  }
  assert.deepEqual(parseDateWords("我前天去了", TODAY).dates, ["2026-12-06"], "a real 前天 still parses");
});

test("1d review S3: trailing punctuation, the 4th date stays a keyword, a 的 after a date word goes", () => {
  assert.deepEqual(parseDateWords("2026-12-01.", TODAY).dates, ["2026-12-01"]);
  assert.deepEqual(parseDateWords("12-01。", TODAY).dates, ["2026-12-01"]);
  assert.deepEqual(parseDateWords("12-01，还有", TODAY).dates, ["2026-12-01"]);
  assert.deepEqual(parseDateWords("2026-12-01.5", TODAY).dates, [], "a dot before a digit is a longer string");
  const r = parseDateWords("2026-12-01 2026-12-02 2026-12-03 2026-12-04", TODAY);
  assert.deepEqual(r.dates, ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.match(r.rest, /2026-12-04/, "the dropped 4th date is left in the keywords");
  assert.equal(parseDateWords("昨天的会议", TODAY).rest.trim(), "会议");
});

test("1d review S3: show_wiki_page on a day: slug says the text is in the search result and opens nothing", async () => {
  const { w, dir } = await store();
  await w.saveDay(day("2026-12-07"));
  const { a, calls, session } = await assistant([tool("show_wiki_page", { slug: "day:2026-12-07" }), text("好。")], w, dir);
  const r = await a.turn(session.id, "打开昨天", session);
  assert.ok(!r.show, "nothing on screen");
  const fed = JSON.stringify(calls[1]!.messages.at(-1));
  assert.match(fed, /already in the search_wiki result/);
  assert.doesNotMatch(fed, /search first/);
});

test("1d assistant: the tool description says days can be searched and day results carry their text", () => {
  const d = TOOLS.find((t) => t.name === "search_wiki")!.description!;
  assert.match(d, /昨天/);
  assert.match(d, /day:YYYY-MM-DD/);
  assert.match(d, /results are entries, each with a reference/, "61 step 1: entries with a reference");
  assert.match(d, /`ref`/);
});
