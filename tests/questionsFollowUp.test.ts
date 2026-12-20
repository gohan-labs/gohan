import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, recentQuestions, runNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { itemId, type DailyDraft, type ParseCall } from "../src/core/dailyReview";
import { mergePrompt, planMerge, similarQuestion, type RecentQuestion } from "../src/core/wikiMerge";
import { JsonWikiStore, PURGED_QUESTION, type DayReview } from "../src/core/wikiStore";

// 33 §1 (WP-M round 3): a question asked before is not asked again, and one a later day's records answer says so.
// Fictional data, temp folders, a fake model that records what it was SENT; no network, no real data.
// PROVES: B is shown the questions still open and those answered in the last 14 days — a question only when it carries
// sources and every one may be sent now (none held / missing; sourceless never), the author's answer only through the same
// test as answers sent to A; B's 「answered」 is checked by code (a question shown as still open and asked before today; an
// item of tonight's page that is a did / outcome / decided in the author's own words or a code record) and becomes a mark,
// never an answer; 「其实没有」 dismisses it for good; re-running the night takes its marks back, re-running the question's
// day keeps them; a new question meaning the same as a recent one (same text, or bigram Jaccard ≥ 0.6) is not asked.
// DOES NOT PROVE: that the real model proposes good answers or avoids repeats in other wordings (the mem-03 eval does).

const T = "2026-03-05";
const tr = (id: string, text: string, untrusted = false): Trace => ({ id, source: "assistant", at: `${T}T10:00:00Z`, text, untrusted, meta: { session: "c" } });
const traces = new Map([tr("chat:c:1", "author said: 投稿已经交了"), tr("chat:c:2", "Claude said: 投稿交了", true), tr("chat:c:3", "author said: 下一步写幻灯片")].map((t) => [t.id, t]));
const draft = (items: DailyDraft["items"]): DailyDraft => ({ date: T, summary: "", summarySources: [], items, observed: [], entities: [], dropped: [], model: "m" } as unknown as DailyDraft);
const item = (id: string, kind: DailyDraft["items"][number]["kind"], src: string, text = "x") => ({ id, text, kind, sources: [src] });
const rq = (key: string, over: Partial<RecentQuestion> = {}): RecentQuestion => ({ key, date: "2026-03-04", id: `q_${key}`, text: `问题 ${key}`, state: "open", shown: true, ...over });
const raw = (answered: { question: string; items: number[] }[], question = "") => ({ pages: [], question, answered });

test("planMerge: B's 「answered」 becomes a mark only when code's checks pass", () => {
  const d = draft([item("i_did", "did", "chat:c:1", "提交了投稿"), item("i_next", "next", "chat:c:3"), item("i_other", "did", "chat:c:2")]);
  const recent = [rq("Q1"), rq("Q2", { shown: false }), rq("Q3", { state: "answered" }), rq("Q4", { date: T }), rq("Q5", { notYet: true }), rq("Q6", { state: "looks", by: { date: "2026-03-04" } }), rq("Q7")];
  const plan = planMerge(raw([{ question: "Q1", items: [1, 0] }, { question: "Q2", items: [0] }, { question: "Q3", items: [0] }, { question: "Q4", items: [0] }, { question: "Q5", items: [0] }, { question: "Q6", items: [0] }, { question: "Q7", items: [1, 2] }, { question: "Q9", items: [0] }]), d, [], [], traces, `nightly:${T}`, recent);
  assert.deepEqual(plan.answered, [{ date: "2026-03-04", questionId: "q_Q1", item: { date: T, itemId: "i_did" } }], "Q1: the next-step item is skipped, the did item answers");
  const why = plan.dropped.filter((x) => x.text.startsWith("answered")).map((x) => x.text.slice(9));
  assert.deepEqual(why, ["Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q9"], "unshown / answered / asked today / 其实没有 / already marked / only others' words or a next step / unknown");
});

