import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planStories, type StoryContext, type StoryItem } from "../src/core/stories";
import { JsonWikiStore, beatKey, type WikiPage } from "../src/core/wikiStore";

// M4.2 phase C.3 (PLAN_M4_2 §14 v2): the model proposes story membership; code enforces the rules;
// the store keeps beats as snapshots, retracts them by night, follows re-runs, and lets the author
// confirm / remove / merge / split.

const it = (id: string, date: string, text: string, sources = [`s:${id}`]): StoryItem => ({ id, date, text, sources });
const contoso = it("i_e1", "2026-10-20", "Contoso HR 初面通过，发出附 MVP 的跟进邮件");
const tool = it("i_e2", "2026-10-18", "trip-plan-toolkit 修复 日期字段混用");
const site = it("i_t1", "2026-10-29", "按 Contoso 风格做 trip-plan-toolkit 官网");
const other = it("i_t2", "2026-10-29", "整理 README");
const story = (over: Partial<WikiPage> = {}): WikiPage => ({ slug: "申请-contoso", title: "申请 Contoso", type: "story", goal: "拿到 Contoso 的 offer", status: "active", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
  beats: [{ id: "b1", date: "2026-10-20", itemId: "i_e1", text: contoso.text, sources: contoso.sources, provenance: "inferred" }], ...over });
const ctx = (stories: WikiPage[] = []): StoryContext => ({ today: [site, other], earlier: [contoso, tool], stories });
const O = "nightly:2026-10-29";

test("new story: needs ≥2 items on ≥2 days incl. today; ≤2 per night; summary must cite its beats", () => {
  const r = planStories({ attach: [], newStories: [
    { title: "申请 Contoso", goal: "拿到 offer", items: ["i_e2", "i_e1", "i_t1"] },
    { title: "只有今天", goal: "x", items: ["i_t1", "i_t2"] },
    { title: "全是以前", goal: "x", items: ["i_e1", "i_e2"] },
    { title: "B", goal: "", items: ["i_e1", "i_t2"] }, { title: "C", goal: "", items: ["i_e2", "i_t2"] },
  ], summaries: [{ story: "申请 Contoso", text: "作者为申请 Contoso 做了工具和官网", items: ["i_e1", "i_t1"] }, { story: "B", text: "无引用", items: ["i_x"] }] }, ctx(), O);
  assert.deepEqual(r.writes.map((w) => w.title), ["申请 Contoso", "B"]);
  assert.deepEqual(r.writes[0]!.beats.map((b) => b.date), ["2026-10-18", "2026-10-20", "2026-10-29"], "oldest first");
  assert.equal(r.writes[0]!.summary, "作者为申请 Contoso 做了工具和官网");
  assert.equal(r.writes[1]!.summary, undefined);
  const why = r.dropped.map((d) => d.why).join("|");
  assert.match(why, /≥2 items on ≥2 days/);
  assert.match(why, /over 2 new stories/);
  assert.match(why, /cites no beat/);
});

