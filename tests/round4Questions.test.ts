import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Trace } from "../src/core/traces";
import type { DailyDraft } from "../src/core/dailyReview";
import { differentOrdinals, mergePrompt, ordinalValue, planMerge, premiseGone, type RecentQuestion } from "../src/core/wikiMerge";
import { recentQuestions } from "../src/core/nightly";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

// 34 §1–§2a (WP-M round 4): a question whose premise is gone is not asked again, and a reworded repeat B recognises is
// not asked. Fictional data (the p2 job seeker's Pinecrest application), a temp folder; no model, no network, no real data.
// PROVES: B's 「moot」 becomes a mark (kind "moot") only through the 「answered」 checks plus code's own reading of the item
// — a withdraw / cancel / give-up / change-of-plan word and something the question is about; ordinary progress marked
// moot is refused; the mark is stored as a pointer with kind "moot", shown to B as "looks no longer needed", dismissed like
// any mark; B's questionRepeats drops the question only when the key is a recent question B was shown.
// DOES NOT PROVE: that the real model proposes good moot marks or names repeats (the mem-04 eval does); the word list is
// Chinese / English only.

const T = "2026-04-16";
const tr = (id: string, text: string, untrusted = false): Trace => ({ id, source: "assistant", at: `${T}T10:00:00Z`, text, untrusted, meta: { session: "c" } });
const traces = new Map([tr("chat:c:1", "author said: 我把 Pinecrest 的申请撤回了"), tr("chat:c:2", "author said: Pinecrest 二面准备好了"), tr("chat:c:3", "Claude said: 已撤回 Pinecrest 申请", true)].map((t) => [t.id, t]));
const draft = (items: DailyDraft["items"]): DailyDraft => ({ date: T, summary: "", summarySources: [], items, observed: [], entities: [], dropped: [], model: "m" } as unknown as DailyDraft);
const item = (id: string, kind: DailyDraft["items"][number]["kind"], src: string, text: string) => ({ id, text, kind, sources: [src] });
const rq = (key: string, over: Partial<RecentQuestion> = {}): RecentQuestion => ({ key, date: "2026-04-15", id: `q_${key}`, text: "Pinecrest 二面的结果有消息了吗？", state: "open", shown: true, ...over });
type A = { question: string; items: number[]; kind?: "answer" | "moot" };
const raw = (answered: A[], question = "", questionRepeats = "") => ({ pages: [], question, answered, questionRepeats });

test("planMerge: B's 「moot」 on the withdrawn application becomes a moot mark", () => {
  const d = draft([item("i_wd", "decided", "chat:c:1", "作者撤回了 Pinecrest 的申请")]);
  const plan = planMerge(raw([{ question: "Q1", items: [0], kind: "moot" }]), d, [], [], traces, `nightly:${T}`, [rq("Q1")]);
  assert.deepEqual(plan.answered, [{ date: "2026-04-15", questionId: "q_Q1", item: { date: T, itemId: "i_wd" }, kind: "moot" }]);
});

test("planMerge: ordinary progress marked 「moot」 is refused (coordinator 11-26 counter-example); as an answer it is unchanged", () => {
  const d = draft([item("i_prep", "did", "chat:c:2", "Pinecrest 二面准备好了")]);
  const moot = planMerge(raw([{ question: "Q1", items: [0], kind: "moot" }]), d, [], [], traces, `nightly:${T}`, [rq("Q1")]);
  assert.equal(moot.answered, undefined, "no premise-gone word: stays open");
  assert.ok(moot.dropped.some((x) => x.text === "answered Q1" && /premise is gone/.test(x.why)));
  // the other checks of 「answered」 apply to moot too: only others' words (Claude said) never count
  const others = planMerge(raw([{ question: "Q1", items: [0], kind: "moot" }]), draft([item("i_c", "did", "chat:c:3", "已撤回 Pinecrest 申请")]), [], [], traces, `nightly:${T}`, [rq("Q1")]);
  assert.equal(others.answered, undefined);
  // a premise word about something else (nothing the question is about) is refused
  const elsewhere = planMerge(raw([{ question: "Q1", items: [0], kind: "moot" }]), draft([item("i_x", "decided", "chat:c:1", "取消了周末的聚餐")]), [], [], traces, `nightly:${T}`, [rq("Q1")]);
  assert.equal(elsewhere.answered, undefined);
  // kind left out = the round-3 「answered」 (old fixtures)
  const ans = planMerge(raw([{ question: "Q1", items: [0] }]), d, [], [], traces, `nightly:${T}`, [rq("Q1")]);
  assert.deepEqual(ans.answered?.map((a) => a.kind), [undefined]);
});

test("premiseGone: the word and the subject both needed", () => {
  assert.equal(premiseGone("作者撤回了 Pinecrest 的申请", "Pinecrest 二面的结果有消息了吗？"), true);
  assert.equal(premiseGone("作者决定不跑半马了，6 月只跑 10 公里", "6 月半马报名了吗？"), true);
  assert.equal(premiseGone("Pinecrest 二面准备好了", "Pinecrest 二面的结果有消息了吗？"), false);
  assert.equal(premiseGone("取消了周末的聚餐", "Pinecrest 二面的结果有消息了吗？"), false);
});

test("mergePrompt: a moot mark is shown to B as 「looks no longer needed」", () => {
  const p = mergePrompt(draft([]), [], [rq("Q1", { state: "looks", by: { date: T, kind: "moot", text: "WD-WORDS" } }), rq("Q2", { text: "OTHER", state: "looks", by: { date: T, text: "ANS-WORDS" } })]);
  assert.ok(p.includes("— looks no longer needed on 2026-04-16: WD-WORDS"));
  assert.ok(p.includes("OTHER — looks answered on 2026-04-16: ANS-WORDS"));
});

