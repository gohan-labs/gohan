import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, readJsonStrict, runNight, writeJsonAtomic, type RunRecord } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { itemId, type ParseCall } from "../src/core/dailyReview";
import { planStories } from "../src/core/stories";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

// 30 §1.1 — existing defects D1, D2, D4, fixed in WP-M step 2. Fictional data in temp folders, a scripted fake model; no
// key, no network. Proves: D4 a new story named like an existing page is dropped at planning, and one created by B the
// same night is skipped at writing — the night completes either way; D2 an empty re-review clears the old daily page but
// keeps the author's answers; D1 a beat is re-pointed only to a single candidate and never when the author confirmed it.

const D = "2026-04-11";
const EARLIER = "2026-04-10";
const T: Trace = { id: "chat:c:1", source: "assistant", at: `${D}T10:00:00.000Z`, text: "author said: 决定租这套房", untrusted: false, meta: { session: "c" } };
const TODAY_ITEM = { text: "决定租这套房", kind: "decided" as const, sources: [T.id] };
const TODAY_ID = itemId(D, TODAY_ITEM.sources, TODAY_ITEM.text);
const z = { input_tokens: 0, output_tokens: 0 };

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memdef-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day: DayTraces = { date: D, collectedAt: "", traces: [T], sources: [] };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  const earlier: DayReview = { date: EARLIER, summary: "看房", items: [{ id: "i_aaaaaaaaaa", text: "决定在这个区找房", kind: "decided", sources: ["chat:c:0"] }], questions: [], answers: [], created_at: "" };
  await wiki.saveDay(earlier);
  return { dir, p, wiki };
}
const script = (o: { mergeNewPage?: boolean; daily?: any }): ParseCall => (async ({ label }: { label: string }) => {
  if (label.startsWith("daily")) return { parsed: o.daily ?? { noteworthy: true, summary: "决定租房", items: [TODAY_ITEM], entities: [{ title: "租房", type: "topic", items: [0] }] }, usage: z };
  if (label.startsWith("merge")) return { parsed: { pages: o.mergeNewPage ? [{ slug: "", newTitle: "租房", newType: "topic", timeline: [{ text: "决定租这套房", sources: [T.id] }], summaryUpdate: null, conflicts: [], goal: null, pending: [] }] : [], question: "" }, usage: z };
  if (label.startsWith("stories")) return { parsed: { attach: [], newStories: [{ title: "租房", goal: "搬到新家", items: ["i_aaaaaaaaaa", TODAY_ID] }], summaries: [] }, usage: z };
  throw new Error(label);
}) as any;

test("D4 at planning: a new story whose name an existing page already has is dropped; the night completes", async () => {
  const { dir, p, wiki } = await setup();
  try {
    await wiki.upsertPage({ title: "租房", type: "topic", origin: "nightly:2026-04-07", timeline: [{ date: "2026-04-07", text: "看房", provenance: "inferred", sources: ["x"] }] }, "earlier night");
    assert.equal(await runNight(p, D, { call: script({}) }), "done");
    const rec = (await readJsonStrict<RunRecord>(p.run(D)))!;
    assert.equal(rec.review!.storyDropped, 1);
    assert.equal(rec.review!.writeSkipped, undefined);
    assert.equal((await wiki.getPage("租房"))!.type, "topic");
    assert.equal((await wiki.getDay(D))!.items.length, 1); // the night's own work is kept
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("D4 at writing: B creates a topic page and C a story of the same name in ONE night — the story is skipped, the night completes", async () => {
  const { dir, p, wiki } = await setup();
  try {
    assert.equal(await runNight(p, D, { call: script({ mergeNewPage: true }) }), "done");
    const rec = (await readJsonStrict<RunRecord>(p.run(D)))!;
    assert.deepEqual(rec.review!.writeSkipped, ["租房"]);
    assert.equal((await wiki.getPage("租房"))!.type, "topic");
    assert.equal((await wiki.getDay(D))!.items.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("D4 planner unit: takenSlugs blocks the name, active stories still say 'attach instead'", () => {
  const r = planStories({ attach: [], newStories: [{ title: "租房", goal: "g", items: ["a", "b"] }], summaries: [] },
    { today: [{ id: "b", date: D, text: "t", sources: ["s2"] }], earlier: [{ id: "a", date: EARLIER, text: "t", sources: ["s1"] }], stories: [], takenSlugs: ["租房"] }, "nightly:x");
  assert.deepEqual(r.dropped, [{ what: "租房", why: "another page already has this name" }]);
  assert.equal(r.writes.length, 0);
});

test("D2: an empty re-review clears the old daily page's items and summary, keeping the author's answers", async () => {
  const { dir, p, wiki } = await setup();
  try {
    assert.equal(await runNight(p, D, { call: script({}) }), "done");
    const q = (await wiki.getDay(D))!;
    assert.equal(q.items.length, 1);
    await wiki.saveDay({ ...q, questions: [{ id: "q_1", date: D, kind: "open", text: "签了吗？" }] });
    await wiki.answerDay(D, "q_1", "签了");
    const empty = { noteworthy: false, summary: "", items: [], entities: [] };
    assert.equal(await runNight(p, D, { call: script({ daily: empty }), force: true }), "done");
    const after = (await wiki.getDay(D))!;
    assert.equal(after.items.length, 0);
    assert.equal(after.summary, "");
    assert.deepEqual(after.answers.map((a) => a.answer), ["签了"]);
    assert.ok(after.questions.some((x) => typeof x !== "string" && x.id === "q_1"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("D1: a beat is re-pointed only to the ONE item sharing a source, and never when the author confirmed it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memdef-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  try {
    const beat = (itemId: string, src: string) => ({ date: D, itemId, text: "旧的说法", sources: [src], origin: "nightly:2026-04-11" });
    const s = await wiki.upsertStory({ title: "求职", goal: "找工作", beats: [beat("i_old000001", "sess:1"), beat("i_old000002", "sess:2"), beat("i_old000003", "sess:3")], origin: "nightly:2026-04-11" }, "t");
    const confirmed = s.beats!.find((b) => b.itemId === "i_old000003")!;
    await wiki.storyAction(s.slug, { op: "confirm", beatId: confirmed.id });
    // the day was re-reviewed: new items (new ids). sess:1 → two candidates; sess:2 → one; sess:3 → one, but confirmed
    await wiki.reconcileBeats(D, [
      { id: "i_new000001", text: "决定投递", sources: ["sess:1"] },
      { id: "i_new000002", text: "收到拒信", sources: ["sess:1"] },
      { id: "i_new000003", text: "改好了作品集", sources: ["sess:2"] },
      { id: "i_new000004", text: "别的事", sources: ["sess:3"] },
    ]);
    const b = (await wiki.getPage(s.slug))!.beats!;
    const by = (src: string) => b.find((x) => x.sources.includes(src))!;
    assert.equal(by("sess:1").itemId, "i_old000001");
    assert.equal(by("sess:1").orphaned, true);
    assert.equal(by("sess:2").itemId, "i_new000003");
    assert.equal(by("sess:2").text, "改好了作品集");
    assert.equal(by("sess:2").orphaned, false);
    assert.equal(by("sess:3").itemId, "i_old000003");
    assert.equal(by("sess:3").text, "旧的说法");
    assert.equal(by("sess:3").orphaned, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
