import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays, closeAllowed, dormantProposals, feltVerbatim, personNames, planPatterns, reserve, settle, weekDays, weekItems, weekOf, weeklyDecision, weeklyPrompt,
  CLOSE_DISMISS_COOLDOWN_DAYS, DORMANT_DAYS, MAX_PATTERNS, MAX_WEEKLY_ATTEMPTS, REJECT_COOLDOWN_DAYS,
  type PlanCtx, type RejectedPattern, type StoryWithClose, type WeekItem, type WeeklyRaw,
} from "../src/core/weeklyPatterns";
import type { DayReview } from "../src/core/wikiStore";

// WP-M step 3 (docs/gohan/30 §2.4, §3, §4 rules 6–12). Proves: the week arithmetic, what code keeps of call D's proposal
// (evidence span, feelings only from verbatim felt items, red lines, no person names, causes only inside the author's
// quotes, rejected patterns and their cooldown, the cap), the per-week budget, and the 21-day dormant / 30-day cooldown
// timers over 6–8 weeks of dates. Does NOT prove: anything about a real model's patterns (no model is called), nor the
// wiring into the nightly (not built yet — waits for window A's fix).

test("weeks: ISO numbering, Monday–Sunday, year edges", () => {
  assert.equal(weekOf("2026-11-24"), "2026-W48");
  assert.equal(weekOf("2026-11-23"), "2026-W48"); // Monday
  assert.equal(weekOf("2026-11-29"), "2026-W48"); // Sunday
  assert.equal(weekOf("2026-11-30"), "2026-W49");
  assert.equal(weekOf("2027-01-01"), "2026-W53"); // a Friday in the last ISO week of 2026
  assert.equal(weekOf("2027-01-04"), "2027-W01");
  assert.deepEqual(weekDays("2026-W48"), ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]);
  for (const d of ["2026-03-29", "2026-10-25", "2027-01-03", "2026-06-15"]) assert.ok(weekDays(weekOf(d)).includes(d), d); // DST edges too
});

const day = (date: string, items: [string, DayReview["items"][number]["kind"], string, string[]][]): DayReview =>
  ({ date, summary: "", items: items.map(([id, kind, text, sources]) => ({ id, kind, text, sources })), questions: [], answers: [], created_at: "" });
const DAYS = [
  day("2026-04-06", [["i_a", "did", "Pinecrest 一面", ["c1"]], ["i_b", "felt", "作者说「面完特别累」", ["c2"]]]),
  day("2026-04-08", [["i_c", "decided", "不再投代理公司", ["c3"]]]),
  day("2026-04-10", [["i_d", "felt", "作者说「累得不想说话」", ["c4"]], ["i_e", "learned", "面试官希望看到决策过程", ["c5"]], ["i_x", "did", "关掉的项目里的事", ["proj-off"]]]),
  day("2026-04-12", [["i_f", "felt", "作者说「很开心」", ["c6"]]]), // Sunday of W15
  day("2026-04-13", [["i_g", "did", "下一周的事", ["c7"]]]),
];
const SRC: Record<string, string> = {
  c1: "author said: Pinecrest 一面结束了", c2: "author said: 面完特别累，有点怀疑自己", c3: "author said: 我决定不再投代理公司了",
  c4: "author said: 回来又是累得不想说话", c5: "author said: 王老师说希望多看到我是怎么做决定的", c6: "author said: 今天还行", c7: "x", "proj-off": "secret",
};
const verb = (i: WeekItem) => feltVerbatim(i.text, i.sources.map((s) => SRC[s] ?? ""));
const ITEMS = weekItems(DAYS, "2026-W15", (i) => !i.sources.includes("proj-off"), verb);
const ctx = (o: Partial<PlanCtx> = {}): PlanCtx => ({ week: "2026-W15", today: "2026-04-12", items: ITEMS, sourceTexts: (s) => SRC[s], rejected: [], ...o });
const raw = (...ps: Partial<WeeklyRaw["patterns"][number]>[]): WeeklyRaw => ({ patterns: ps.map((p) => ({ kind: "other", text: "", evidence: [], counter: [], question: "", ...p })) });