test("planMerge: a new question meaning the same as a recent one (shown or not) is not asked; a different one is", () => {
  const d = draft([item("i_did", "did", "chat:c:1")]);
  const recent = [rq("Q1", { text: "演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？", shown: false }), rq("Q2", { text: "讲 tally/ledgerly 设计的大会投稿在 3 月 6 日截止前交上了吗", state: "answered" })];
  const ask = (q: string) => planMerge(raw([], q), d, [], [], traces, `nightly:${T}`, recent).questions.map((x) => x.text);
  assert.deepEqual(ask("演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？"), [], "the same text (p1, 3/11 → 3/12)");
  assert.deepEqual(ask("讲 ledgerly 设计的大会投稿在 3 月 6 日截止前提交了吗？"), [], "Jaccard 0.66 (p1, 3/6 → 3/9)");
  assert.deepEqual(ask("Harbor Studio 二面之后有收到下一步的消息吗？"), ["Harbor Studio 二面之后有收到下一步的消息吗？"], "a different question");
  assert.ok(planMerge(raw([], "演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？"), d, [], [], traces, `nightly:${T}`, recent).dropped.some((x) => /repeat of the question of 2026-03-04/.test(x.why)));
});

test("similarQuestion on the p1–p3 pairs: every pair ≥ 0.6 is a repeat; the 0.55 pair with a different meaning is not", () => {
  assert.equal(similarQuestion("作品集第二个案例的研究过程补上了吗？", "作品集第二个案例的研究过程和草图补上了吗？"), true); // 0.75
  assert.equal(similarQuestion("Harbor Studio 一面之后有收到二面通知吗？", "Harbor Studio 二面之后有收到下一步的消息吗？"), false); // 0.55, different
  assert.equal(similarQuestion("tally 的大会投稿交上了吗？", "讲 tally/ledgerly 设计的大会投稿在 3 月 6 日截止前交上了吗"), false); // 0.33 — left to B
  assert.equal(similarQuestion("", "？"), false);
});

test("mergePrompt: only shown questions, with the answer / mark words given", () => {
  const p = mergePrompt(draft([]), [], [rq("Q1", { text: "OPEN-Q" }), rq("Q2", { text: "HIDDEN-Q", shown: false }), rq("Q3", { text: "ANS-Q", state: "answered", answer: "ANS-WORDS" }), rq("Q4", { text: "HELD-ANS-Q", state: "answered" }), rq("Q5", { text: "LOOKS-Q", state: "looks", by: { date: "2026-03-04", text: "BY-WORDS" } })]);
  assert.ok(p.includes("[Q1] 2026-03-04 OPEN-Q — [still open]"));
  assert.ok(!p.includes("HIDDEN-Q"));
  assert.ok(p.includes("ANS-Q — the author answered: ANS-WORDS"));
  assert.ok(p.includes("HELD-ANS-Q — the author answered (not shown)"));
  assert.ok(p.includes("LOOKS-Q — looks answered on 2026-03-04: BY-WORDS"));
  assert.ok(!mergePrompt(draft([]), [], []).includes("Recent questions"));
});

async function store() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qfollow-"));
  return { dir, w: new JsonWikiStore(path.join(dir, "wiki")) };
}
const dayOf = (date: string, questions: DayReview["questions"], answers: DayReview["answers"] = [], items: DayReview["items"] = []): DayReview => ({ date, summary: "", items, questions, answers, created_at: "" });

