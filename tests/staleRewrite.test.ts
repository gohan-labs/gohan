import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, readJsonStrict, runNight, undoNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { itemId, type DailyDraft, type ParseCall } from "../src/core/dailyReview";
import { planMerge, type Candidate } from "../src/core/wikiMerge";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

// 30 §5.2 / §5.4 (WP-M step 4, server and data only). Fictional data, temp folders, a scripted fake model that records what
// it was sent. Proves: removing a story step, merging stories, answering a question about a page, and a daily item going
// away mark the page / story stale; the next reviewed night offers it ([STALE] in B's / C's request) and lets its summary be
// rewritten from its OWN entries / steps without a change that day — only its own: another page can't cite those; the
// mark is then cleared; the author's answer to a close question takes effect at once (accept → done, not yet → kept).

const D0 = "2026-05-10", D = "2026-05-11";
const T: Trace = { id: "chat:c:1", source: "assistant", at: `${D}T10:00:00.000Z`, text: "author said: 今天跑了 5 公里", untrusted: false, meta: { session: "c" } };
const ITEM = { text: "今天跑了 5 公里", kind: "did" as const, sources: [T.id] };
const z = { input_tokens: 0, output_tokens: 0 };

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stale-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day: DayTraces = { date: D, collectedAt: "", traces: [T], sources: [] };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  await wiki.saveDay({ date: D0, summary: "", items: [{ id: "i_old0000001", text: "决定不跑半马", kind: "decided", sources: ["chat:c:0"] }], questions: [{ id: "q_run", date: D0, kind: "open", slug: "跑步", text: "膝盖好些了吗？" }], answers: [], created_at: "" } as DayReview);
  await wiki.upsertPage({ title: "跑步", type: "topic", origin: `nightly:${D0}`, summary: "准备 6 月的半马", summarySources: ["chat:c:0"],
    timeline: [{ date: D0, text: "决定不跑半马", provenance: "inferred", sources: ["chat:c:0"], itemRef: { date: D0, itemId: "i_old0000001" }, change: "decision" }] }, "t");
  await wiki.upsertStory({ title: "6月比赛", goal: "跑完 6 月的比赛", beats: [{ date: D0, itemId: "i_old0000001", text: "决定不跑半马", sources: ["chat:c:0"], origin: `nightly:${D0}` }], origin: `nightly:${D0}` }, "t");
  return { dir, p, wiki };
}
const sent: { label: string; user: string }[] = [];
const fake = (o: { pageSummary?: string; storySummary?: string } = {}): ParseCall => (async ({ label, user }: { label: string; user: string }) => {
  sent.push({ label, user });
  if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items: [ITEM], entities: [] }, usage: z };
  if (label.startsWith("merge")) return { parsed: { pages: o.pageSummary ? [{ slug: "跑步", newTitle: "", newType: "topic", links: [], summaryUpdate: { text: o.pageSummary, sources: ["chat:c:0"] }, conflicts: [], goal: null, pending: [] }] : [], question: "" }, usage: z };
  if (label.startsWith("stories")) return { parsed: { attach: [], newStories: [], summaries: o.storySummary ? [{ story: "6月比赛", text: o.storySummary, items: ["i_old0000001"] }] : [], close: [] }, usage: z };
  throw new Error(label);
}) as any;