test("week items: only this week, only what `allowed` clears; felt items carry the verbatim check", () => {
  assert.deepEqual(ITEMS.map((i) => i.id), ["i_a", "i_b", "i_c", "i_d", "i_e", "i_f"]); // i_x (memory off) and i_g (next week) left out
  assert.equal(ITEMS.find((i) => i.id === "i_b")!.verbatim, true);
  assert.equal(ITEMS.find((i) => i.id === "i_f")!.verbatim, false); // 「很开心」 is not what the record says
  const prompt = weeklyPrompt("2026-W15", ITEMS, ["找到产品设计的工作"]);
  assert.match(prompt, /\[i_b\] \(felt\)/);
  assert.doesNotMatch(prompt, /关掉的项目|secret|下一周/);
});

test("rule 9: evidence must be real, cleared, ≥2 items on ≥2 days", () => {
  const r = planPatterns(raw(
    { text: "一天之内的事", evidence: ["i_a", "i_b"] },
    { text: "引用了没给的条目", evidence: ["i_a", "i_x"] },
    { text: "你两次面试后都说累", kind: "recurring-feeling", evidence: ["i_b", "i_d"] },
  ), ctx());
  assert.deepEqual(r.patterns.map((p) => p.text), ["你两次面试后都说累"]);
  assert.deepEqual(r.dropped.map((d) => d.why), ["evidence must span ≥2 items on ≥2 days", "cites items D was not shown: 1"]);
  assert.equal(r.patterns[0]!.origin, "weekly:2026-W15");
  assert.equal(r.patterns[0]!.provenance, "inferred");
});

test("rule 11: feelings only from verbatim felt items; red lines and person names on EVERY kind", () => {
  const r = planPatterns(raw(
    { kind: "recurring-feeling", text: "你几次说到情绪", evidence: ["i_b", "i_f"] }, // i_f not verbatim
    { kind: "recurring-feeling", text: "你几次说到累", evidence: ["i_b", "i_e"] }, // i_e is not felt
    { kind: "other", text: "你可能有焦虑症", evidence: ["i_b", "i_d"] }, // red line, under "other"
    { kind: "recurring-feedback", text: "王老师和另一位都提到过程", evidence: ["i_a", "i_e"] }, // a name from the evidence
    { kind: "recurring-feedback", text: "两位面试官都提到要看到过程", evidence: ["i_a", "i_e"] },
  ), ctx());
  assert.deepEqual(r.patterns.map((p) => p.text), ["两位面试官都提到要看到过程"]);
  assert.deepEqual(r.dropped.map((d) => d.why), [
    "a feeling pattern rests only on the author's verbatim felt items", "a feeling pattern rests only on the author's verbatim felt items",
    "red line: 焦虑症", "names a person (P1: general words only)",
  ]);
});

test("rule 12: a cause only inside a quote of the author's own words, and the quote must be in a cited record", () => {
  const r = planPatterns(raw(
    { text: "你因为面试太多所以很累", evidence: ["i_b", "i_d"] },
    { text: "你说「累得不想说话」", evidence: ["i_b", "i_d"] },
    { text: "你说「因为面试太多」", evidence: ["i_a", "i_d"] }, // quote not in any cited record
  ), ctx());
  assert.deepEqual(r.patterns.map((p) => p.text), ["你说「累得不想说话」"]);
  assert.deepEqual(r.dropped.map((d) => d.why), ["cause not quoted from the author's own words", "quote not found in the cited records"]);
});