test("store: markAnswered, 其实没有, retract with the night, kept when the question's day is re-run", async () => {
  const { dir, w } = await store();
  try {
    const q = (id: string, text: string) => ({ id, date: "2026-03-04", kind: "open" as const, text, sources: ["chat:c:9"] });
    await w.saveDay(dayOf("2026-03-04", [q("q1", "投稿交上了吗？"), q("q2", "答过的"), q("q3", "别的"), { id: "q4", date: "2026-03-04", kind: "conflict", slug: "x", text: "冲突" }], [{ questionId: "q2", question: "答过的", answer: "交了", at: "2026-03-04T20:00:00Z" }]));
    const mark = (qid: string, by = T) => ({ date: "2026-03-04", questionId: qid, item: { date: by, itemId: "i_did" } });
    assert.equal(await w.markAnswered([mark("q1"), mark("q2"), mark("q4"), mark("q3", "2026-03-04"), mark("nope")], `nightly:${T}`), 1, "only q1: q2 answered, q4 not open, q3 not a later day");
    const by = async (id: string) => (await w.getDay("2026-03-04"))!.questions.find((x) => typeof x !== "string" && x.id === id) as any;
    assert.deepEqual([(await by("q1")).answeredBy.date, (await by("q1")).answeredBy.status], [T, "open"]);
    assert.equal((await w.getDay("2026-03-04"))!.answers.length, 1, "a mark is never an answer");
    // re-running 3/4 keeps the mark on the same question
    await w.saveDay(dayOf("2026-03-04", [q("q1", "投稿交上了吗？")]));
    assert.equal((await by("q1")).answeredBy?.status, "open", "re-running 3/4 keeps the mark");
    // re-running 3/5 (the night that marked it) takes it back
    await w.retractOrigin(`nightly:${T}`);
    assert.equal((await by("q1")).answeredBy, undefined);
    await w.markAnswered([mark("q1")], `nightly:${T}`);
    await w.dismissAnswered("2026-03-04", "q1");
    assert.equal((await by("q1")).answeredBy.status, "dismissed");
    await w.retractOrigin(`nightly:${T}`);
    assert.equal((await by("q1")).answeredBy.status, "dismissed", "the author's 其实没有 stays");
    assert.equal(await w.markAnswered([mark("q1", "2026-03-06")], "nightly:2026-03-06"), 0, "never marked again");
    await assert.rejects(w.dismissAnswered("2026-03-04", "q3"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("recentQuestions: shown only with sendable sources; answers through answerSendable; window and expiry", async () => {
  const { dir, w } = await store();
  try {
    const q = (date: string, id: string, text: string, sources?: string[], expiresAt?: string) => ({ id, date, kind: "open" as const, text, ...(sources ? { sources } : {}), ...(expiresAt ? { expiresAt } : {}) });
    await w.saveDay(dayOf("2026-03-01", [q("2026-03-01", "old", "很早答的", ["ok:1"])], [{ questionId: "old", question: "很早答的", answer: "a", at: "2026-02-01T10:00:00Z", sources: ["ok:1"] }]));
    await w.saveDay(dayOf("2026-03-03", [q("2026-03-03", "clean", "干净的", ["ok:1"]), q("2026-03-03", "held", "扣下的", ["ok:1", "held:1"]), q("2026-03-03", "bare", "没来源的"), q("2026-03-03", "mixed", "回答被扣的", ["ok:1"]), q("2026-03-03", "exp", "过期的", ["ok:1"], "2026-03-04"), { id: "pq", date: "2026-03-03", kind: "open", text: PURGED_QUESTION, sources: ["ok:1"] }],
      [{ questionId: "clean", question: "干净的", answer: "CLEAN-ANS", at: "2026-03-03T20:00:00Z", sources: ["ok:1"] },
       { questionId: "mixed", question: "回答被扣的", answer: "HELD-ANS", at: "2026-03-03T20:00:00Z", sources: ["held:1"] }]));
    await w.saveDay(dayOf(T, [q(T, "today", "今天的", ["ok:1"])]));
    const guard = { answerHeld: (s?: string[]) => !!s?.includes("held:1"), unprovable: () => true };
    const r = await recentQuestions(w, T, { readOnly: false }, guard);
    assert.deepEqual(r.map((x) => [x.key, x.id, x.state, x.shown, x.answer ?? null]), [["Q1", "clean", "answered", true, "CLEAN-ANS"], ["Q2", "held", "open", false, null], ["Q3", "bare", "open", false, null], ["Q4", "mixed", "answered", true, null]],
      "older than 14 days, expired, purged text, and today's own questions are left out; held / sourceless are code-only; an answer whose own sources are held is not shown (the answer test)");
    // read-only: a held record (heldSources) hides the question and its answer, exactly as for A
    const ro = await recentQuestions(w, T, { readOnly: true }, { ...guard, held: (s?: string[]) => !!s?.includes("ok:1") });
    assert.deepEqual(ro.map((x) => [x.id, x.shown, x.answer ?? null]), [["clean", false, null], ["held", false, null], ["bare", false, null], ["mixed", false, null]]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- end to end: what B is sent, and the mark through runNight

const dataDir = async () => { const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qfollow-e2e-")); return { dir, p: new NightlyPaths(dir) }; };
const secretId = (dir: string) => `proj:${path.join(dir, "code", "quiet-heron")}`;
async function consent(dir: string, granted: boolean) {
  await writeJsonAtomic(path.join(dir, "consent.json"), { [secretId(dir)]: { granted, at: "x", label: "quiet-heron", path: secretId(dir).slice(5) } });
}

test("end to end: B sees the clean question and answer, never the held ones; its 「answered」 marks the 3/4 question", async () => {
  const { dir, p } = await dataDir();
  try {
    await consent(dir, false); // revoked, records kept
    await writeJsonAtomic(p.traces("2026-03-02"), { date: "2026-03-02", collectedAt: "", sources: [], traces: [{ id: "cc:heron:1", source: "claude-code", projectId: secretId(dir), at: "2026-03-02T09:00:00Z", text: "ZEBRA", untrusted: true }] });
    await writeJsonAtomic(p.traces("2026-03-03"), { date: "2026-03-03", collectedAt: "", sources: [], traces: [{ id: "chat:c:0", source: "assistant", at: "2026-03-03T09:00:00Z", text: "author said: 准备投稿", untrusted: false, meta: { session: "c" } }] });
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay(dayOf("2026-03-04", [
      { id: "q_sub", date: "2026-03-04", kind: "open", text: "OPEN-Q 投稿交上了吗？", sources: ["chat:c:0"] },
      { id: "q_zeb", date: "2026-03-04", kind: "open", text: "ZEBRA-Q 那个项目怎么样了？", sources: ["chat:c:0", "cc:heron:1"] },
      { id: "q_old", date: "2026-03-04", kind: "open", text: "ZEBRA-BARE 旧问题？" },
      { id: "q_ans", date: "2026-03-04", kind: "open", text: "CLEAN-Q 周末去爬山吗？", sources: ["chat:c:0"] },
      { id: "q_zans", date: "2026-03-04", kind: "open", text: "ZEBRA-AQ 发布了吗？", sources: ["cc:heron:1"] }],
      [{ questionId: "q_ans", question: "CLEAN-Q 周末去爬山吗？", answer: "CLEAN-ANSWER 去", at: "2026-03-04T21:00:00Z", sources: ["chat:c:0"] },
       { questionId: "q_zans", question: "ZEBRA-AQ 发布了吗？", answer: "ZEBRA-ANSWER 发了", at: "2026-03-04T21:00:00Z", sources: ["cc:heron:1"] }]));
    const day: DayTraces = { date: T, collectedAt: "", sources: [], traces: [tr("chat:c:1", "author said: 投稿已经交了")] };
    await writeJsonAtomic(p.traces(T), day);
    await writeJsonAtomic(p.run(T), { date: T, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
    const items = [{ text: "向大会提交了演讲投稿", kind: "did" as const, sources: ["chat:c:1"] }];
    const sent: string[] = [];
    const call: ParseCall = (async ({ label, user }: { label: string; user: string }) => {
      const u = { input_tokens: 0, output_tokens: 0 };
      sent.push(`${label}\n${user}`);
      if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items, entities: [] }, usage: u };
      if (label.startsWith("merge")) {
        const key = /\[(Q\d+)\] 2026-03-04 OPEN-Q/.exec(user)?.[1] ?? "none";
        return { parsed: { pages: [], question: "CLEAN-Q 周末去爬山吗？", answered: [{ question: key, items: [0] }] }, usage: u };
      }
      return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: u };
    }) as any;
    assert.equal(await runNight(p, T, { call }), "done");
    const b = sent.find((s) => s.startsWith("merge"))!;
    assert.ok(b.includes("OPEN-Q 投稿交上了吗？ — [still open]"));
    assert.ok(b.includes("CLEAN-Q 周末去爬山吗？ — the author answered: CLEAN-ANSWER 去"));
    assert.ok(!b.includes("ZEBRA"), "no question or answer citing the revoked project, and no sourceless question");
    const marked = (await w.getDay("2026-03-04"))!.questions.find((q) => typeof q !== "string" && q.id === "q_sub") as any;
    assert.deepEqual([marked.answeredBy.date, marked.answeredBy.itemId, marked.answeredBy.status], [T, itemId(T, items[0]!.sources, items[0]!.text), "open"]);
    assert.deepEqual((await w.getDay(T))!.questions, [], "the repeat of 「周末去爬山吗」 was not asked");
    // control: with the project granted again, its question and answer are sent as before
    await consent(dir, true);
    sent.length = 0;
    await runNight(p, T, { call, force: true });
    const b2 = sent.find((s) => s.startsWith("merge"))!;
    assert.ok(b2.includes("ZEBRA-Q") && b2.includes("ZEBRA-ANSWER"), "control: nothing held → sent");
    assert.ok(!b2.includes("ZEBRA-BARE"), "a question without sources is never shown");
    assert.equal(((await w.getDay("2026-03-04"))!.questions.find((q) => typeof q !== "string" && q.id === "q_sub") as any).answeredBy.status, "open", "re-run: the mark is taken back and set again");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review r3-1: a mark whose item is gone is no mark — dropped by removeDay and purge, replaced by markAnswered, open for B", async () => {
  const { dir, w } = await store();
  try {
    const q = (id: string) => ({ id, date: "2026-03-04", kind: "open" as const, text: `问题 ${id}`, sources: ["ok:1"] });
    const mk = (itemId: string, date = T) => ({ date, itemId, origin: `nightly:${date}`, status: "open" as const, at: "" });
    await w.saveDay(dayOf(T, [], [], [{ id: "i_kept", text: "留下的", kind: "did", sources: ["ok:1"] }]));
    await w.saveDay(dayOf("2026-03-06", [], [], [{ id: "i_06", text: "6 号的", kind: "did", sources: ["ok:1"] }]));
    await w.saveDay(dayOf("2026-03-07", [{ id: "q7", date: "2026-03-07", kind: "open", text: "答过的", sources: ["ok:1"] }], [{ questionId: "q7", question: "答过的", answer: "a", at: "2026-03-07T10:00:00Z" }], [{ id: "i_07", text: "7 号的", kind: "did", sources: ["ok:1"] }]));
    await w.saveDay(dayOf("2026-03-04", [{ ...q("q_gone"), answeredBy: mk("i_missing") }, { ...q("q_ok"), answeredBy: mk("i_kept") }, { ...q("q_06"), answeredBy: mk("i_06", "2026-03-06") }, { ...q("q_07"), answeredBy: mk("i_07", "2026-03-07") }, { ...q("q_no"), answeredBy: { ...mk("i_missing"), status: "dismissed" as const } }]));
    const by = async (id: string) => ((await w.getDay("2026-03-04"))!.questions.find((x) => typeof x !== "string" && x.id === id) as any).answeredBy;
    const r = await recentQuestions(w, "2026-03-08", { readOnly: false }, { answerHeld: () => false, unprovable: () => true });
    assert.deepEqual(r.map((x) => [x.id, x.state, !!x.notYet]), [["q_gone", "open", false], ["q_ok", "looks", false], ["q_06", "looks", false], ["q_07", "looks", false], ["q_no", "open", true], ["q7", "answered", false]], "gone item → plain open question");
    assert.equal(await w.markAnswered([{ date: "2026-03-04", questionId: "q_gone", item: { date: T, itemId: "i_kept" } }, { date: "2026-03-04", questionId: "q_no", item: { date: T, itemId: "i_kept" } }], "nightly:2026-03-08"), 1, "a stale mark is replaced; 其实没有 still holds");
    assert.equal((await by("q_gone")).itemId, "i_kept");
    await w.removeDay("2026-03-06");
    assert.equal(await by("q_06"), undefined, "removeDay drops the mark pointing at its items");
    await w.removeDay("2026-03-07"); // a day with answers keeps them, but not its items
    assert.equal(await by("q_07"), undefined, "…also when the removed day keeps the author's answers");
    assert.equal((await by("q_ok")).status, "open");
    assert.equal((await by("q_no"))?.status, "dismissed", "the author's 其实没有 stays");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review r3-1: a purge that removes the item drops the mark", async () => {
  const { dir, p } = await dataDir();
  try {
    await consent(dir, false);
    await writeJsonAtomic(p.traces(T), { date: T, collectedAt: "", sources: [], traces: [{ id: "cc:heron:1", source: "claude-code", projectId: secretId(dir), at: `${T}T09:00:00Z`, text: "x", untrusted: true }] });
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay(dayOf(T, [], [], [{ id: "i_h", text: "heron 发布", kind: "did", sources: ["cc:heron:1"] }]));
    await w.saveDay(dayOf("2026-03-04", [{ id: "q1", date: "2026-03-04", kind: "open", text: "发布了吗？", sources: ["chat:c:0"], answeredBy: { date: T, itemId: "i_h", origin: `nightly:${T}`, status: "open", at: "" } }]));
    const { purgeProject } = await import("../src/core/purge");
    await purgeProject(dir, { id: secretId(dir), label: "quiet-heron" });
    assert.equal(((await w.getDay("2026-03-04"))!.questions[0] as any).answeredBy, undefined);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
