import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planMerge, type MergeRaw } from "../src/core/wikiMerge";
import { planStories, type StoryContext, type StoryItem } from "../src/core/stories";
import { NightlyPaths, readJsonStrict, runNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { itemId, type DailyDraft, type ParseCall } from "../src/core/dailyReview";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";

// 30 §2.2–2.3, §4 rules 1–8 (WP-M step 2). Fictional data, scripted fake models, temp folders. Proves: B links items
// instead of writing sentences — only state changes reach a page's timeline (as pointers carrying the item's words), the
// rest become `related` pointers, feelings stay on the daily page, an item reaches ≤2 pages, a summary needs a change
// that day; C takes only milestones (≤1 turning point a night) on BOTH write paths; close proposals need today's
// outcome / decided items in the author's own words, respect the cooldown, become a question, are retracted with their
// night and answered by the author (done / keep-open); dormant proposals come from code at 21 days. No real model.

const D = "2026-04-16";
const tr = (id: string, text: string, untrusted = false): Trace => ({ id, source: "assistant", at: `${D}T11:00:00.000Z`, text, untrusted, meta: { session: "c" } });
const item = (text: string, kind: DailyDraft["items"][number]["kind"], src: string) => ({ id: itemId(D, [src], text), text, kind, sources: [src] });
const ITEMS = [item("接受 Harbor Studio 的 offer", "outcome", "t1"), item("给 Pinecrest 发邮件撤回申请", "did", "t2"), item("作者说「求职终于结束了」", "felt", "t3"), item("决定入职前休息一周", "decided", "t4")];
const DRAFT = { date: D, model: "m", summary: "", summarySources: [], items: ITEMS, observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0 } as DailyDraft;
const TRACES = new Map([tr("t1", "author said: 已经回复接受 Harbor 的 offer"), tr("t2", "author said: 给 Pinecrest 发邮件撤回了申请"), tr("t3", "author said: 求职终于结束了"), tr("t4", "author said: 入职前想休息一周")].map((t) => [t.id, t]));
const pg = (o: Partial<MergeRaw["pages"][number]>): MergeRaw["pages"][number] => ({ slug: "", newTitle: "求职", newType: "topic", links: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [], sameAs: "", ...o });

test("B links: a change becomes a pointer entry with the item's words; the rest are related pointers; feelings and bad indexes dropped", () => {
  const plan = planMerge({ pages: [pg({ links: [{ item: 0, change: "outcome" }, { item: 1, change: null }, { item: 2, change: null }, { item: 9, change: "decision" }, { item: 0, change: "outcome" }] })], question: "" }, DRAFT, [], [], TRACES, `nightly:${D}`);
  const p = plan.inputs[0]!;
  assert.deepEqual(p.timeline!.map((e) => [e.text, e.change, e.itemRef?.itemId]), [["接受 Harbor Studio 的 offer", "outcome", ITEMS[0]!.id]]);
  assert.deepEqual(p.timeline![0]!.sources, ["t1"]);
  assert.deepEqual(p.related, [{ date: D, itemId: ITEMS[1]!.id }]);
  assert.deepEqual(plan.dropped.map((d) => d.why), ["feelings stay on the daily page", "link to an item that is not on today's page"]);
});

test("B: one item reaches ONE page (2026-11-24 adjustment); a summary / goal needs a state change on that page today", () => {
  const plan = planMerge({ pages: [
    // 33 §2: a page's FIRST summary may come without a state change, but only from items linked to it — t1 is not
    pg({ newTitle: "求职", links: [{ item: 1, change: null }], summaryUpdate: { text: "求职进行中", sources: ["t2", "t1"] } }),
    pg({ newTitle: "入职", links: [{ item: 1, change: null }, { item: 3, change: "decision" }], summaryUpdate: { text: "准备入职", sources: ["t4"] } }),
    pg({ newTitle: "邮件", links: [{ item: 1, change: null }] }),
  ], question: "" }, DRAFT, [], [], TRACES, `nightly:${D}`);
  const by = (t: string) => plan.inputs.find((i) => i.title === t);
  assert.equal(by("求职")!.summary, undefined);
  assert.equal(by("入职")!.summary, "准备入职");
  assert.equal(by("邮件"), undefined); // its only link was the item's third page — nothing left, no page
  assert.deepEqual(by("求职")!.related, [{ date: D, itemId: ITEMS[1]!.id }]);
  assert.equal(by("入职")!.related, undefined); // item 1 is already on 求职: not here too
  assert.ok(plan.dropped.some((d) => d.why === "no state change on this page today"));
  assert.equal(plan.dropped.filter((d) => d.why === "item already on 1 page(s)").length, 2);
});

test("B: a change must fit the item's kind — a learned item marked 'outcome' stays on the page as related, not as a change", () => {
  const items = [...ITEMS, item("面试官希望看到决策过程", "learned", "t5")];
  const plan = planMerge({ pages: [pg({ links: [{ item: 4, change: "outcome" }, { item: 0, change: "outcome" }, { item: 3, change: "outcome" }] })], question: "" }, { ...DRAFT, items }, [], [], TRACES, `nightly:${D}`);
  const p = plan.inputs[0]!;
  assert.deepEqual(p.timeline!.map((e) => e.itemRef!.itemId), [ITEMS[0]!.id]); // the outcome item only
  assert.deepEqual(p.related!.map((r) => r.itemId), [items[4]!.id, ITEMS[3]!.id]); // learned and decided-marked-outcome
  assert.equal(plan.dropped.filter((d) => /does not fit/.test(d.why)).length, 2);
});

test("store: related pointers and pointer entries are kept, and taken back with their night", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "links-"));
  try {
    const wiki = new JsonWikiStore(dir);
    const plan = planMerge({ pages: [pg({ links: [{ item: 0, change: "outcome" }, { item: 1, change: null }] })], question: "" }, DRAFT, [], [], TRACES, `nightly:${D}`);
    await wiki.upsertPage(plan.inputs[0]!, "t");
    const saved = (await wiki.getPage("求职"))!;
    assert.deepEqual(saved.timeline[0]!.itemRef, { date: D, itemId: ITEMS[0]!.id });
    assert.equal(saved.timeline[0]!.change, "outcome");
    assert.deepEqual(saved.related, [{ date: D, itemId: ITEMS[1]!.id, origin: `nightly:${D}` }]);
    await wiki.retractOrigin(`nightly:${D}`);
    assert.equal(await wiki.getPage("求职"), null); // created by that night, nothing else on it: set aside
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const si = (id: string, date: string, kind: StoryItem["kind"], src = id): StoryItem => ({ id, date, text: id, sources: [src], kind });
const story = (o: Partial<WikiPage> = {}): WikiPage => ({ slug: "求职", title: "求职", type: "story", status: "active", goal: "找到产品设计的工作", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "2026-04-06T10:00:00Z", updated_at: "", beats: [], ...o });

test("C milestones on BOTH paths: did / next dropped, ≤1 turning point a night, beats carry their milestone", () => {
  const ctx: StoryContext = { today: [si("o", D, "outcome"), si("d", D, "did"), si("l1", D, "learned"), si("l2", D, "stuck"), si("n", D, "next")], earlier: [si("e1", "2026-04-08", "decided"), si("e2", "2026-04-09", "did")], stories: [story()], takenSlugs: [] };
  const r = planStories({ attach: [{ story: "求职", items: ["o", "d", "l1", "l2", "n"] }], newStories: [{ title: "入职准备", goal: "顺利入职", items: ["e1", "e2", "d", "o", "l1", "l2"] }], summaries: [] }, ctx, `nightly:${D}`);
  const att = r.writes.find((w) => w.slug === "求职")!;
  assert.deepEqual(att.beats.map((b) => [b.itemId, b.milestone]), [["o", "outcome"], ["l1", "turn"]]);
  const ns = r.writes.find((w) => w.title === "入职准备")!;
  assert.deepEqual(ns.beats.map((b) => b.itemId), ["e1", "o", "l1"]); // e2 / d dropped (not milestones), l2 (a second turn); o may be in 2 stories
  assert.ok(r.dropped.filter((x) => x.why.startsWith("not a milestone")).length >= 3); // d (attach), e2 / d (new story)
  // blind pick 11-24 (b): the next step listed with the milestones goes WITH tonight's newest step, not as a step
  assert.deepEqual(att.beats.at(-1)!.context?.map((c) => [c.itemId, c.kind]), [["l2", "stuck"], ["n", "next"]]); // l2: past the turn cap
  assert.ok(!r.dropped.some((x) => x.why.startsWith("over 1 turning point"))); // blind pick (b): past the cap it is context now
});

test("C close proposals: today's outcome / decided item in the author's own words; never on others' text; not while one is open or within the cooldown", () => {
  const voiced = (srcs: string[]) => srcs.includes("mine");
  const base: StoryContext = { today: [si("o", D, "outcome", "mine"), si("x", D, "outcome", "theirs"), si("d", D, "did", "mine")], earlier: [], stories: [story()], voiced };
  const go = (close: any[], ctx = base) => planStories({ attach: [], newStories: [], summaries: [], close }, ctx, `nightly:${D}`);
  const ok = go([{ story: "求职", kind: "reached", reason: "接受了 offer", items: ["o"] }]);
  assert.deepEqual(ok.closes.map((c) => [c.slug, c.proposal.kind, c.proposal.items, c.proposal.proposedAt, c.proposal.status]), [["求职", "reached", ["o"], D, "open"]]);
  assert.equal(go([{ story: "求职", kind: "reached", reason: "r", items: ["x"] }]).closes.length, 0); // others' text only
  assert.equal(go([{ story: "求职", kind: "reached", reason: "r", items: ["d"] }]).closes.length, 0); // not an outcome / decision
  assert.equal(go([{ story: "nope", kind: "ended", reason: "r", items: ["o"] }]).closes.length, 0);
  const open = { ...base, stories: [story({ closeProposal: { kind: "dormant", reason: "", items: [], proposedAt: "2026-04-10", status: "open", origin: "x" } })] };
  assert.equal(go([{ story: "求职", kind: "reached", reason: "r", items: ["o"] }], open).closes.length, 0);
  const said = { ...base, stories: [story({ closeProposal: { kind: "reached", reason: "", items: [], proposedAt: "2026-04-01", status: "dismissed", origin: "x", closedAt: "2026-04-01" } })] };
  assert.equal(go([{ story: "求职", kind: "reached", reason: "r", items: ["o"] }], said).closes.length, 0); // 15 days after "not yet"
  assert.equal(go([{ story: "求职", kind: "ended", reason: "r", items: ["o"] }], said).closes.length, 1); // another kind
});

// ---- end to end through runNight

const T1 = tr("chat:c:1", "author said: 已经回复接受 Harbor 的 offer");
const DAY_ITEM = { text: "接受 Harbor Studio 的 offer", kind: "outcome" as const, sources: [T1.id] };
async function world(o: { storyDate?: string } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "close-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day: DayTraces = { date: D, collectedAt: "", traces: [T1], sources: [] };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  const sd = o.storyDate ?? "2026-04-10";
  await wiki.saveDay({ date: sd, summary: "", items: [{ id: "i_early00001", text: "决定只投产品公司", kind: "decided", sources: ["chat:c:0"] }], questions: [], answers: [], created_at: "" } as DayReview);
  await wiki.upsertStory({ title: "求职", goal: "找到产品设计的工作", beats: [{ date: sd, itemId: "i_early00001", text: "决定只投产品公司", sources: ["chat:c:0"], origin: `nightly:${sd}` }], origin: `nightly:${sd}` }, "t");
  return { dir, p, wiki };
}
const call = (close: boolean): ParseCall => (async ({ label }: { label: string }) => {
  if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items: [DAY_ITEM], entities: [] }, usage: { input_tokens: 0, output_tokens: 0 } };
  if (label.startsWith("merge")) return { parsed: { pages: [], question: "" }, usage: { input_tokens: 0, output_tokens: 0 } };
  const id = itemId(D, DAY_ITEM.sources, DAY_ITEM.text);
  return { parsed: { attach: [], newStories: [], summaries: [], close: close ? [{ story: "求职", kind: "reached", reason: "接受了 Harbor 的 offer", items: [id] }] : [] }, usage: { input_tokens: 0, output_tokens: 0 } };
}) as any;