test("rule 10: rejected patterns never return (any age); within 30 days not even on shared evidence of the same kind; cap 3", () => {
  const rej = (text: string, ev: [string, string][], at: string, kind: RejectedPattern["kind"] = "other"): RejectedPattern => ({ id: "r", kind, text, evidence: ev.map(([date, itemId]) => ({ date, itemId })), rejectedAt: at });
  const old = rej("你两次面试后都说很累", [["2026-02-01", "i_old1"], ["2026-02-03", "i_old2"]], "2026-02-05T10:00:00Z"); // months ago, other evidence
  const recent = rej("面试的节奏", [["2026-04-06", "i_a"], ["2026-03-30", "i_z1"], ["2026-03-31", "i_z2"]], "2026-04-01T10:00:00Z", "recurring-stuck");
  const r = planPatterns(raw(
    { text: "你两次面试后都说很累。", evidence: ["i_b", "i_d"] }, // same words as the old rejection
    { kind: "recurring-stuck", text: "面试准备总是来不及", evidence: ["i_a", "i_c"] }, // shares i_a with a rejection 11 days ago
    { kind: "quiet-decision", text: "不再投代理公司之后，只剩产品公司", evidence: ["i_a", "i_c"] }, // other kind: allowed
  ), ctx({ rejected: [old, recent] }));
  assert.deepEqual(r.patterns.map((p) => p.kind), ["quiet-decision"]);
  // after the cooldown the same evidence may be used again for that kind
  const later = planPatterns(raw({ kind: "recurring-stuck", text: "面试准备总是来不及", evidence: ["i_a", "i_c"] }), ctx({ rejected: [recent], today: addDays("2026-04-01", REJECT_COOLDOWN_DAYS) }));
  assert.equal(later.patterns.length, 1);
  // cap
  const many = planPatterns(raw(
    { text: "甲甲甲甲", evidence: ["i_a", "i_c"] }, { text: "乙乙乙乙", evidence: ["i_a", "i_d"] }, { text: "丙丙丙丙", evidence: ["i_c", "i_d"] }, { text: "丁丁丁丁", evidence: ["i_c", "i_e"] },
  ), ctx());
  assert.equal(many.patterns.length, MAX_PATTERNS);
  assert.equal(many.dropped.at(-1)!.why, `over ${MAX_PATTERNS} patterns`);
  assert.equal(planPatterns(raw(), ctx()).patterns.length, 0); // an empty week is fine
});

test("person names: common forms are caught; ordinary words are not", () => {
  const n = personNames(["王老师说希望多看到过程", "Dr. Patel asked about metrics", "Sam said the portfolio is thin", "小李说要加班", "这位老师很好", "两位面试官"]);
  for (const x of ["王老师", "Patel", "Sam", "小李"]) assert.ok(n.includes(x), x);
  assert.ok(!n.some((x) => x.startsWith("这")));
});

test("budget: reserve BEFORE the request; a crash leaves an attempt counted; never more than 2; done / empty / undone stop", () => {
  assert.equal(weeklyDecision(null).send, true);
  let rec = reserve(null, "2026-W15", "r1", "m", "2026-04-12T23:00:00Z");
  assert.deepEqual([rec.status, rec.attempts], ["reserved", 1]);
  assert.equal(weeklyDecision(rec).send, true); // crashed mid-request: one more try is allowed
  rec = reserve(rec, "2026-W15", "r2", "m", "2026-04-13T23:00:00Z");
  assert.equal(rec.attempts, MAX_WEEKLY_ATTEMPTS);
  assert.deepEqual(weeklyDecision(rec), { send: false, why: "2 attempts used" });
  assert.equal(weeklyDecision(settle(reserve(null, "w", "r", "m", "t"), { patterns: [] })).why, "already empty");
  assert.equal(weeklyDecision(settle(reserve(null, "w", "r", "m", "t"), { error: "x" })).send, true);
  assert.equal(weeklyDecision({ ...rec, status: "undone", attempts: 1 }).send, false);
});

// ---- 6–8 weeks of dates, built by code (30 §5 item 7): the timers, no model