test("planMerge: B's questionRepeats drops the new question only when the key is a recent question it was shown", () => {
  const d = draft([item("i", "did", "chat:c:1", "x")]);
  const recent = [rq("Q1", { text: "现在用的是哪个跑步计划？" }), rq("Q2", { text: "HIDDEN", shown: false }), rq("Q3", { text: "答过的", state: "answered" })];
  const ask = (key: string) => planMerge(raw([], "最近跟的训练计划是哪一个？", key), d, [], [], traces, `nightly:${T}`, recent);
  assert.deepEqual(ask("Q1").questions, [], "B says it is Q1 (bigram Jaccard is low)");
  assert.ok(ask("Q1").dropped.some((x) => x.why === "repeat of the question of 2026-04-15 (B said so)"));
  assert.deepEqual(ask("Q3").questions, [], "an answered recent question counts");
  assert.equal(ask("Q2").questions.length, 1, "a key B was never shown is not believed");
  assert.equal(ask("Q9").questions.length, 1, "an unknown key");
  assert.equal(ask("").questions.length, 1);
  assert.equal(ask(" Q1 ").questions.length, 0, "trimmed");
});

test("store: a moot mark is stored with kind moot, a pointer, never an answer; 其实还要问 dismisses it for good", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "r4q-"));
  try {
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    const day: DayReview = { date: "2026-04-15", summary: "", items: [], questions: [{ id: "q1", date: "2026-04-15", kind: "open", text: "Pinecrest 二面的结果有消息了吗？", sources: ["chat:c:0"] }], answers: [], created_at: "" };
    await w.saveDay(day);
    assert.equal(await w.markAnswered([{ date: "2026-04-15", questionId: "q1", item: { date: T, itemId: "i_wd" }, kind: "moot" }], `nightly:${T}`), 1);
    const q = async () => (await w.getDay("2026-04-15"))!.questions.find((x) => typeof x !== "string" && x.id === "q1") as any;
    assert.deepEqual([(await q()).answeredBy.kind, (await q()).answeredBy.itemId, (await q()).answeredBy.status], ["moot", "i_wd", "open"]);
    assert.equal((await w.getDay("2026-04-15"))!.answers.length, 0, "never an answer");
    // B is told on a later night: the mark is moot, with the item's words when they may be sent
    await w.saveDay({ date: T, summary: "", created_at: "", questions: [], answers: [], items: [{ id: "i_wd", text: "作者撤回了 Pinecrest 的申请", kind: "decided", sources: ["chat:c:1"] }] });
    const r = await recentQuestions(w, "2026-04-17", { readOnly: false }, {});
    assert.deepEqual(r.map((x) => [x.state, x.by]), [["looks", { date: T, kind: "moot", text: "作者撤回了 Pinecrest 的申请" }]]);
    await w.dismissAnswered("2026-04-15", "q1");
    assert.equal((await q()).answeredBy.status, "dismissed");
    assert.equal(await w.markAnswered([{ date: "2026-04-15", questionId: "q1", item: { date: "2026-04-17", itemId: "i_2" }, kind: "moot" }], "nightly:2026-04-17"), 0, "never marked again");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("coordinator 11-26: the 0.6 fallback leaves questions about a different stage (一面 / 二面) alone; same stage reworded is still stopped", () => {
  const d = draft([item("i", "did", "chat:c:1", "x")]);
  const ask = (earlier: string, q: string, key = "") => planMerge(raw([], q, key), d, [], [], traces, `nightly:${T}`, [rq("Q1", { text: earlier })]).questions.map((x) => x.text);
  // mem-01 after2 p2 (P163, Jaccard 0.69, labelled different)
  assert.deepEqual(ask("Harbor Studio 一面之后有收到二面的消息吗？", "Harbor Studio 二面之后有收到下一步的消息吗？"), ["Harbor Studio 二面之后有收到下一步的消息吗？"]);
  // the same ordinal, reworded (p2 r2 / baseline 4/6 → 4/8, 0.75): still a repeat
  assert.deepEqual(ask("作品集第二个案例的研究过程补上了吗？", "作品集第二个案例的研究过程和草图补上了吗？"), []);
  assert.equal(differentOrdinals("第 2 版简历发出去了吗？", "第二版简历已经发出去了吗？"), false, "digits and Chinese numerals are the same ordinal");
  assert.equal(differentOrdinals("第一轮面试过了吗？", "第二轮面试过了吗？"), true);
  assert.equal(differentOrdinals("第12版简历发了吗？", "第十二版简历发了吗？"), false, "review S3-3: by value — 12 = 十二");
  assert.equal(differentOrdinals("第12版简历发了吗？", "第二十一版简历发了吗？"), true);
  assert.deepEqual(["12", "十二", "两", "十", "二十", "二十三"].map(ordinalValue), [12, 12, 2, 10, 20, 23]);
  assert.equal(differentOrdinals("3 月 6 日截止前交了吗？", "3 月 9 日交了吗？"), false, "dates are not ordinals");
  // B naming it is not touched by the ordinal rule
  assert.deepEqual(ask("Harbor Studio 一面之后有收到二面的消息吗？", "Harbor Studio 二面之后有收到下一步的消息吗？", "Q1"), []);
});

test("coordinator 11-26: 「不再」 counts only with an action — 「不再紧张」 is no premise gone, 「不再申请」 is", () => {
  assert.equal(premiseGone("Pinecrest 二面准备好了，不再紧张", "Pinecrest 二面的结果有消息了吗？"), false);
  assert.equal(premiseGone("作者决定不再申请 Pinecrest", "Pinecrest 二面的结果有消息了吗？"), true);
  assert.equal(premiseGone("作者不再考虑 Pinecrest 了", "Pinecrest 二面的结果有消息了吗？"), true);
});
