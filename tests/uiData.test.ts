import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, readJsonStrict, writeJsonAtomic } from "../src/core/nightly";
import { answerPattern, rejectedFile, unrejectPattern, weekFile, weeklyView } from "../src/core/weeklyRun";
import { setupSteps } from "../src/core/setupSteps";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import type { WeekPatterns } from "../src/core/weeklyPatterns";

// 30 ui plan (U1, U2, U3, U7) — the data the redesigned pages rely on. Fictional data in temp folders. Proves: a question
// answered today is still returned, with its answer (gone the next day); putting a story away by slug also answers its
// open close question; 「不对」 can be undone within 7 days, not after; the weekly card reports each week's state; the
// first-run checklist gains an OPTIONAL step only while the home-mood choice hasn't been made. Not the browser: the page itself
// is not tested here.

const D = "2026-04-16";
async function tmp() { return fs.mkdtemp(path.join(os.tmpdir(), "uidata-")); }

test("U1: answered today stays with its answer; tomorrow it is gone", async () => {
  const dir = await tmp();
  try {
    const wiki = new JsonWikiStore(dir);
    await wiki.saveDay({ date: D, summary: "", items: [], questions: [{ id: "q1", date: D, kind: "open", text: "签了吗？" }], answers: [], created_at: "" } as DayReview);
    await wiki.answerDay(D, "q1", "签了");
    const today = new Date().toLocaleDateString("sv-SE");
    const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE");
    assert.deepEqual((await wiki.openQuestions(today)).map((q) => [q.id, q.answered, q.answer]), [["q1", true, "签了"]]);
    assert.equal((await wiki.openQuestions(tomorrow)).length, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("U1/U3: closing a story by slug answers its open close question too; a dormant proposal (no question) can be answered", async () => {
  const dir = await tmp();
  try {
    const wiki = new JsonWikiStore(dir);
    const s = await wiki.upsertStory({ title: "求职", goal: "g", beats: [{ date: D, itemId: "i1", text: "x", sources: ["c:1"], origin: "o" }], origin: "o" }, "t");
    await wiki.proposeClose(s.slug, { kind: "reached", reason: "接受 offer", items: [], proposedAt: D, status: "open", origin: `nightly:${D}` });
    await wiki.saveDay({ date: D, summary: "", items: [], questions: [{ id: "qc", date: D, kind: "close", slug: s.slug, text: "收起吗？" }], answers: [], created_at: "" } as DayReview);
    const done = await wiki.closeStory(s.slug, true, D);
    assert.deepEqual([done.status, done.closeProposal?.status], ["done", "accepted"]);
    assert.deepEqual((await wiki.getDay(D))!.answers.map((a) => [a.questionId, a.answer]), [["qc", "收起"]]);
    // a story with a code-made dormant proposal and no question
    const t = await wiki.upsertStory({ title: "搬家", goal: "g", beats: [{ date: D, itemId: "i2", text: "y", sources: ["c:2"], origin: "o" }], origin: "o" }, "t");
    await wiki.proposeClose(t.slug, { kind: "dormant", reason: "21 天没有新进展", items: [], proposedAt: D, status: "open", origin: "migrate:x" });
    const kept = await wiki.closeStory(t.slug, false, D);
    assert.deepEqual([kept.status, kept.closeProposal?.status], ["active", "dismissed"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

/** 61 step 7: the record behind a fixture item's `chat:1` — the author's own line, stored for that day */
const authorSaid = (date: string) => ({ date, collectedAt: "", sources: [], traces: [{ id: "chat:1", source: "assistant", at: `${date}T10:00:00Z`, text: "author said: x", untrusted: false }] });
const week = (status: WeekPatterns["status"], patterns: WeekPatterns["patterns"] = []): WeekPatterns => ({ week: "", status, attempts: 1, runId: "r", model: "m", created_at: "", patterns });
const pt = { id: "pt_1", kind: "other" as const, text: "两位面试官提到的点很接近", evidence: [{ date: "2026-04-07", itemId: "i_a" }, { date: "2026-04-10", itemId: "i_b" }], provenance: "inferred" as const, status: "open" as const, origin: "weekly:2026-W15" };

test("U2: 「不对」 can be undone within 7 days (and not after); the weekly card reports each week's state", async () => {
  const dir = await tmp();
  try {
    const p = new NightlyPaths(dir);
    await writeJsonAtomic(weekFile(p, "2026-W15"), { ...week("done", [pt]), week: "2026-W15" });
    for (const [date, id] of [["2026-04-07", "i_a"], ["2026-04-10", "i_b"]] as const) { // the daily items the pattern rests on
      await writeJsonAtomic(path.join(dir, "wiki", "days", `${date}.json`), { date, summary: "", items: [{ id, text: "x", kind: "did", sources: ["chat:1"] }], questions: [], answers: [], created_at: "" });
      await writeJsonAtomic(p.traces(date), authorSaid(date)); // 61 step 7: the card checks each item against its records
    }
    await answerPattern(p, "2026-W15", "pt_1", "reject");
    assert.equal((await readJsonStrict<any[]>(rejectedFile(p)))!.length, 1);
    await unrejectPattern(p, "2026-W15", "pt_1");
    assert.equal((await readJsonStrict<any[]>(rejectedFile(p)))!.length, 0);
    assert.equal((await readJsonStrict<WeekPatterns>(weekFile(p, "2026-W15")))!.patterns[0]!.status, "open");
    await answerPattern(p, "2026-W15", "pt_1", "reject");
    await assert.rejects(unrejectPattern(p, "2026-W15", "pt_1", new Date(Date.now() + 8 * 86_400_000)), /too late/);
    // card: today 2026-04-22 (Wed) → the last week that ended is W16 (no record → not-yet), the one before W15 (done)
    const v = await weeklyView(p, "2026-04-22");
    // 61 step 7: W16 has no daily page at all → no-diary; W15's only pattern was rejected → hidden (its undo row stays)
    assert.deepEqual(v.weeks.map((w) => [w.week, w.from, w.to, w.state]), [["2026-W16", "2026-04-13", "2026-04-19", "no-diary"], ["2026-W15", "2026-04-06", "2026-04-12", "hidden"]]);
    assert.equal(v.weeks[1]!.patterns[0]!.undoable, true); // rejected just now: the card offers 撤销
    assert.equal(v.enabled, true);
    await writeJsonAtomic(p.config(), { enabled: true, weeklyPatterns: false });
    assert.equal((await weeklyView(p, "2026-04-22")).enabled, false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("U7: an optional step while the home-mood choice hasn't been made — it never makes setup incomplete", () => {
  const facts = { missingKeys: [], nightly: { enabled: true, installed: true }, spoken: true, agents: [], subscription: true, googleLinked: true, policy: true, projects: 1, later: false };
  assert.equal(setupSteps(facts).steps.some((s) => s.id === "memory"), false); // not passed: unchanged
  const asked = setupSteps({ ...facts, homeMoodAsked: false });
  const step = asked.steps.find((s) => s.id === "memory")!;
  assert.deepEqual([step.optional, step.done, asked.complete], [true, false, true]);
  assert.equal(setupSteps({ ...facts, homeMoodAsked: true }).steps.some((s) => s.id === "memory"), false);
});

test("review S3: a pattern leaves the card once a daily item it rests on is gone (night undone, re-reviewed or purged)", async () => {
  const dir = await tmp();
  try {
    const p = new NightlyPaths(dir);
    await writeJsonAtomic(weekFile(p, "2026-W15"), { ...week("done", [pt]), week: "2026-W15" });
    const dayFile = (date: string) => path.join(dir, "wiki", "days", `${date}.json`);
    for (const [date, id] of [["2026-04-07", "i_a"], ["2026-04-10", "i_b"]] as const) {
      await writeJsonAtomic(dayFile(date), { date, summary: "", items: [{ id, text: "x", kind: "did", sources: ["chat:1"] }], questions: [], answers: [], created_at: "" });
      await writeJsonAtomic(p.traces(date), authorSaid(date));
    }
    assert.equal((await weeklyView(p, "2026-04-22")).weeks[1]!.patterns.length, 1);
    await fs.rm(dayFile("2026-04-10")); // that night taken back
    assert.equal((await weeklyView(p, "2026-04-22")).weeks[1]!.patterns.length, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