const story = (slug: string, beatDates: string[], extra: Partial<StoryWithClose> = {}): StoryWithClose => ({
  slug, title: slug, type: "story", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: `${beatDates[0] ?? "2026-03-01"}T10:00:00Z`, updated_at: "",
  status: "active", beats: beatDates.map((date, i) => ({ id: `b${i}`, date, itemId: `i${i}`, text: "", sources: [], provenance: "inferred" as const })), ...extra,
});

test("dormant: proposed exactly at 21 days without a step, over a 7-week run; not for done stories or with one already open", () => {
  const start = "2026-03-02";
  const s = story("求职", [start, addDays(start, 5), addDays(start, 10)]); // last beat 03-12
  const firstDay = Array.from({ length: 49 }, (_, i) => addDays(start, i)).find((d) => dormantProposals([s], d).length);
  assert.equal(firstDay, addDays("2026-03-12", DORMANT_DAYS));
  assert.equal(dormantProposals([s], addDays("2026-03-12", DORMANT_DAYS - 1)).length, 0);
  const p = dormantProposals([s], firstDay!)[0]!;
  assert.equal(p.proposal.kind, "dormant");
  assert.equal(p.proposal.reason, "21 天没有新进展");
  assert.equal(dormantProposals([{ ...s, status: "done" }], "2026-05-01").length, 0);
  assert.equal(dormantProposals([{ ...s, closeProposal: { ...p.proposal } }], "2026-05-01").length, 0);
  // a deleted (author-removed) beat does not count as progress
  const withDeleted = story("x", ["2026-03-12"], {});
  withDeleted.beats!.push({ id: "bd", date: "2026-04-01", itemId: "id", text: "", sources: [], provenance: "inferred", deleted: true });
  assert.equal(dormantProposals([withDeleted], addDays("2026-03-12", DORMANT_DAYS)).length, 1);
});

test("cooldown: a dismissed proposal of a kind is not raised again for 30 days, then may be (8-week run)", () => {
  const dismissedAt = "2026-04-02";
  const s = story("基金", ["2026-03-01"], { closeProposal: { kind: "dormant", reason: "", items: [], proposedAt: "2026-03-30", status: "dismissed", origin: "nightly:2026-03-30", closedAt: dismissedAt } });
  const days = Array.from({ length: 56 }, (_, i) => addDays("2026-03-30", i));
  const again = days.find((d) => dormantProposals([s], d).length);
  assert.equal(again, addDays(dismissedAt, CLOSE_DISMISS_COOLDOWN_DAYS));
  assert.equal(closeAllowed(s, "dormant", addDays(dismissedAt, CLOSE_DISMISS_COOLDOWN_DAYS - 1)), false);
  assert.equal(closeAllowed(s, "reached", addDays(dismissedAt, 1)), true); // another kind is not blocked
  assert.equal(closeAllowed({ ...s, status: "done" }, "reached", "2026-06-01"), false);
  // an older dismissal in the history counts too
  const h = story("y", ["2026-03-01"], { closeHistory: [{ kind: "ended", reason: "", items: [], proposedAt: "2026-04-10", status: "dismissed", origin: "", closedAt: "2026-04-10" }] });
  assert.equal(closeAllowed(h, "ended", "2026-05-09"), false);
  assert.equal(closeAllowed(h, "ended", "2026-05-10"), true);
});

test("rule 12 (after-run 2): a guess about consequences counts as a cause — dropped unless quoted", () => {
  const r = planPatterns(raw(
    { text: "你决定不投代理公司，这可能会影响之后的面试机会", evidence: ["i_a", "i_c"] },
    { text: "你先说「面完特别累」，后来又说「累得不想说话」", evidence: ["i_b", "i_d"] },
  ), ctx());
  assert.deepEqual(r.patterns.map((p) => p.text), ["你先说「面完特别累」，后来又说「累得不想说话」"]);
  assert.equal(r.dropped[0]!.why, "cause not quoted from the author's own words");
});
