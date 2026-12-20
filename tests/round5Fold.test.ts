import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, recentQuestions, runNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import type { DailyDraft, ParseCall } from "../src/core/dailyReview";
import { MERGE_SYSTEM, applyFolds, mergePrompt, planMerge, type Candidate, type RecentQuestion } from "../src/core/wikiMerge";
import { JsonWikiStore, PENDING_DISMISSED, pendingId, questionId, type DayReview } from "../src/core/wikiStore";

// 35 §1 (WP-M round 5, coordinator 11-26): a 「看起来已经完成了」 question about a 等我处理 and a recent question still
// unanswered about the same thing are asked ONCE — as the 等我处理 one. Fictional data (the p1 coder's ZonedDate todo, 3/10 →
// 3/12), temp folders, a scripted fake model; no network, no real data.
// PROVES: same thing = tonight's 「看起来已有答案」 for the question cites an item that shows the 等我处理 done, or B names the
// question (pendingDone.question) — either way ≥2 shared bigrams (code's check); the question is folded (not listed, not
// marked tonight) and the asked one says so; 关掉 / 还没有 / 不用 (from the question or from the card) answer the folded
// question the same way; undoing the night unfolds it and a re-run folds it again; a purge that removes the 等我处理 question
// lists the folded one again; a question the author already answered is never folded; B's questionPending drops tonight's
// new question about an open 等我处理 (or one added tonight) only with ≥2 shared bigrams.
// DOES NOT PROVE: that the real model fills pendingDone.question / questionPending well (the mem-05 eval does).

const D0 = "2026-03-10", D = "2026-03-12";
const QTEXT = "把所有日期都改成带时区类型的方案，后来定下来了吗？";
const PENDING = "是否把所有日期都改成带时区的类型，作者打算下周再考虑。";
const z = { input_tokens: 0, output_tokens: 0 };
const tr = (id: string, at: string, text: string, extra: Partial<Trace> = {}): Trace => ({ id, source: "assistant", at, text, untrusted: false, meta: { session: "c" }, ...extra });
const secretId = (dir: string) => `proj:${path.join(dir, "code", "quiet-heron")}`;