test("marks: answering a question about a page, removing a story step, merging stories", async () => {
  const { dir, wiki } = await world();
  try {
    await wiki.answerDay(D0, "q_run", "好多了，改跑 10 公里");
    assert.match((await wiki.getPage("跑步"))!.stale!.why, /the author answered/);
    const s = (await wiki.getPage("6月比赛"))!;
    await wiki.storyAction(s.slug, { op: "remove", beatId: s.beats![0]!.id });
    assert.equal((await wiki.getPage(s.slug))!.stale!.why, "the author removed a step");
    const other = await wiki.upsertStory({ title: "10公里", goal: "g", beats: [{ date: D0, itemId: "i_x", text: "x", sources: ["chat:c:9"], origin: "o" }], origin: "o" }, "t");
    const into = await wiki.storyAction(other.slug, { op: "merge", into: s.slug });
    assert.match(into.stale!.why, /merged/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("the next night offers a stale page and story, rewrites their summaries from their own evidence, then clears the marks", async () => {
  const { dir, p, wiki } = await world();
  try {
    await wiki.markStale("跑步", "answered");
    await wiki.markStale("6月比赛", "answered");
    sent.length = 0;
    assert.equal(await runNight(p, D, { call: fake({ pageSummary: "已决定不跑半马，改跑 10 公里", storySummary: "作者决定不跑半马" }) }), "done");
    assert.match(sent.find((x) => x.label.startsWith("merge"))!.user, /跑步 \(topic\) \[STALE: the author answered/);
    assert.match(sent.find((x) => x.label.startsWith("stories"))!.user, /[STALE: the author answered a question about it\][\s\S]*· \[i_old0000001\]/);
    const pg = (await wiki.getPage("跑步"))!;
    assert.equal(pg.summary, "已决定不跑半马，改跑 10 公里"); // no state change tonight, yet rewritten: it was stale
    assert.equal(pg.stale, undefined);
    const st = (await wiki.getPage("6月比赛"))!;
    assert.equal(st.summary, "作者决定不跑半马"); // no new step tonight, yet rewritten
    assert.equal(st.stale, undefined);
    assert.equal((await readJsonStrict<any>(p.run(D))).review.staleOffered, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("without a mark, the same proposal is refused (no change on the page today); only a stale page may cite its own entries", () => {
  const draft = { date: D, items: [{ id: itemId(D, ITEM.sources, ITEM.text), ...ITEM }], entities: [] } as unknown as DailyDraft;
  const cand = (stale: boolean): Candidate => ({ slug: "跑步", title: "跑步", type: "topic", summary: "准备半马", authorOwned: false, entries: [], ...(stale ? { stale: "x", staleSources: ["chat:c:0"] } : {}) });
  const raw = (slug: string) => ({ pages: [{ slug, newTitle: "", newType: "topic" as const, links: [], summaryUpdate: { text: "新的现状", sources: ["chat:c:0"] }, conflicts: [], goal: null, pending: [] }], question: "" });
  assert.equal(planMerge(raw("跑步"), draft, [cand(true)], [], new Map(), "o").inputs[0]?.summary, "新的现状");
  assert.equal(planMerge(raw("跑步"), draft, [cand(false)], [], new Map(), "o").inputs[0]?.summary, undefined);
  // another page WITH a state change today (so only the citation rule can stop it) may not borrow 跑步's stale sources
  const dec = { id: itemId(D, ["chat:c:2"], "决定改跑 10 公里"), text: "决定改跑 10 公里", kind: "decided" as const, sources: ["chat:c:2"] };
  const draft2 = { ...draft, items: [...draft.items, dec] } as unknown as DailyDraft;
  const other: Candidate = { slug: "其他", title: "其他", type: "topic", summary: "", authorOwned: false, entries: [] };
  const withChange = (sources: string[]) => ({ pages: [{ slug: "其他", newTitle: "", newType: "topic" as const, links: [{ item: 1, change: "decision" as const }], summaryUpdate: { text: "新的现状", sources }, conflicts: [], goal: null, pending: [] }], question: "" });
  assert.equal(planMerge(withChange(["chat:c:2"]), draft2, [cand(true), other], [], new Map(), "o").inputs.find((i) => i.slug === "其他")?.summary, "新的现状"); // its own day's source: fine
  const plan = planMerge(withChange(["chat:c:0"]), draft2, [cand(true), other], [], new Map(), "o");
  assert.equal(plan.inputs.find((i) => i.slug === "其他")?.summary, undefined);
  assert.ok(plan.dropped.some((d) => d.why === "summary without valid sources"));
});

test("a daily item going away (the night undone) marks what rests on it; the author's close answer takes effect at once", async () => {
  const { dir, p, wiki } = await world();
  try {
    // a page and a story NOT written by that night (they survive its undo) that point at its item
    await wiki.upsertPage({ title: "膝盖", type: "topic", origin: "seed", timeline: [{ date: D0, text: "决定不跑半马", provenance: "inferred", sources: ["chat:c:0"], itemRef: { date: D0, itemId: "i_old0000001" } }] }, "t");
    await wiki.upsertStory({ title: "恢复", goal: "养好膝盖", beats: [{ date: D0, itemId: "i_old0000001", text: "决定不跑半马", sources: ["chat:c:0"], origin: "seed" }], origin: "seed" }, "t");
    await writeJsonAtomic(p.run(D0), { date: D0, runId: "r0", status: "done", reason: "x", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: "" });
    await undoNight(p, D0);
    assert.match((await wiki.getPage("膝盖"))!.stale!.why, /taken back or rewritten/);
    assert.match((await wiki.getPage("恢复"))!.stale!.why, /taken back or rewritten/);
    // close answers
    const s = (await wiki.getPage("恢复"))!;
    await wiki.proposeClose(s.slug, { kind: "dormant", reason: "21 天没有新进展", items: [], proposedAt: D, status: "open", origin: `nightly:${D}` });
    await wiki.saveDay({ date: D, summary: "", items: [], questions: [{ id: "q_close", date: D, kind: "close", slug: s.slug, text: "要收起吗？" }], answers: [], created_at: "" } as DayReview);
    const kept = await wiki.answerClose(D, "q_close", false);
    assert.deepEqual([kept.status, kept.closeProposal?.status], ["active", "dismissed"]);
    await wiki.proposeClose(s.slug, { kind: "reached", reason: "r", items: [], proposedAt: D, status: "open", origin: `nightly:${D}` });
    const done = await wiki.answerClose(D, "q_close", true);
    assert.deepEqual([done.status, done.closeProposal?.status], ["done", "accepted"]);
    assert.deepEqual((await wiki.getDay(D))!.answers.map((a) => a.answer), ["收起"]); // the latest answer is kept
    await assert.rejects(wiki.answerClose(D0, "q_run", true), /no close question/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
