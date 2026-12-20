import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { itemTopics, planStories, storyContext, type StoryContext, type StoryItem } from "../src/core/stories";
import { NightlyPaths, runNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { itemId, type DailyDraft, type ParseCall } from "../src/core/dailyReview";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";

// 32 §1 (WP-M round 2): a story step's reason / next step is put under it BY CODE, from the step's own day — the model
// listing them (blind pick (b), 9306f4b) never happened with the real model in after4. Fictional data, scripted fake
// models, temp folders. Proves: with the model listing NO context, (a) a stuck / learned / next item from the same record
// as the step, and (c) a stuck / next item of the same topic (today: the day review's entities; earlier days: the pages
// pointing at both) are put under the step, ≤2, on BOTH write paths; never another day's item, a learned item by topic
// alone, an item that is a step of the line (or points at the same daily item), an item used twice in a line, or a held
// record; stored steps are not back-filled. Does NOT prove the real model's output is better — that needs the paid run.

const D = "2026-05-13";
const E = "2026-05-05";
const si = (id: string, date: string, kind: StoryItem["kind"], src = id, text = id): StoryItem => ({ id, date, text, sources: [src], kind });
const story = (o: Partial<WikiPage> = {}): WikiPage => ({ slug: "菜园经费", title: "菜园经费", type: "story", status: "active", goal: "给菜园筹到钱", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "2026-05-01T10:00:00Z", updated_at: "", beats: [], ...o });
const none = { attach: [], newStories: [], summaries: [] };

test("attach: the model lists only the milestone — same-record and same-topic reasons / next steps go under it by code", () => {
  const ctx: StoryContext = {
    today: [
      si("dec", D, "decided", "rec1", "决定改为众筹"),
      si("why", D, "stuck", "rec1", "基金没批下来"), // (a) same record
      si("lrn", D, "learned", "rec3", "邻居都愿意出钱"), // learned of the same topic only: not by topic
      si("nxt", D, "next", "rec2", "做一张认领表"), // (c) same topic
      si("oth", D, "next", "rec4", "周五交作业"), // another topic
    ],
    earlier: [si("old", E, "next", "rec5", "写申请书")], // another day
    stories: [story()],
    topics: { dec: ["e:菜园"], nxt: ["e:菜园"], lrn: ["e:菜园"], oth: ["e:学校"], old: ["e:菜园"] },
  };
  const r = planStories({ ...none, attach: [{ story: "菜园经费", items: ["dec"] }] }, ctx, `nightly:${D}`);
  assert.deepEqual(r.writes[0]!.beats.map((b) => [b.itemId, b.context?.map((c) => c.itemId)]), [["dec", ["why", "nxt"]]]);
  assert.deepEqual(r.writes[0]!.beats[0]!.context![1], { itemId: "nxt", kind: "next", text: "做一张认领表", sources: ["rec2"] }); // the daily item's own words and sources
});

test("itemTopics: from each day's own review (entities), keyed by day — today's draft and stored earlier drafts", () => {
  const dr = (date: string, ids: string[], entities: { title: string; items: number[] }[]) => ({ date, items: ids.map((id) => ({ id })), entities }) as unknown as DailyDraft;
  const topics = itemTopics(dr(D, ["o"], [{ title: "菜园", items: [0] }]), [dr(E, ["e1", "e2"], [{ title: "社区基金", items: [0, 1] }])]);
  assert.deepEqual({ ...topics }, { o: [`e:${D}|菜园`], e1: [`e:${E}|社区基金`], e2: [`e:${E}|社区基金`] });
});

test("new story: an earlier day's step takes its OWN day's next step of the same topic", () => {
  const topics = { e1: ["t"], e2: ["t"], e3: ["t"] }; // e3: the same topic key on another day — the day check alone stops it
  const ctx: StoryContext = { today: [si("o", D, "outcome")], earlier: [si("e1", E, "decided"), si("e2", E, "next", "r2", "写申请书"), si("e3", "2026-05-06", "next")], stories: [], topics };
  const r = planStories({ ...none, newStories: [{ title: "菜园经费", goal: "g", items: ["e1", "o"] }] }, ctx, `nightly:${D}`);
  assert.deepEqual(r.writes[0]!.beats.map((b) => [b.itemId, b.context?.map((c) => c.itemId)]), [["e1", ["e2"]], ["o", undefined]]);
});

test("never: a step of the line as context, an item twice in a line, a held record, more than 2; stored steps not back-filled", () => {
  const held = (s: string[] | undefined) => !!s?.includes("held");
  const existing = story({ beats: [{ id: "b0", date: D, itemId: "s0", text: "s0", sources: ["r0"], provenance: "inferred", context: [{ itemId: "c0", kind: "next", text: "c0", sources: ["r0"] }] }] });
  const ctx: StoryContext = {
    today: [si("s0", D, "decided", "r0"), si("c0", D, "next", "r0"), si("d1", D, "decided", "r1"), si("d2", D, "outcome", "r1"), si("st", D, "stuck", "r1"), { ...si("h", D, "next"), sources: ["r1", "held"] }, si("n1", D, "next", "r1"), si("n2", D, "next", "r1")],
    earlier: [], stories: [existing], held,
    topics: { d1: ["e:t"], d2: ["e:t"], h: ["e:t"], c0: ["e:t"] }, // c0: same topic as d2, but already under the stored step
  };
  const r = planStories({ ...none, attach: [{ story: "菜园经费", items: ["d1", "d2", "st"] }] }, ctx, `nightly:${D}`);
  const w = r.writes[0]!;
  // st (stuck) is tonight's one turning point: a step, so never context; c0 is the stored step's context already; h is held
  assert.deepEqual(w.beats.map((b) => [b.itemId, b.context?.map((c) => c.itemId)]), [["d1", ["n1", "n2"]], ["d2", undefined], ["st", undefined]]);
  assert.equal(w.beats.find((b) => b.itemId === "s0"), undefined); // the stored step is not re-written (no back-fill)
});

test("storyContext: an earlier held record is neither sent to C nor put under a step; a clean one of the same day and topic is", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-held-"));
  try {
    const wiki = new JsonWikiStore(dir);
    await wiki.saveDay({ date: E, summary: "", items: [
      { id: "i_e000000001", text: "决定申请社区基金", kind: "decided", sources: ["r1"] },
      { id: "i_e000000002", text: "HELD-NEXT 关掉记忆的项目里的下一步", kind: "next", sources: ["secret"] },
      { id: "i_e000000003", text: "写申请书", kind: "next", sources: ["r3"] },
    ], questions: [], answers: [], created_at: "" } as DayReview);
    const earlierDraft = { date: E, items: [{ id: "i_e000000001" }, { id: "i_e000000002" }, { id: "i_e000000003" }], entities: [{ title: "社区基金", type: "project", items: [0, 1, 2] }] } as unknown as DailyDraft;
    const draft = { date: D, model: "m", summary: "", summarySources: [], items: [{ id: "i_t000000001", text: "基金没批", kind: "outcome", sources: ["r9"] }], observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0 } as DailyDraft;
    const { storyContext, storyPrompt } = await import("../src/core/stories");
    const ctx = await storyContext(wiki, draft, (s) => !!s?.includes("secret"), `nightly:${D}`, async (d) => (d === E ? earlierDraft : null));
    assert.ok(!storyPrompt(ctx, D).includes("HELD-NEXT"), "the held record is not sent to C");
    assert.deepEqual(ctx.topics?.["i_e000000002"], [`e:${E}|社区基金`]); // known as same-topic — and still never used
    const r = planStories({ ...none, newStories: [{ title: "菜园经费", goal: "g", items: ["i_e000000001", "i_t000000001"] }] }, ctx, `nightly:${D}`);
    assert.deepEqual(r.writes[0]!.beats[0]!.context?.map((c) => c.text), ["写申请书"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- end to end through runNight: the fake C lists only the milestone; the stored step carries its context

test("runNight: the model lists no context — the stored step still carries the same day's reason and next step", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-night-"));
  try {
    const p = new NightlyPaths(dir);
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    const tr = (id: string, text: string): Trace => ({ id, source: "assistant", at: `${D}T11:00:00.000Z`, text, untrusted: false, meta: { session: "c" } });
    const traces = [tr("chat:c:1", "author said: 基金没批下来，决定改成众筹"), tr("chat:c:2", "author said: 明天做一张认领表"), tr("chat:c:3", "author said: 周五交作业")];
    const day: DayTraces = { date: D, collectedAt: "", traces, sources: [] };
    await writeJsonAtomic(p.traces(D), day);
    await writeJsonAtomic(p.run(D), { date: D, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
    await wiki.saveDay({ date: E, summary: "", items: [{ id: "i_early00001", text: "决定申请社区基金", kind: "decided", sources: ["chat:c:0"] }], questions: [], answers: [], created_at: "" } as DayReview);
    await wiki.upsertStory({ title: "菜园经费", goal: "给菜园筹到钱", beats: [{ date: E, itemId: "i_early00001", text: "决定申请社区基金", sources: ["chat:c:0"], origin: `nightly:${E}` }], origin: `nightly:${E}` }, "t");
    const items = [
      { text: "决定改成众筹", kind: "decided" as const, sources: ["chat:c:1"] },
      { text: "基金没批下来", kind: "stuck" as const, sources: ["chat:c:1"] },
      { text: "明天做一张认领表", kind: "next" as const, sources: ["chat:c:2"] },
      { text: "周五交作业", kind: "next" as const, sources: ["chat:c:3"] },
    ];
    const dec = itemId(D, items[0]!.sources, items[0]!.text);
    const call: ParseCall = (async ({ label }: { label: string }) => {
      const u = { input_tokens: 0, output_tokens: 0 };
      if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items, entities: [{ title: "菜园", type: "topic", items: [0, 1, 2] }, { title: "学校", type: "topic", items: [3] }] }, usage: u };
      if (label.startsWith("merge")) return { parsed: { pages: [], question: "" }, usage: u };
      return { parsed: { attach: [{ story: "菜园经费", items: [dec] }], newStories: [], summaries: [], close: [] }, usage: u };
    }) as any;
    assert.equal(await runNight(p, D, { call }), "done");
    const step = (await wiki.getPage("菜园经费"))!.beats!.find((b) => b.itemId === dec)!;
    assert.deepEqual(step.context?.map((c) => [c.kind, c.text]), [["stuck", "基金没批下来"], ["next", "明天做一张认领表"]]);
    assert.equal((await wiki.getPage("菜园经费"))!.beats!.find((b) => b.itemId === "i_early00001")!.context, undefined); // no back-fill
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("mem-02 p1 regression: an item sharing only a broad topic (the project) with a step is not its context", () => {
  // the 03-02 shape: A grouped the time-zone decision, the talk decision and the talk's next step under "tally";
  // the next step is also "大会投稿", which the time-zone step is not
  const ctx: StoryContext = {
    today: [si("tz", D, "decided", "cc:s1"), si("talk", D, "decided", "chat:12"), si("outline", D, "next", "chat:14", "下一步先写出投稿大纲")],
    earlier: [], stories: [story({ slug: "时区", title: "时区" }), story({ slug: "投稿", title: "投稿" })],
    topics: { tz: ["e:tally", "e:时区处理"], talk: ["e:tally", "e:大会投稿"], outline: ["e:tally", "e:大会投稿"] },
  };
  const r = planStories({ ...none, attach: [{ story: "时区", items: ["tz"] }, { story: "投稿", items: ["talk"] }] }, ctx, `nightly:${D}`);
  const ctxOf = (slug: string) => r.writes.find((w) => w.slug === slug)!.beats[0]!.context?.map((c) => c.text);
  assert.equal(ctxOf("时区"), undefined, "not under the time-zone step");
  assert.deepEqual(ctxOf("投稿"), ["下一步先写出投稿大纲"], "still under the talk step");
});

test("mem-02 p1 regression, through storyContext: a later night's new story — the earlier day's pages all point at the project, the day's review tells the topics apart", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-p1-"));
  try {
    const wiki = new JsonWikiStore(dir);
    const P = "2026-03-02", N = "2026-03-12";
    const items = [
      { id: "i_tz00000001", text: "最终按用户时区解析没有时区的日期", kind: "decided" as const, sources: ["cc:s1-a1"] },
      { id: "i_tk00000001", text: "打算向大会投稿讲 tally 的设计", kind: "decided" as const, sources: ["chat:12"] },
      { id: "i_ol00000001", text: "下一步先写出投稿大纲", kind: "next" as const, sources: ["chat:14"] },
    ];
    await wiki.saveDay({ date: P, summary: "", items, questions: [], answers: [], created_at: "" } as DayReview);
    // what B did on 03-02: every item on ONE page, the project (the coarse pointer that made them look like one topic)
    await wiki.upsertPage({ title: "tally", type: "project", origin: `nightly:${P}`, related: items.map((i) => ({ date: P, itemId: i.id })) }, "t");
    const review = { date: P, items, entities: [{ title: "tally", type: "project", items: [0, 1, 2] }, { title: "时区处理", type: "concept", items: [0] }, { title: "大会投稿", type: "topic", items: [1, 2] }] } as unknown as DailyDraft;
    const today = { date: N, model: "m", summary: "", summarySources: [], items: [{ id: "i_n000000001", text: "改完后时区测试全部通过", kind: "outcome", sources: ["chat:n"] }], observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0 } as DailyDraft;
    const raw = { ...none, newStories: [{ title: "统一时区处理", goal: "g", items: ["i_tz00000001", "i_n000000001"] }, { title: "大会投稿", goal: "g", items: ["i_tk00000001", "i_n000000001"] }] };
    const ctx = await storyContext(wiki, today, undefined, `nightly:${N}`, async (d) => (d === P ? review : null));
    const r = planStories(raw, ctx, `nightly:${N}`);
    const first = (t: string) => r.writes.find((w) => w.title === t)!.beats.find((b) => b.date === P)!.context?.map((c) => c.text);
    assert.equal(first("统一时区处理"), undefined, "the talk's next step is not under the time-zone step");
    assert.deepEqual(first("大会投稿"), ["下一步先写出投稿大纲"], "it is under the talk step");
    const noReview = planStories(raw, await storyContext(wiki, today, undefined, `nightly:${N}`, async () => null), `nightly:${N}`);
    assert.equal(noReview.writes.find((w) => w.title === "统一时区处理")!.beats.find((b) => b.date === P)!.context, undefined, "no stored review: no same-topic context at all");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