test("runNight: a close proposal is stored, asked as a question, taken back with its night, and answered by the author", async () => {
  const { dir, p, wiki } = await world();
  try {
    assert.equal(await runNight(p, D, { call: call(true) }), "done");
    const s = (await wiki.getPage("求职"))!;
    assert.equal(s.closeProposal?.kind, "reached");
    assert.equal(s.status, "active"); // a proposal, never an automatic close
    const q = (await wiki.getDay(D))!.questions.find((x) => typeof x !== "string" && x.kind === "close");
    assert.ok(q && typeof q !== "string" && q.slug === "求职" && /看起来有结果了：接受了 Harbor 的 offer。要把这条故事线收起来吗？/.test(q.text));
    assert.equal((await readJsonStrict<any>(p.run(D))).review.closes, 1);
    await wiki.retractOrigin(`nightly:${D}`);
    assert.equal((await wiki.getPage("求职"))!.closeProposal, undefined);
    assert.equal(await runNight(p, D, { call: call(true), force: true }), "done");
    await wiki.storyAction("求职", { op: "keep-open" });
    const kept = (await wiki.getPage("求职"))!;
    assert.deepEqual([kept.status, kept.closeProposal?.status], ["active", "dismissed"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runNight: a story 21+ days without a step gets a code-made dormant proposal (no model involved); accepting it closes the story", async () => {
  const { dir, p, wiki } = await world({ storyDate: "2026-03-20" }); // 27 days before D
  try {
    assert.equal(await runNight(p, D, { call: call(false) }), "done");
    const s = (await wiki.getPage("求职"))!;
    assert.deepEqual([s.closeProposal?.kind, s.closeProposal?.reason], ["dormant", "27 天没有新进展"]);
    assert.ok((await wiki.getDay(D))!.questions.some((x) => typeof x !== "string" && x.kind === "close" && x.text.startsWith("「求职」27 天没有新进展")));
    await wiki.storyAction("求职", { op: "done" });
    const done = (await wiki.getPage("求职"))!;
    assert.deepEqual([done.status, done.closeProposal?.status], ["done", "accepted"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("blind pick (b): a step keeps the same day's reasons / next steps (≤2) as context; none without a step; the store keeps it", async () => {
  const ctx: StoryContext = { today: [si("dec", D, "decided"), si("why", D, "stuck"), si("saw", D, "learned"), si("nxt", D, "next"), si("did", D, "did")], earlier: [], stories: [story()] };
  const r = planStories({ attach: [{ story: "求职", items: ["why", "dec", "saw", "nxt", "did"] }], newStories: [], summaries: [] }, ctx, `nightly:${D}`);
  const w = r.writes[0]!;
  assert.deepEqual(w.beats.map((b) => b.itemId), ["why", "dec"]); // why (stuck) is tonight's one turning point
  assert.deepEqual(w.beats.at(-1)!.context?.map((c) => c.itemId), ["saw", "nxt"]); // past the turn cap → context; ≤2; did never
  const none = planStories({ attach: [{ story: "求职", items: ["nxt"] }], newStories: [], summaries: [] }, ctx, `nightly:${D}`);
  assert.equal(none.writes.length, 0); // a next step alone is not a step
  assert.equal(none.dropped.filter((d) => d.why === "context without a step tonight").length, 1);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-"));
  try {
    const wiki = new JsonWikiStore(dir);
    await wiki.upsertStory({ ...w, origin: `nightly:${D}` }, "t");
    assert.deepEqual((await wiki.getPage("求职"))!.beats!.find((b) => b.itemId === "dec")!.context?.map((c) => c.text), ["saw", "nxt"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