test("attach: only today's items; never what the author removed; an item joins ≤2 stories", () => {
  const removed = story({ notRelated: [beatKey(other.sources)] });
  const s2 = story({ slug: "s2", title: "s2", beats: [{ id: "x", date: "2026-10-28", itemId: "i_t1", text: "", sources: [], provenance: "inferred" }] });
  const s3 = story({ slug: "s3", title: "s3", beats: [{ id: "y", date: "2026-10-28", itemId: "i_t1", text: "", sources: [], provenance: "inferred" }] });
  const r = planStories({ attach: [{ story: "申请-contoso", items: ["i_t1", "i_t2", "i_e2"] }, { story: "ghost", items: ["i_t1"] }], newStories: [], summaries: [] }, ctx([removed, s2, s3]), O);
  assert.equal(r.writes.length, 0, "i_t1 is already in 2 stories, i_t2 was removed by the author, i_e2 isn't today's");
  assert.match(r.dropped.map((d) => d.why).join("|"), /already in 2 stories.*removed it.*not one of today's.*unknown story/);
});

async function wiki() {
  return new JsonWikiStore(await fs.mkdtemp(path.join(os.tmpdir(), "story-")));
}
const beatIn = (i: StoryItem) => ({ date: i.date, itemId: i.id, text: i.text, sources: i.sources, origin: O });

test("store: beats dedup by item, all inferred; undo retracts the night; an author-confirmed beat survives", async () => {
  const w = await wiki();
  let pg = await w.upsertStory({ title: "申请 Contoso", goal: "offer", beats: [beatIn(contoso), beatIn(site), beatIn(site)], origin: O, summary: "so far", summarySources: ["s:i_e1"] }, "n");
  assert.equal(pg.beats!.length, 2);
  assert.ok(pg.beats!.every((b) => b.provenance === "inferred"));
  await w.storyAction(pg.slug, { op: "confirm", beatId: pg.beats![0]!.id });
  await w.retractOrigin(O);
  pg = (await w.getPage("申请-contoso"))!;
  assert.deepEqual(pg.beats!.map((b) => b.itemId), ["i_e1"]);
  assert.equal(pg.summary, "", "that night's summary reverted");
});

test("store: a removed beat is never re-added; re-run items are followed; an undone day orphans its beats", async () => {
  const w = await wiki();
  let pg = await w.upsertStory({ title: "s", goal: "g", beats: [beatIn(contoso), beatIn(site)], origin: O }, "n");
  await w.storyAction("s", { op: "remove", beatId: pg.beats!.find((b) => b.itemId === "i_t1")!.id });
  pg = await w.upsertStory({ title: "s", goal: "g", beats: [beatIn(site)], origin: "nightly:2026-10-30" }, "n");
  assert.equal(pg.beats!.filter((b) => !b.deleted).length, 1);
  // 10-20 re-run: the item got a new id/text but the same evidence → the beat follows it
  await w.reconcileBeats("2026-10-20", [{ id: "i_new", text: "Contoso HR 面通过（重写）", sources: contoso.sources }]);
  pg = (await w.getPage("s"))!;
  assert.deepEqual([pg.beats![0]!.itemId, pg.beats![0]!.text, !!pg.beats![0]!.orphaned], ["i_new", "Contoso HR 面通过（重写）", false]);
  await w.reconcileBeats("2026-10-20", []);
  assert.equal((await w.getPage("s"))!.beats![0]!.orphaned, true);
});

test("store: author can merge two stories and split one; an author-edited story summary becomes a conflict", async () => {
  const w = await wiki();
  await w.upsertStory({ title: "A", goal: "g", beats: [beatIn(contoso), beatIn(tool)], origin: O }, "n");
  await w.upsertStory({ title: "B", goal: "g", beats: [beatIn(site)], origin: O }, "n");
  const merged = await w.storyAction("b", { op: "merge", into: "a" });
  assert.equal(merged.beats!.length, 3);
  assert.equal(await w.getPage("b"), null);
  assert.equal(await w.isTombstoned("b"), false);
  await w.storyAction("a", { op: "split", beatIds: [merged.beats!.find((b) => b.itemId === "i_e2")!.id], title: "trip-plan 工具" });
  assert.deepEqual((await w.getPage("a"))!.beats!.map((b) => b.itemId), ["i_e1", "i_t1"]);
  assert.equal((await w.getPage("trip-plan-工具"))!.beats![0]!.provenance, "confirmed");
  await w.editPage("a", { summary: "我自己写的" });
  const pg = await w.upsertStory({ title: "A", goal: "g", beats: [beatIn(other)], origin: "nightly:2026-10-30", summary: "模型的新版本" }, "n");
  assert.equal(pg.summary, "我自己写的");
  assert.equal(pg.conflicts![0]!.now, "模型的新版本");
});

test("caps from the real replay: ≤3 new beats per story per night, ≤6 in a new story; ids stripped from summaries", async () => {
  const { MAX_BEATS_PER_NIGHT, stripItemIds } = await import("../src/core/stories");
  const today = Array.from({ length: 5 }, (_, n) => it(`i_t${n}`, "2026-10-29", `今天 ${n}`));
  const c: StoryContext = { today, earlier: [contoso, tool], stories: [story()] };
  const r = planStories({ attach: [{ story: "申请-contoso", items: today.map((x) => x.id) }], newStories: [], summaries: [] }, c, O);
  assert.equal(r.writes[0]!.beats.length, MAX_BEATS_PER_NIGHT);
  const many = Array.from({ length: 9 }, (_, n) => it(`i_e9${n}`, `2026-10-1${n}`, `以前 ${n}`));
  const r2 = planStories({ attach: [], newStories: [{ title: "长线", goal: "g", items: [...many.map((x) => x.id), "i_t0"] }], summaries: [] }, { today, earlier: many, stories: [] }, O);
  assert.equal(r2.writes[0]!.beats.length, 6);
  assert.equal(stripItemIds("10/27 作者退出 Ten 面试（i_076790fbd1, i_8b929eb91a）。随后 (i_3e3df94128) 继续。"), "10/27 作者退出 Ten 面试。随后继续。");
});