type Mode = { answered?: boolean; said?: string; question?: string; questionPending?: string };
async function world(mode: Mode, opts: { answeredBefore?: boolean; heron?: boolean; rHeron?: boolean; cut?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "r5fold-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  // heron: tonight's record and the 等我处理 come from a project the author can later purge (consent granted for now)
  // rHeron: the 3/10 question itself rests on that project's record (review S1); cut: two conflicts fill tonight's ≤2 (S3-1)
  if (opts.heron || opts.rHeron) await writeJsonAtomic(path.join(dir, "consent.json"), { [secretId(dir)]: { granted: true, at: "x", label: "quiet-heron", path: secretId(dir).slice(5) } });
  const src = opts.heron ? tr("git:heron:abc1234567", `${D}T10:00:00.000Z`, "commit abc1234: ZonedDate everywhere", { source: "git", projectId: secretId(dir), meta: {} }) : tr("chat:c:1", `${D}T10:00:00.000Z`, "author said: 内部日期都换成 ZonedDate 了");
  const extra = opts.cut ? [tr("chat:c:2", `${D}T11:00:00.000Z`, "author said: 云端改用 Postgres"), tr("chat:c:3", `${D}T12:00:00.000Z`, "author said: 命令名改成 ledgerly")] : [];
  const pendSrc = opts.heron ? "cc:heron:0" : "chat:c:0";
  await writeJsonAtomic(p.traces(D0), { date: D0, collectedAt: "", sources: [], traces: [tr("chat:c:0", `${D0}T18:00:00.000Z`, "author said: 也许应该把所有日期都改成带时区的类型"), ...(opts.heron || opts.rHeron ? [tr("cc:heron:0", `${D0}T18:01:00.000Z`, "author asked: 下周想一下日期类型", { source: "claude-code", projectId: secretId(dir), untrusted: true, meta: { session: "h" } })] : [])] });
  const day: DayTraces = { date: D, collectedAt: "", traces: [src, ...extra], sources: [] };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  const qid = questionId(D0, QTEXT);
  const d0: DayReview = { date: D0, summary: "", created_at: "", items: [], questions: [{ id: qid, date: D0, kind: "open", text: QTEXT, expiresAt: "2026-03-17", sources: [opts.rHeron ? "cc:heron:0" : "chat:c:0"] }],
    answers: opts.answeredBefore ? [{ questionId: qid, question: QTEXT, answer: "还没定", at: `${D0}T21:00:00.000Z` }] : [] };
  await wiki.saveDay(d0);
  await wiki.upsertPage({ title: "tally", type: "project", origin: `nightly:${D0}`, pending: [{ date: D0, text: PENDING, sources: [pendSrc] }],
    ...(opts.cut ? { summary: "云端用 SQLite", summaryProvenance: "inferred" as const, summarySources: ["chat:c:0"], timeline: [{ date: D0, text: "命令名叫 tally", provenance: "inferred" as const, sources: ["chat:c:0"] }] } : {}) }, "t");
  const entry = opts.cut ? (await wiki.getPage("tally"))!.timeline[0]!.id : "";
  const fake: ParseCall = (async ({ label }: { label: string }) => {
    if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items: [{ text: "在 tally 中把内部日期全部换成带时区的 ZonedDate 类型", kind: "did", sources: [src.id] }, ...extra.map((t) => ({ text: t.text.slice(12), kind: "decided", sources: [t.id] }))], entities: [{ title: "tally", type: "project", items: [0] }] }, usage: z };
    const conflicts = opts.cut ? [{ target: "summary", was: "云端用 SQLite", now: "云端改用 Postgres", sources: ["chat:c:2"] }, { target: entry, was: "命令名叫 tally", now: "命令名改成 ledgerly", sources: ["chat:c:3"] }] : [];
    if (label.startsWith("merge")) return { parsed: { pages: [{ slug: "tally", newTitle: "", newType: "project", links: [{ item: 0, change: null }], summaryUpdate: null, conflicts, goal: null, pending: [], pendingDone: [{ text: PENDING, items: [0], question: mode.said ?? "" }], sameAs: "" }],
      question: mode.question ?? "", answered: mode.answered ? [{ question: "Q1", items: [0], kind: "answer" }] : [], questionRepeats: "", questionPending: mode.questionPending ?? "" }, usage: z };
    return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: z };
  }) as any;
  return { dir, p, wiki, fake, qid };
}
const listed = async (w: JsonWikiStore) => (await w.openQuestions(D)).filter((q) => !q.answered);
const answerOf = async (w: JsonWikiStore, qid: string) => (await w.getDay(D0))!.answers.find((a) => a.questionId === qid)?.answer;
const pendingQ = async (w: JsonWikiStore) => (await w.getDay(D))!.questions.find((x) => typeof x !== "string" && x.kind === "pending") as { id: string; text: string };

