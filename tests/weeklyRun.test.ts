import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, readJsonStrict, writeJsonAtomic } from "../src/core/nightly";
import { MAX_WEEKS_PER_NIGHT, answerPattern, rejectedFile, runWeek, undoWeek, weekFile, weeksToRun, weeksTonight, weekDone } from "../src/core/weeklyRun";
import { weekOf, type RejectedPattern, type WeekPatterns } from "../src/core/weeklyPatterns";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import type { ParseCall } from "../src/core/dailyReview";

// 30 §2.4, §3, §4 rules 9–14 — call D wired in (WP-M step 3). Fictional data in temp folders; a scripted fake model that
// records what it was SENT. Proves: off when the config says so; never before the week's last day; an item citing a
// memory-off project is not sent, nor (while a project is read-only) an item resting only on answers; a broken consent
// record sends nothing; the record is "reserved" on disk BEFORE the request and attempts are capped at 2; a week with
// fewer than two days of items costs no call; the author's keep / reject and undo. No real model, no network.

const W = "2026-W15"; // 2026-04-06 … 2026-04-12
const SECRET = "/fixtures/w/secret";
async function world(o: { memoryOff?: boolean; broken?: boolean; weekly?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weekly-"));
  const p = new NightlyPaths(dir);
  const at = "2026-01-01T00:00:00Z";
  if (o.broken) await fs.writeFile(path.join(dir, "consent.json"), "{ not json");
  else await writeJsonAtomic(path.join(dir, "consent.json"), { [`proj:${SECRET}`]: { granted: true, at, label: "secret", path: SECRET }, ...(o.memoryOff ? { [`memory:proj:${SECRET}`]: { granted: false, at, label: "secret", path: SECRET } } : {}) });
  if (o.weekly === false) await writeJsonAtomic(p.config(), { enabled: true, weeklyPatterns: false });
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day = (date: string, items: [string, DayReview["items"][number]["kind"], string, string][]): DayReview =>
    ({ date, summary: "", items: items.map(([id, kind, text, src]) => ({ id, kind, text, sources: [src], ...(kind === "felt" ? { verbatim: true } : {}) })), questions: [], answers: [], created_at: "" });
  await wiki.saveDay(day("2026-04-07", [["i_a", "felt", "作者说「面完特别累」", "chat:1"], ["i_s", "did", "SECRET-PROJECT-WORK", "cc:s1"]]));
  await wiki.saveDay(day("2026-04-10", [["i_b", "felt", "作者说「累得不想说话」", "chat:2"], ["i_q", "learned", "ANSWER-ONLY-ITEM", "answer:2026-04-09:abc"]]));
  for (const [date, traces] of [["2026-04-07", [{ id: "chat:1", text: "author said: 面完特别累" }, { id: "cc:s1", text: "author asked: secret", projectId: `proj:${SECRET}` }]], ["2026-04-10", [{ id: "chat:2", text: "author said: 回来又是累得不想说话" }]]] as const)
    await writeJsonAtomic(p.traces(date), { date, collectedAt: "", sources: [], traces: traces.map((t) => ({ source: "assistant", at: `${date}T10:00:00Z`, untrusted: false, ...t })) });
  return { dir, p, wiki };
}
const sent: string[] = [];
const fake = (o: { fail?: boolean; checkReserved?: (p: NightlyPaths) => Promise<void>; p?: NightlyPaths } = {}): ParseCall => (async ({ label, user }: { label: string; user: string }) => {
  sent.push(user);
  if (o.checkReserved && o.p) await o.checkReserved(o.p);
  if (o.fail) throw new Error("boom");
  assert.ok(label.startsWith("weekly"));
  return { parsed: { patterns: [{ kind: "recurring-feeling", text: "你两次面试后都说「累」", evidence: ["i_a", "i_b"], counter: [], question: "想继续留意吗？" }] }, usage: { input_tokens: 1000, output_tokens: 200 } };
}) as any;

test("D runs once after the week's last day; the pattern is kept with its evidence; off when switched off", async () => {
  const { dir, p } = await world();
  try {
    sent.length = 0;
    assert.equal((await runWeek(p, W, { today: "2026-04-11", call: fake() })).outcome, "not-yet");
    const r = await runWeek(p, W, { today: "2026-04-12", call: fake(), model: "claude-opus-5-5" });
    assert.equal(r.outcome, "done");
    assert.equal(sent.length, 1);
    const rec = (await readJsonStrict<WeekPatterns & { usd?: number }>(weekFile(p, W)))!;
    assert.deepEqual([rec.status, rec.attempts, rec.patterns.length, rec.patterns[0]!.origin], ["done", 1, 1, `weekly:${W}`]);
    assert.ok(rec.usd! > 0);
    assert.equal((rec as { droppedWhy?: unknown }).droppedWhy, undefined); // nothing dropped: no reasons field
    assert.equal((await runWeek(p, W, { today: "2026-04-20", call: fake() })).outcome, "skipped"); // once
    assert.equal(sent.length, 1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
  const off = await world({ weekly: false });
  try {
    sent.length = 0;
    assert.equal((await runWeek(off.p, W, { today: "2026-04-12", call: fake() })).outcome, "off");
    assert.equal(sent.length, 0);
  } finally { await fs.rm(off.dir, { recursive: true, force: true }); }
});

test("rule 14: with a project's memory off, items citing it are not sent, nor items resting only on answers", async () => {
  const on = await world();
  try {
    sent.length = 0;
    await runWeek(on.p, W, { today: "2026-04-12", call: fake() });
    assert.match(sent[0]!, /SECRET-PROJECT-WORK/); // memory on: sent as before
    assert.match(sent[0]!, /ANSWER-ONLY-ITEM/);
  } finally { await fs.rm(on.dir, { recursive: true, force: true }); }
  const off = await world({ memoryOff: true });
  try {
    sent.length = 0;
    await runWeek(off.p, W, { today: "2026-04-12", call: fake() });
    assert.doesNotMatch(sent[0]!, /SECRET-PROJECT-WORK/);
    assert.doesNotMatch(sent[0]!, /ANSWER-ONLY-ITEM/);
    assert.match(sent[0]!, /面完特别累/);
  } finally { await fs.rm(off.dir, { recursive: true, force: true }); }
  const broken = await world({ broken: true });
  try {
    sent.length = 0;
    assert.equal((await runWeek(broken.p, W, { today: "2026-04-12", call: fake() })).outcome, "held");
    assert.equal(sent.length, 0);
  } finally { await fs.rm(broken.dir, { recursive: true, force: true }); }
});

test("budget: the record says 'reserved' on disk during the request; failures count; never more than 2 attempts", async () => {
  const { dir, p } = await world();
  try {
    sent.length = 0;
    const seen: string[] = [];
    const check = async (pp: NightlyPaths) => { const r = await readJsonStrict<WeekPatterns>(weekFile(pp, W)); seen.push(`${r?.status}/${r?.attempts}`); };
    assert.equal((await runWeek(p, W, { today: "2026-04-12", call: fake({ fail: true, checkReserved: check, p }) })).outcome, "failed");
    assert.equal((await runWeek(p, W, { today: "2026-04-13", call: fake({ fail: true, checkReserved: check, p }) })).outcome, "failed");
    assert.deepEqual(seen, ["reserved/1", "reserved/2"]);
    assert.equal((await runWeek(p, W, { today: "2026-04-14", call: fake() })).outcome, "skipped");
    assert.equal(sent.length, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a week with items on fewer than two days costs no call and uses no attempt", async () => {
  const { dir, p } = await world();
  try {
    sent.length = 0;
    const r = await runWeek(p, "2026-W16", { today: "2026-04-19", call: fake() });
    assert.equal(r.outcome, "empty");
    assert.equal(sent.length, 0);
    assert.equal((await readJsonStrict<WeekPatterns>(weekFile(p, "2026-W16")))!.attempts, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("the author's answers: keep confirms; reject goes to rejected.json for good; undo takes back only unanswered patterns", async () => {
  const { dir, p } = await world();
  try {
    await runWeek(p, W, { today: "2026-04-12", call: fake() });
    const id = (await readJsonStrict<WeekPatterns>(weekFile(p, W)))!.patterns[0]!.id;
    await answerPattern(p, W, id, "reject");
    const rej = (await readJsonStrict<RejectedPattern[]>(rejectedFile(p)))!;
    assert.deepEqual(rej.map((r) => [r.id, r.text]), [[id, "你两次面试后都说「累」"]]);
    const u = await undoWeek(p, W);
    assert.equal(u.removed, 0); // the answered one stays
    const rec = (await readJsonStrict<WeekPatterns>(weekFile(p, W)))!;
    assert.deepEqual([rec.status, rec.patterns[0]!.status], ["undone", "rejected"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("weeksToRun: weeks that ended on or before today among the processed dates", () => {
  assert.deepEqual(weeksToRun(["2026-04-10", "2026-04-12", "2026-04-13"], "2026-04-13", weekOf), ["2026-W15"]);
  assert.deepEqual(weeksToRun(["2026-04-12"], "2026-04-12", weekOf), ["2026-W15"]);
});

test("why code dropped a proposed pattern is kept in the week's record (after-run 2)", async () => {
  const { dir, p } = await world();
  try {
    const one: ParseCall = (async () => ({ parsed: { patterns: [{ kind: "other", text: "只有一天的事", evidence: ["i_a"], counter: [], question: "" }] }, usage: { input_tokens: 0, output_tokens: 0 } })) as any;
    await runWeek(p, W, { today: "2026-04-12", call: one });
    const rec = (await readJsonStrict<any>(weekFile(p, W)))!;
    assert.deepEqual(rec.droppedWhy, [{ text: "只有一天的事", why: "evidence must span ≥2 items on ≥2 days" }]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});


// author 11-24: D also sees up to 3 earlier weeks' patterns — only open / kept ones whose evidence is all cleared now
async function withEarlier(o: { memoryOff?: boolean; weekly?: boolean } = {}) {
  const w = await world(o);
  await w.wiki.saveDay({ date: "2026-04-01", summary: "", items: [{ id: "i_e1", kind: "felt", text: "作者说「面完很累」", sources: ["chat:9"], verbatim: true }, { id: "i_e2", kind: "did", text: "秘密项目的事", sources: ["cc:s1"] }], questions: [], answers: [], created_at: "" } as DayReview);
  const mk = (id: string, text: string, status: string, ev: string[]) => ({ id, kind: "other", text, evidence: ev.map((itemId) => ({ date: "2026-04-01", itemId })), provenance: "inferred", status, origin: "weekly:2026-W14" });
  await writeJsonAtomic(weekFile(w.p, "2026-W14"), { week: "2026-W14", status: "done", attempts: 1, runId: "r", model: "m", created_at: "", patterns: [
    mk("e_open", "EARLIER-OPEN 你两周都说面试后很累", "open", ["i_e1"]), mk("e_rej", "EARLIER-REJECTED 被否认的", "rejected", ["i_e1"]), mk("e_held", "EARLIER-HELD 引用了关掉记忆的项目", "kept", ["i_e1", "i_e2"]),
  ] });
  return w;
}

test("author 11-24: earlier weeks' patterns go along — never rejected ones, never ones whose evidence the current grants hold back", async () => {
  const off = await withEarlier({ memoryOff: true });
  try {
    sent.length = 0;
    await runWeek(off.p, W, { today: "2026-04-12", call: fake() });
    assert.match(sent[0]!, /Earlier patterns[\s\S]*EARLIER-OPEN/);
    assert.doesNotMatch(sent[0]!, /EARLIER-REJECTED/);
    assert.doesNotMatch(sent[0]!, /EARLIER-HELD/);
  } finally { await fs.rm(off.dir, { recursive: true, force: true }); }
  const on = await withEarlier();
  try {
    sent.length = 0;
    await runWeek(on.p, W, { today: "2026-04-12", call: fake() });
    assert.match(sent[0]!, /EARLIER-HELD/); // memory on: its evidence is cleared, so it goes along
    assert.doesNotMatch(sent[0]!, /EARLIER-REJECTED/);
  } finally { await fs.rm(on.dir, { recursive: true, force: true }); }
  const sw = await withEarlier({ weekly: false });
  try {
    sent.length = 0;
    assert.equal((await runWeek(sw.p, W, { today: "2026-04-12", call: fake() })).outcome, "off");
    assert.equal(sent.length, 0); // switched off: nothing at all is sent
  } finally { await fs.rm(sw.dir, { recursive: true, force: true }); }
});

test("a pattern that repeats an earlier week's is dropped (the model is told not to; code makes sure)", async () => {
  const w = await withEarlier();
  try {
    const again: ParseCall = (async () => ({ parsed: { patterns: [{ kind: "other", text: "EARLIER-OPEN 你两周都说面试后很累", evidence: ["i_a", "i_b"], counter: [], question: "" }] }, usage: { input_tokens: 0, output_tokens: 0 } })) as any;
    await runWeek(w.p, W, { today: "2026-04-12", call: again });
    const rec = (await readJsonStrict<any>(weekFile(w.p, W)))!;
    assert.deepEqual([rec.patterns.length, rec.droppedWhy?.[0]?.why], [0, "repeats an earlier week's pattern"]);
  } finally { await fs.rm(w.dir, { recursive: true, force: true }); }
});

// ---- review fixes (11-24, merge review S3)
const storyPage = (slug: string, goal: string, beatSrc: string, goalSources?: string[]) => ({ slug, title: slug, type: "story", status: "active", goal, ...(goalSources ? { goalSources } : {}),
  summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
  beats: [{ id: "b1", date: "2026-04-07", itemId: "i_a", text: "step", sources: [beatSrc], provenance: "inferred" }] });

test("review S3: a story goal resting on a memory-off project is not sent to D (its steps or its goal's own sources)", async () => {
  const { dir, p } = await world({ memoryOff: true });
  try {
    sent.length = 0;
    const pages = path.join(dir, "wiki", "pages");
    await writeJsonAtomic(path.join(pages, "open.json"), storyPage("open", "OPEN-GOAL", "chat:1"));
    await writeJsonAtomic(path.join(pages, "by-step.json"), storyPage("by-step", "STEP-HELD-GOAL", "cc:s1"));
    await writeJsonAtomic(path.join(pages, "by-goal.json"), storyPage("by-goal", "GOAL-HELD-GOAL", "chat:1", ["cc:s1"]));
    assert.equal((await runWeek(p, W, { today: "2026-04-12", call: fake() })).outcome, "done");
    assert.ok(sent[0]!.includes("OPEN-GOAL"));
    assert.ok(!sent[0]!.includes("STEP-HELD-GOAL"));
    assert.ok(!sent[0]!.includes("GOAL-HELD-GOAL"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review S3: no Anthropic key → nothing sent and no attempt used (the week's record is left as it was)", async () => {
  const { dir, p } = await world();
  try {
    const r = await runWeek(p, W, { today: "2026-04-12", env: {} });
    assert.equal(r.outcome, "failed");
    assert.equal(await readJsonStrict(weekFile(p, W)), null); // no "reserved" record, no attempt counted
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review S3: two answers to patterns at the same moment both land (the pattern files are locked)", async () => {
  const { dir, p } = await world();
  try {
    const pt = (id: string) => ({ id, kind: "other", text: id, evidence: [], provenance: "inferred", status: "open", origin: `weekly:${W}` });
    await writeJsonAtomic(weekFile(p, W), { week: W, status: "done", attempts: 1, runId: "r", model: "m", created_at: "", patterns: [pt("p1"), pt("p2"), pt("p3")] });
    await Promise.all([answerPattern(p, W, "p1", "keep"), answerPattern(p, W, "p2", "reject"), answerPattern(p, W, "p3", "reject")]);
    const rec = (await readJsonStrict<WeekPatterns>(weekFile(p, W)))!;
    assert.deepEqual(rec.patterns.map((x) => x.status), ["kept", "rejected", "rejected"]);
    assert.deepEqual((await readJsonStrict<RejectedPattern[]>(rejectedFile(p)))!.map((r) => r.id).sort(), ["p2", "p3"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review S3: a backfill runs D for at most 4 weeks a night; the rest wait — a week leaves the queue only after its run", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weekly-cap-"));
  try {
    const p = new NightlyPaths(dir);
    const dates: string[] = [];
    for (let d = new Date("2026-03-02T12:00:00"); d <= new Date("2026-04-12T12:00:00"); d.setDate(d.getDate() + 1)) dates.push(d.toLocaleDateString("sv-SE"));
    const first = await weeksTonight(p, dates, "2026-04-13"); // six weeks ended: W10 … W15
    assert.equal(MAX_WEEKS_PER_NIGHT, 4);
    assert.deepEqual(first, { run: ["2026-W10", "2026-W11", "2026-W12", "2026-W13"], deferred: ["2026-W14", "2026-W15"] });
    // W10, W11, W13 ran; the process died during W12 (merge re-review S3-4: it must not leave the queue)
    for (const w of ["2026-W10", "2026-W11", "2026-W13"]) await weekDone(p, w);
    const next = await weeksTonight(p, ["2026-04-14"], "2026-04-14"); // the next night: W12 again, then the two that waited
    assert.deepEqual(next, { run: ["2026-W12", "2026-W14", "2026-W15"], deferred: [] });
    for (const w of next.run) await weekDone(p, w);
    assert.deepEqual(await weeksTonight(p, ["2026-04-15"], "2026-04-15"), { run: [], deferred: [] });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