test("same item as tonight's 「看起来已有答案」: asked once as the 等我处理 question; 关掉 answers the folded one 已完成", async () => {
  const { dir, p, wiki, fake, qid } = await world({ answered: true });
  try {
    assert.equal(await runNight(p, D, { call: fake }), "done");
    const r = (await wiki.getDay(D0))!.questions[0] as any;
    assert.equal(r.foldedInto?.origin, `nightly:${D}`);
    assert.equal(r.answeredBy, undefined, "not marked tonight");
    const pq = await pendingQ(wiki);
    assert.equal(r.foldedInto.questionId, pq.id);
    assert.match(pq.text, /。要关掉吗？（3 月 10 日问过的问题也是这件事，会一起处理）$/);
    assert.ok(!pq.text.includes("定下来了吗"), "review S1: the folded question is never quoted");
    const l = await listed(wiki);
    assert.deepEqual(l.map((q) => q.kind), ["pending"], "only the 等我处理 question is listed");
    assert.deepEqual(l[0]!.foldedFrom, [{ date: D0, questionId: qid, text: QTEXT }], "…showing the folded one as it stands, read from its own day");
    await wiki.answerPendingDone(D, pq.id, true);
    assert.equal(await answerOf(wiki, qid), "已完成");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("B names the question: 还没有 answers the folded one 还没有", async () => {
  const { dir, p, wiki, fake, qid } = await world({ said: "Q1" });
  try {
    await runNight(p, D, { call: fake });
    assert.ok(((await wiki.getDay(D0))!.questions[0] as any).foldedInto);
    await wiki.answerPendingDone(D, (await pendingQ(wiki)).id, false);
    assert.equal(await answerOf(wiki, qid), "还没有");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("from the card: 不用 answers the folded one 已关掉（不用了）; 完成 answers it 已完成", async () => {
  for (const [op, want] of [["dismiss", PENDING_DISMISSED], ["done", "已完成"]] as const) {
    const { dir, p, wiki, fake, qid } = await world({ said: "Q1" });
    try {
      await runNight(p, D, { call: fake });
      // the card answers only a 「看起来已经完成了」 question not yet expired (by the real clock) — keep it current
      const d = (await wiki.getDay(D))!;
      d.questions = d.questions.map((x) => (typeof x !== "string" && x.kind === "pending" ? { ...x, expiresAt: "2999-01-01" } : x));
      await wiki.saveDay(d);
      await wiki.pendingAction("tally", pendingId("tally", PENDING), op);
      assert.equal(await answerOf(wiki, qid), want, op);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
});

test("undoing the night unfolds it (listed again); a re-run folds it again", async () => {
  const { dir, p, wiki, fake } = await world({ said: "Q1" });
  try {
    await runNight(p, D, { call: fake });
    await wiki.retractOrigin(`nightly:${D}`);
    assert.equal(((await wiki.getDay(D0))!.questions[0] as any).foldedInto, undefined);
    assert.ok((await listed(wiki)).some((q) => q.text === QTEXT));
    await runNight(p, D, { call: fake, force: true });
    assert.ok(((await wiki.getDay(D0))!.questions[0] as any).foldedInto, "folded again on the re-run");
    assert.ok(!(await listed(wiki)).some((q) => q.text === QTEXT));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a purge that removes the 等我处理 question lists the folded one again", async () => {
  const { dir, p, wiki, fake } = await world({ said: "Q1" }, { heron: true });
  try {
    await runNight(p, D, { call: fake });
    assert.ok(((await wiki.getDay(D0))!.questions[0] as any).foldedInto);
    assert.ok(!(await listed(wiki)).some((q) => q.text === QTEXT));
    const { purgeProject } = await import("../src/core/purge");
    await purgeProject(dir, { id: secretId(dir), label: "quiet-heron" });
    assert.equal(await pendingQ(wiki), undefined, "the 等我处理 question quoted only purged records");
    assert.ok((await listed(wiki)).some((q) => q.text === QTEXT), "the folded question is listed again");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a question the author already answered is never folded", async () => {
  const { dir, p, wiki, fake } = await world({ said: "Q1" }, { answeredBefore: true });
  try {
    await runNight(p, D, { call: fake });
    assert.equal(((await wiki.getDay(D0))!.questions[0] as any).foldedInto, undefined);
    assert.doesNotMatch((await pendingQ(wiki)).text, /也是这件事/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("recentQuestions / mergePrompt: a folded question is shown to B as asked again, and B can't mark it", async () => {
  const { dir, p, wiki, fake } = await world({ said: "Q1" });
  try {
    await runNight(p, D, { call: fake });
    const rq = await recentQuestions(wiki, "2026-03-13", { readOnly: false }, { held: undefined } as any, "nightly:2026-03-13");
    assert.deepEqual(rq.find((q) => q.text === QTEXT)?.folded, { date: D });
    assert.ok(mergePrompt({ date: "2026-03-13", items: [], entities: [] } as any, [], rq).includes(`${QTEXT} — [asked again with the pending-item question of ${D}]`));
    // the night that folded it judges it as if it were not folded (its fold is taken back before it writes)
    const own = await recentQuestions(wiki, D, { readOnly: false }, { held: undefined } as any, `nightly:${D}`);
    assert.equal(own.find((q) => q.text === QTEXT)?.folded, undefined);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- planMerge (pure)
const T = "2026-03-12";
const traces = new Map([["chat:c:1", tr("chat:c:1", `${T}T10:00:00Z`, "author said: 换成 ZonedDate 了")]]);
const draft = (items: DailyDraft["items"]): DailyDraft => ({ date: T, summary: "", summarySources: [], items, observed: [], entities: [], dropped: [], model: "m" } as unknown as DailyDraft);
const ITEM = { id: "i_z", text: "在 tally 中把内部日期全部换成带时区的 ZonedDate 类型", kind: "did" as const, sources: ["chat:c:1"] };
const cand = (pending: string): Candidate => ({ slug: "tally", title: "tally", type: "project", summary: "", authorOwned: false, entries: [], openPending: [pending], pendingAskable: [{ id: "p_1", text: pending, sources: ["chat:c:0"] }] });
const rq = (over: Partial<RecentQuestion> = {}): RecentQuestion => ({ key: "Q1", date: "2026-03-10", id: "q_1", text: QTEXT, state: "open", shown: true, ...over });
const page = (pendingText: string, said = "") => ({ slug: "tally", newTitle: "", newType: "project" as const, links: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [{ text: pendingText, items: [0], question: said }], sameAs: "" });

test("planMerge: the code's checks on a fold", () => {
  const d = draft([ITEM]);
  const run = (pendingText: string, said: string, recent: RecentQuestion[], answered: { question: string; items: number[]; kind: "answer" }[] = []) =>
    planMerge({ pages: [page(pendingText, said)], question: "", answered, questionRepeats: "", questionPending: "" }, d, [cand(pendingText)], [], traces, `nightly:${T}`, recent);
  assert.deepEqual(run(PENDING, "Q1", [rq()]).folds, [{ date: "2026-03-10", questionId: "q_1", into: questionId(T, "pending:tally:p_1") }]);
  const viaMark = run(PENDING, "", [rq()], [{ question: "Q1", items: [0], kind: "answer" }]);
  assert.equal(viaMark.folds?.length, 1);
  assert.equal(viaMark.answered?.length, 1, "review S3-1: planMerge keeps the mark — only applyFolds (a fold that holds) drops it");
  const fx = applyFolds(viaMark.questions, viaMark.answered!, viaMark.folds!);
  assert.deepEqual(fx.answered, [], "the fold holds: the mark is not written");
  assert.match(fx.questions[0]!.text, /（3 月 10 日问过的问题也是这件事，会一起处理）$/);
  assert.equal(run(PENDING, "Q1", [rq({ notYet: true })]).folds, undefined, "review S3-3: the author said 其实没有 to it");
  assert.equal(run("下周和设计师确认首页配色", "Q1", [rq()]).folds, undefined, "B named it, but they share < 2 bigrams");
  assert.equal(run(PENDING, "Q7", [rq()]).folds, undefined, "a key B was not shown");
  assert.equal(run(PENDING, "Q1", [rq({ shown: false })]).folds, undefined, "a question B was not shown");
  assert.equal(run(PENDING, "Q1", [rq({ state: "answered" })]).folds, undefined, "answered by the author");
  assert.equal(run(PENDING, "Q1", [rq({ folded: { date: "2026-03-11" } })]).folds, undefined, "folded before");
  assert.equal(run(PENDING, "", [rq()]).folds, undefined, "neither the same item nor B's word");
  assert.equal(run(PENDING, "Q1", [rq({ state: "looks", by: { date: "2026-03-11" } })]).folds?.length, 1, "marked on an earlier night, still unanswered");
  const marked = run("下周和设计师确认首页配色", "", [rq({ folded: { date: "2026-03-11" } })], [{ question: "Q1", items: [0], kind: "answer" }]);
  assert.equal(marked.answered, undefined, "a folded question is never marked");
  assert.ok(marked.dropped.some((x) => x.text === "answered Q1"));
});

test("review S3-1 applyFolds: a fold into a question not asked tonight changes nothing — the mark stays, no text changes", () => {
  const into = { id: "q_p", date: T, kind: "pending" as const, text: "要关掉吗？" };
  const other = { id: "q_c", date: T, kind: "conflict" as const, text: "以哪个为准？" };
  const marks = [{ date: "2026-03-10", questionId: "q_1", item: { date: T, itemId: "i_z" } }];
  const folds = [{ date: "2026-03-10", questionId: "q_1", into: "q_p" }];
  const cut = applyFolds([other], marks, folds);
  assert.deepEqual([cut.questions, cut.answered, cut.folds], [[other], marks, []]);
  const held = applyFolds([other, into], marks, folds);
  assert.deepEqual([held.questions[0], held.answered, held.folds], [other, [], folds]);
  assert.equal(held.questions[1]!.text, "要关掉吗？（3 月 10 日问过的问题也是这件事，会一起处理）");
});

test("planMerge: B's questionPending drops tonight's question only for a real 等我处理 with ≥2 shared bigrams", () => {
  const d = draft([ITEM]);
  const ask = (question: string, questionPending: string, pending: { text: string; sources: string[] }[] = []) =>
    planMerge({ pages: [{ ...page(PENDING), pendingDone: [], pending, links: [{ item: 0, change: null }] }], question, answered: [], questionRepeats: "", questionPending }, d, [cand(PENDING)], [], traces, `nightly:${T}`, []);
  const same = ask(QTEXT, PENDING);
  assert.deepEqual(same.questions, []);
  assert.ok(same.dropped.some((x) => x.why === `same as pending ${PENDING}`));
  const added = "决定 changelog 里怎么写 ZonedDate";
  assert.deepEqual(ask("changelog 里 ZonedDate 的说明写好了吗？", added, [{ text: added, sources: ["chat:c:1"] }]).questions, [], "one added tonight");
  assert.equal(ask(QTEXT, "没有这条待办").questions.length, 1, "not an open or new 等我处理");
  assert.equal(ask("周末去爬山了吗？", PENDING).questions.length, 1, "< 2 shared bigrams");
  assert.equal(ask(QTEXT, "").questions.length, 1);
});

// 35 §3 (coordinator 11-26, option a): B is told an answer may use other words (an example unlike the personas'), and that
// a calendar event is only a plan; the code's checks on an answer are unchanged — a calendar-only item never counts (calendar
// records are untrusted, so not the author's words), an item in the author's words does (no word overlap needed).
// Does not prove what a real model marks (the mem-05 eval counts wrong marks).
test("B's prompt: indirect answers, calendar is a plan; code: a calendar-only item is still no answer", () => {
  assert.match(MERGE_SYSTEM, /An answer may use other words than the question: it asked whether the author found a way to deal with a long commute after moving; an item says the author now works from home three days a week — that answers it \(kind "answer"\)\./);
  assert.match(MERGE_SYSTEM, /A calendar event is only a plan, never a result: an item that rests on a calendar event alone does not show something happened\./);
  const cal: Trace = { id: "cal:1", source: "calendar", at: `${T}T09:00:00Z`, text: "09:00–12:00 买工具和分地 (个人)", untrusted: true };
  const tx = new Map([...traces, ["cal:1", cal]]);
  const q = rq({ text: "菜园的工具买好了吗？" });
  const mark = (it: DailyDraft["items"][number]) => planMerge({ pages: [], question: "", answered: [{ question: "Q1", items: [0], kind: "answer" }], questionRepeats: "", questionPending: "" }, draft([it]), [], [], tx, `nightly:${T}`, [q]).answered;
  assert.equal(mark({ id: "i_cal", text: "买工具和分地", kind: "did", sources: ["cal:1"] }), undefined, "calendar alone");
  assert.equal(mark({ id: "i_far", text: "改成每周三天在家办公", kind: "decided", sources: ["chat:c:1"] })?.length, 1, "other words, the author's own: accepted as before");
});

test("review S1: the folded question's words never reach the asked one, its answer, or what A is sent; purged, it is gone", async () => {
  const { dir, p, wiki, fake, qid } = await world({ said: "Q1" }, { rHeron: true });
  try {
    await runNight(p, D, { call: fake });
    assert.ok(((await wiki.getDay(D0))!.questions[0] as any).foldedInto, "folded (the 3/10 question rests on quiet-heron's record)");
    const pq = await pendingQ(wiki);
    assert.ok((await listed(wiki))[0]!.foldedFrom?.[0]?.text === QTEXT, "shown live while it is there");
    const { purgeProject } = await import("../src/core/purge");
    await purgeProject(dir, { id: secretId(dir), label: "quiet-heron" });
    assert.equal((await wiki.getDay(D0))!.questions.length, 0, "the purge removed the 3/10 question");
    assert.ok(!(await pendingQ(wiki)).text.includes("定下来了吗"));
    assert.equal((await listed(wiki))[0]!.foldedFrom, undefined, "…and the listing no longer shows it");
    await wiki.answerPendingDone(D, pq.id, true);
    const { answerSource } = await import("../src/core/traces");
    const sent = await answerSource(path.join(dir, "wiki", "days")).collect(new Date().toLocaleDateString("sv-SE"));
    assert.equal(sent.traces.length, 1, "the answer is a record for A");
    assert.ok(!sent.traces[0]!.text.includes("定下来了吗") && !JSON.stringify(sent.traces[0]).includes("cc:heron"), "…with none of the folded question's words or sources");
    void qid;
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review S3-1: a fold into a 等我处理 question cut by tonight's ≤2 is not made — the mark is written, no text says so", async () => {
  const { dir, p, wiki, fake } = await world({ answered: true }, { cut: true });
  try {
    await runNight(p, D, { call: fake });
    const qs = (await wiki.getDay(D))!.questions as { kind: string; text: string }[];
    assert.deepEqual(qs.map((q) => q.kind), ["conflict", "conflict"], "the two conflicts fill the ≤2");
    const r = (await wiki.getDay(D0))!.questions[0] as any;
    assert.equal(r.foldedInto, undefined);
    assert.equal(r.answeredBy?.status, "open", "tonight's 「看起来已有答案」 is kept");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- 35 review S2 (coordinator 11-26): a mark rests on a source that SAYS the result — a code record or the author's words
const S2 = new Map<string, Trace>([
  ["cc:s:a0", tr("cc:s:a0", `${T}T15:00:00Z`, "author asked: changelog 里写清楚 ZonedDate", { source: "claude-code", untrusted: true })],
  ["cc:s:r0", tr("cc:s:r0", `${T}T15:01:00Z`, "Claude said: changelog 已更新，写清了 ZonedDate", { source: "claude-code", untrusted: true })],
  ["git:t:1", tr("git:t:1", `${T}T15:02:00Z`, "commit 1a2b3c4: docs: changelog for ZonedDate", { source: "git" })],
  ["chat:s:1", tr("chat:s:1", `${T}T16:00:00Z`, "author said: changelog 写好了，ZonedDate 也写了")],
  ["chat:s:2", tr("chat:s:2", `${T}T16:01:00Z`, "assistant replied: 好的，changelog 已经更新")],
]);
const CQ = "changelog 里 ZonedDate 的说明写好了吗？";
const CPEND = "changelog 里写清楚 ZonedDate 的变化";
function s2(sources: string[]) {
  const it = { id: "i_c", text: "changelog 已更新：写清了 ZonedDate 的变化（不再用 naive 日期）", kind: "did" as const, sources };
  const d = draft([it]);
  const c = cand(CPEND);
  const r = (k: "answer" | "moot") => planMerge({ pages: [], question: "", answered: [{ question: "Q1", items: [0], kind: k }], questionRepeats: "", questionPending: "" }, d, [], [], S2, `nightly:${T}`, [rq({ text: k === "moot" ? "还打算用 naive 日期吗？" : CQ })]).answered?.length ?? 0;
  const done = planMerge({ pages: [page(CPEND)], question: "", answered: [], questionRepeats: "", questionPending: "" }, d, [c], [], S2, `nightly:${T}`, []).pendingDone?.length ?? 0;
  const fold = planMerge({ pages: [page(CPEND)], question: "", answered: [{ question: "Q1", items: [0], kind: "answer" }], questionRepeats: "", questionPending: "" }, d, [c], [], S2, `nightly:${T}`, [rq({ text: CQ })]).folds?.length ?? 0;
  return { answer: r("answer"), moot: r("moot"), done, fold };
}
test("review S2: the author's request + Claude's 「已更新」 marks nothing — not answer, moot, looksDone, nor a fold (a)", () => {
  assert.deepEqual(s2(["cc:s:a0", "cc:s:r0"]), { answer: 0, moot: 0, done: 0, fold: 0 });
  assert.deepEqual(s2(["cc:s:a0", "cc:s:r0", "chat:s:2"]), { answer: 0, moot: 0, done: 0, fold: 0 }, "nor Gohan's assistant saying so");
});
test("review S2: the same item with a commit marks all four", () => {
  assert.deepEqual(s2(["cc:s:a0", "cc:s:r0", "git:t:1"]), { answer: 1, moot: 1, done: 1, fold: 1 });
});
test("review S2: the same item with the author's own words saying it marks all four", () => {
  assert.deepEqual(s2(["cc:s:a0", "cc:s:r0", "chat:s:1"]), { answer: 1, moot: 1, done: 1, fold: 1 });
});

// ---- 35 re-review S3 (coordinator 11-26)
test("re-review S3-1: an expired folded question is not shown under the 等我处理 question", async () => {
  const { dir, p, wiki, fake } = await world({ said: "Q1" });
  try {
    await runNight(p, D, { call: fake });
    const at = async (today: string) => (await wiki.openQuestions(today)).find((q) => q.kind === "pending")?.foldedFrom;
    assert.equal((await at("2026-03-17"))?.length, 1, "its last day (expiresAt 3/17)");
    assert.equal(await at("2026-03-18"), undefined, "expired: the 等我处理 question (to 3/19) is listed without it");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test("re-review S3-2 / S3-3: a tainted bookmark is no result; Gohan's task record only for a merged change task", () => {
  const add = (t: Trace) => S2.set(t.id, t);
  add(tr("mark:t", `${T}T17:00:00Z`, "author bookmarked: changelog 写好了", { source: "mark", untrusted: true }));
  add(tr("mark:ok", `${T}T17:01:00Z`, "author bookmarked: changelog 写好了", { source: "mark" }));
  add(tr("agent:q1", `${T}T17:02:00Z`, "Gohan 派给 Claude Code 的提问任务「changelog 写好了吗」完成", { source: "agent" }));
  add(tr("agent:c1", `${T}T17:03:00Z`, "Gohan 派给 Claude Code 的修改任务「changelog 写清楚 ZonedDate」完成，修改还没合并", { source: "agent" }));
  add(tr("agent:c2", `${T}T17:04:00Z`, "Gohan 派给 Claude Code 的修改任务「changelog 写清楚 ZonedDate，修改已合并」完成，没有改动", { source: "agent" }));
  add(tr("agent:c3", `${T}T17:05:00Z`, "Gohan 派给 Codex 的修改任务「changelog 写清楚 ZonedDate」完成，修改已合并", { source: "agent" }));
  const none = { answer: 0, moot: 0, done: 0, fold: 0 }, all = { answer: 1, moot: 1, done: 1, fold: 1 };
  assert.deepEqual(s2(["cc:s:a0", "mark:t"]), none, "a bookmark from a tainted session");
  assert.deepEqual(s2(["cc:s:a0", "mark:ok"]), all, "the author's own bookmark");
  assert.deepEqual(s2(["cc:s:a0", "agent:q1"]), none, "a question task's 完成");
  assert.deepEqual(s2(["cc:s:a0", "agent:c1"]), none, "a change not merged");
  assert.deepEqual(s2(["cc:s:a0", "agent:c2"]), none, "「修改已合并」 inside the task's own words");
  assert.deepEqual(s2(["cc:s:a0", "agent:c3"]), all, "a merged change");
});
