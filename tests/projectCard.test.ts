import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonWikiStore, type WikiPage } from "../src/core/wikiStore";
import { projectCard, changeBy, CARD_MAX_CHANGES } from "../src/core/projectCard";
import { planMerge, MAX_NEW_PAGES, MAX_PENDING, MERGE_SYSTEM, MergeSchema, type Candidate, type MergeRawWithCards } from "../src/core/wikiMerge";
import type { DailyDraft } from "../src/core/dailyReview";
import type { Trace } from "../src/core/traces";

// S6 project cards (docs/gohan/16 §4.3, §13 B13): 目标 = goal, 现状 = summary, 最近变化 computed by code,
// 等我处理 = cited pending[], lastSeenAt. Old pages read as 「暂无」; the author's edits win. All data invented.

process.env.TZ = "Europe/London";
const fresh = async () => new JsonWikiStore(await fs.mkdtemp(path.join(os.tmpdir(), "wiki-card-")));
const page = (over: Partial<WikiPage> = {}): WikiPage => ({ slug: "p", title: "p", type: "project", summary: "", summaryProvenance: "observed", summarySources: [], timeline: [], links: [], created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", ...over });

// ---- the card itself (pure) ----

test("a page written before cards existed: goal / pending are empty, 最近变化 = last 7 days by date", () => {
  const legacy = page({ summary: "旧概述", timeline: [
    { id: "e1", date: "2026-11-09", text: "新的", provenance: "inferred", sources: ["cc:a"], origin: "nightly:2026-11-09" },
    { id: "e2", date: "2026-11-04", text: "第七天", provenance: "observed", sources: ["git:x:1"], origin: "seed" },
    { id: "e3", date: "2026-11-03", text: "八天前", provenance: "observed", sources: ["git:x:2"] },
    { id: "e4", date: "2026-11-08", text: "删掉的", provenance: "inferred", sources: ["cc:b"], deleted: true },
  ] });
  const c = projectCard(legacy, [], "2026-11-10");
  assert.equal(c.goal, null);
  assert.deepEqual(c.pending, []);
  assert.equal(c.lastSeenAt, null);
  assert.deepEqual(c.changesSince, { kind: "week", from: "2026-11-04" });
  assert.deepEqual(c.changes.map((x) => [x.text, x.by]), [["新的", "assistant"], ["第七天", "records"]]);
  assert.equal(c.status?.text, "旧概述");
});

test("最近变化 after a visit: only what was written since (legacy entries by day); who changed it", () => {
  const pg = page({
    lastSeenAt: "2026-11-08T10:00:00.000Z",
    summary: "现状 v2", summaryAt: "2026-11-09T23:10:00.000Z", summaryProvenance: "inferred", summaryOrigin: "nightly:2026-11-09", summarySources: ["cc:a"],
    timeline: [
      { id: "n1", date: "2026-11-09", text: "夜里写的", provenance: "inferred", sources: ["cc:a"], origin: "nightly:2026-11-09", addedAt: "2026-11-09T23:10:00.000Z" },
      { id: "n2", date: "2026-11-09", text: "作者改过", provenance: "confirmed", userEdited: true, sources: ["cc:b"], addedAt: "2026-11-09T23:10:00.000Z" },
      { id: "o1", date: "2026-11-08", text: "看之前写的", provenance: "inferred", sources: ["cc:c"], addedAt: "2026-11-08T09:00:00.000Z" },
      { id: "l1", date: "2026-11-08", text: "旧条目同一天", provenance: "observed", sources: ["git:x:1"] },
      { id: "l2", date: "2026-11-09", text: "旧条目第二天", provenance: "observed", sources: ["git:x:2"] },
    ],
    pending: [
      { id: "q1", date: "2026-11-09", text: "要不要换数据库", sources: ["cc:a"], status: "open", addedAt: "2026-11-09T23:10:00.000Z", origin: "nightly:2026-11-09" },
      { id: "q2", date: "2026-11-09", text: "已处理", sources: ["cc:a"], status: "done", addedAt: "2026-11-09T23:10:00.000Z" },
    ],
  });
  const c = projectCard(pg, [], "2026-11-10");
  assert.deepEqual(c.changesSince, { kind: "seen", at: "2026-11-08T10:00:00.000Z" });
  const got = c.changes.map((x) => `${x.kind}:${x.text}:${x.by}`).sort();
  assert.deepEqual(got, ["entry:作者改过:author", "entry:夜里写的:assistant", "entry:旧条目第二天:records", "pending:要不要换数据库:assistant", "summary:现状 v2:assistant"]);
  assert.deepEqual(c.pending.map((q) => q.id), ["q1"], "only open items are 等我处理");
});

test("最近变化 is capped; the rest is counted", () => {
  const timeline = Array.from({ length: 12 }, (_, i) => ({ id: `e${i}`, date: "2026-11-09", text: `t${i}`, provenance: "inferred" as const, sources: ["cc:a"], addedAt: "2026-11-09T23:00:00Z" }));
  const c = projectCard(page({ timeline }), [], "2026-11-10");
  assert.equal(c.changes.length, CARD_MAX_CHANGES);
  assert.equal(c.changesMore, 12 - CARD_MAX_CHANGES);
});

test("故事线: stories sharing a record with the page, or linked either way; deleted beats don't count", () => {
  const pg = page({ slug: "alpha", links: ["s-link"], timeline: [{ id: "e", date: "2026-11-09", text: "x", provenance: "inferred", sources: ["cc:a", "git:x:1"] }] });
  const story = (slug: string, over: Partial<WikiPage>) => page({ slug, title: slug.toUpperCase(), type: "story", ...over });
  const stories = [
    story("s-shared", { beats: [{ id: "b", date: "2026-11-09", itemId: "i", text: "", sources: ["git:x:1"], provenance: "inferred" }] }),
    story("s-link", {}),
    story("s-back", { links: ["alpha"] }),
    story("s-gone", { beats: [{ id: "b", date: "2026-11-09", itemId: "i", text: "", sources: ["cc:a"], provenance: "inferred", deleted: true }] }),
    story("s-other", { beats: [{ id: "b", date: "2026-11-09", itemId: "i", text: "", sources: ["cc:zzz"], provenance: "inferred" }] }),
  ];
  assert.deepEqual(projectCard(pg, stories, "2026-11-10").stories.map((s) => s.slug), ["s-shared", "s-link", "s-back"]);
});

test("changeBy: author > nightly assistant > records", () => {
  assert.equal(changeBy({ userEdited: true, origin: "nightly:2026-11-09" }), "author");
  assert.equal(changeBy({ provenance: "confirmed" }), "author");
  assert.equal(changeBy({ provenance: "inferred", origin: "nightly:2026-11-09" }), "assistant");
  assert.equal(changeBy({ provenance: "observed", origin: "seed" }), "records");
  assert.equal(changeBy({ provenance: "inferred" }), "assistant");
});

// ---- the store ----

test("THE AUTHOR'S GOAL WINS: a pipeline goal never replaces one the author wrote or confirmed", async () => {
  const w = await fresh();
  let pg = await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-08", goal: { text: "模型写的目标 v1", sources: ["cc:a"] } }, "t");
  assert.equal(pg.goal, "模型写的目标 v1");
  assert.equal(pg.goalProvenance, "inferred");
  await w.editPage("alpha", { goal: "我自己的目标" });
  pg = await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-09", goal: { text: "模型写的目标 v2", sources: ["cc:b"] } }, "t");
  assert.equal(pg.goal, "我自己的目标");
  assert.equal(pg.goalProvenance, "confirmed");
  // confirm without editing locks it too
  await w.upsertPage({ title: "beta", type: "project", origin: "nightly:2026-11-08", goal: { text: "beta 目标", sources: ["cc:a"] } }, "t");
  await w.confirm("beta", "goal");
  pg = await w.upsertPage({ title: "beta", type: "project", origin: "nightly:2026-11-09", goal: { text: "改掉", sources: ["cc:b"] } }, "t");
  assert.equal(pg.goal, "beta 目标");
});

test("a story's goal is not touched by a project goal input", async () => {
  const w = await fresh();
  await w.upsertStory({ title: "线", goal: "故事线目标", beats: [], origin: "nightly:2026-11-08" }, "t");
  const pg = await w.upsertPage({ title: "线", type: "story", goal: { text: "不该写进来", sources: ["cc:a"] } }, "t");
  assert.equal(pg.goal, "故事线目标");
});

test("等我处理: cited only, deduplicated, a closed item never comes back; reopen works", async () => {
  const w = await fresh();
  const q = (text: string, sources = ["cc:a"]) => ({ date: "2026-11-09", text, sources });
  let pg = await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-09", pending: [q("决定用哪个数据库"), q("没来源", []), q("决定用哪个数据库。")] }, "t");
  assert.deepEqual(pg.pending!.map((x) => [x.text, x.status]), [["决定用哪个数据库", "open"]]);
  const id = pg.pending![0]!.id;
  await w.pendingAction("alpha", id, "dismiss");
  pg = await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-10", pending: [q("决定用哪个数据库"), q("要不要决定用哪个数据库？", ["cc:a"]), q("审阅 PR", ["git:x:1"])] }, "t");
  assert.deepEqual(pg.pending!.map((x) => [x.text, x.status]), [["决定用哪个数据库", "dismissed"], ["审阅 PR", "open"]]);
  assert.equal(pg.authorTouched, true);
  pg = await w.pendingAction("alpha", id, "reopen");
  assert.equal(pg.pending!.find((x) => x.id === id)!.status, "open");
  await assert.rejects(w.pendingAction("alpha", "p_nope", "done"));
});

test("lastSeenAt: looking is not editing — updated_at and authorTouched stay; it only moves forward", async () => {
  const w = await fresh();
  const before = await w.upsertPage({ title: "alpha", type: "project", summary: "s", timeline: [{ date: "2026-11-09", text: "x", provenance: "observed", sources: ["git:x:1"] }] }, "t");
  let pg = await w.markSeen("alpha", "2026-11-10T08:00:00.000Z");
  assert.equal(pg.lastSeenAt, "2026-11-10T08:00:00.000Z");
  assert.equal(pg.updated_at, before.updated_at);
  assert.equal(pg.authorTouched, undefined);
  pg = await w.markSeen("alpha", "2026-11-09T08:00:00.000Z");
  assert.equal(pg.lastSeenAt, "2026-11-10T08:00:00.000Z");
  assert.ok(pg.timeline[0]!.addedAt, "new entries carry their write time");
  assert.ok(pg.summaryAt, "a summary change carries its time");
});

test("undo of a night takes back its goal (falling back to the previous one) and its still-open pending items", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-08", goal: { text: "目标一", sources: ["cc:a"] }, timeline: [{ date: "2026-11-08", text: "x", provenance: "inferred", sources: ["cc:a"] }] }, "t");
  let pg = await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-09", goal: { text: "目标二", sources: ["cc:b"] }, pending: [{ date: "2026-11-09", text: "开着的", sources: ["cc:b"] }, { date: "2026-11-09", text: "已处理的", sources: ["cc:c"] }] }, "t");
  await w.pendingAction("alpha", pg.pending!.find((q) => q.text === "已处理的")!.id, "done");
  await w.retractOrigin("nightly:2026-11-09");
  pg = (await w.getPage("alpha"))!;
  assert.equal(pg.goal, "目标一");
  assert.equal(pg.goalOrigin, "nightly:2026-11-08");
  assert.deepEqual(pg.pending!.map((q) => q.text), ["已处理的"], "the author's closed item stays");
  await w.retractOrigin("nightly:2026-11-08");
  assert.equal((await w.getPage("alpha"))!.goal, undefined);
});

test("purge: a goal / open pending item derived only from purged sources goes; the author's words stay", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-11-09", goal: { text: "只来自 cc", sources: ["cc:a"] }, pending: [{ date: "2026-11-09", text: "只来自 cc", sources: ["cc:a"] }, { date: "2026-11-09", text: "混合", sources: ["cc:a", "git:x:1"] }], timeline: [{ date: "2026-11-09", text: "t", provenance: "observed", sources: ["git:x:1"] }] }, "t");
  await w.upsertPage({ title: "beta", type: "project", goal: { text: "作者的", sources: ["cc:a"] } }, "t");
  await w.editPage("beta", { goal: "作者的" });
  await w.purgeDerived((s) => s.startsWith("cc:"));
  const a = (await w.getPage("alpha"))!, b = (await w.getPage("beta"))!;
  assert.equal(a.goal, undefined);
  assert.deepEqual(a.pending!.map((q) => [q.text, q.sources]), [["混合", ["git:x:1"]]]);
  assert.equal(b.goal, "作者的");
  assert.deepEqual(b.goalSources, []);
});

test("a page file with a malformed pending[] is treated as broken, not silently rewritten", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "alpha", type: "project" }, "t");
  const file = path.join((w as any).root, "pages", "alpha.json");
  const pg = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...pg, pending: [{ id: 1 }] }));
  await assert.rejects(w.upsertPage({ title: "alpha", type: "project", goal: { text: "x", sources: ["cc:a"] } }, "t"), /corrupt/);
});

// ---- planMerge: unchanged without the new fields; cited and capped with them ----

const D = "2026-10-28";
const draft = (): DailyDraft => ({
  date: D, model: "m", summary: "s", summarySources: ["git:a:1"], observed: [], dropped: [], traceChars: 0, tracesOmitted: 0,
  items: [{ id: "i_1", text: "决定云端用 Postgres", kind: "decided", sources: ["cc:u1"] }, { id: "i_2", text: "修好上传端口", kind: "did", sources: ["git:a:1"] }],
  entities: [{ title: "alpha", type: "project", items: [0, 1] }],
});
const cands: Candidate[] = [{ slug: "alpha", title: "alpha", type: "project", summary: "本地 JSON 存储，云端用 SQLite", authorOwned: true, entries: [{ id: "e_old", date: "2026-10-20", text: "用 SQLite", provenance: "confirmed" }] },
  { slug: "beta", title: "beta", type: "topic", summary: "", authorOwned: false, entries: [] }];
const traces = new Map<string, Trace>([["cc:u1", { id: "cc:u1", source: "claude-code", at: "", text: "author asked: 云端换成 Postgres", untrusted: true }], ["git:a:1", { id: "git:a:1", source: "git", at: "", text: "", untrusted: false }]]);
const mp = (o: object) => ({ slug: "alpha", newTitle: "", newType: "project" as const, timeline: [], summaryUpdate: null, conflicts: [], ...o });
const baselineRaw = () => ({ pages: [
  mp({ timeline: [{ text: "改用 Postgres", sources: ["cc:u1", "made-up"] }, { text: "无来源", sources: [] }], summaryUpdate: { text: "云端用 Postgres", sources: ["cc:u1"] }, conflicts: [{ target: "e_old", was: "用 SQLite", now: "改用 Postgres", sources: ["cc:u1"] }, { target: "e_nope", was: "x", now: "y", sources: ["cc:u1"] }] }),
  mp({ slug: "beta", summaryUpdate: { text: "新摘要", sources: ["git:a:1"] }, timeline: [{ text: "beta 进展", sources: ["[git:a:1]"] }] }),
  mp({ slug: "", newTitle: "已删的页", timeline: [{ text: "x", sources: ["git:a:1"] }] }),
  mp({ slug: "", newTitle: "空页", timeline: [{ text: "y", sources: ["nope"] }] }),
  ...["n1", "n2", "n3", "n4"].map((t) => mp({ slug: "", newTitle: t, newType: "topic", timeline: [{ text: t, sources: ["git:a:1"] }] })),
], question: "上传修好了吗？" });

test("WITHOUT the new fields, planMerge's result is byte-identical to the pre-S6 code (fixture from commit 9fc852c)", () => {
  const expected = readFileSync(path.join(import.meta.dirname, "fixtures", "s6-planmerge-baseline.json"), "utf8").trim();
  const plan = planMerge(baselineRaw(), draft(), cands, ["已删的页"], traces, `nightly:${D}`);
  // review S2/S3 (11-24): questions now carry the sources of the text they quote — the one intended addition; all else equal
  // 34 §2b (coordinator 11-26): the fixture's two alpha conflicts (summary 「云端用 Postgres」, entry 「改用 Postgres」, both
  // from cc:u1) are exactly the case now asked once — the entry's is folded into the summary's, and the tombstone question
  // takes the second place. Undoing just that, everything else is still byte-identical.
  const SUFFIX = "（页面上还有 1 处同样的旧说法，会一起改）";
  const exp = JSON.parse(expected);
  const unfold = (x: typeof plan) => ({ ...x, inputs: x.inputs.map((i) => ({ ...i, ...(i.conflicts ? { conflicts: i.conflicts.map(({ foldedInto: _f, ...c }) => c) } : {}) })),
    questions: x.questions.slice(0, 1).map(({ sources: _s, ...q }) => ({ ...q, text: q.text.replace(SUFFIX, "") })) });
  const expFirst = JSON.stringify({ ...exp, questions: exp.questions.slice(0, 1) });
  assert.deepEqual(plan.questions.map((q) => q.sources), [["cc:u1"], ["cc:u1", "git:a:1"]]); // the tombstone question's own sources (unchanged code)
  assert.ok(plan.questions[0]!.text.endsWith(SUFFIX));
  assert.deepEqual([plan.questions[1]!.kind, plan.inputs[0]!.conflicts!.map((c) => !!c.foldedInto)], ["tombstone", [false, true]]);
  assert.equal(JSON.stringify(unfold(plan)), expFirst);
  // and with explicit nulls / empties the model might send, still nothing new is written
  const withEmpty = { ...baselineRaw(), pages: baselineRaw().pages.map((p) => ({ ...p, goal: null, pending: [] })) };
  assert.equal(JSON.stringify(unfold(planMerge(withEmpty, draft(), cands, ["已删的页"], traces, `nightly:${D}`))), expFirst);
});

test("S8 (author 2026-11-10): the model is now asked for goal / pending — project pages only, with the guard rules in the prompt", () => {
  const shape = (MergeSchema.shape.pages.element as any).shape;
  // 30 §2.2 (WP-M, author 11-24): the model links today's items (links) instead of writing timeline sentences
  assert.deepEqual(Object.keys(shape).sort(), ["conflicts", "goal", "links", "newTitle", "newType", "pending", "pendingDone", "sameAs", "slug", "summaryUpdate"]); // sameAs: 32 §2
  assert.match(MERGE_SYSTEM, /For a PROJECT page only/);
  assert.match(MERGE_SYSTEM, /not by itself a reason to add a pending item/);
  assert.match(MERGE_SYSTEM, /\[WRITTEN\/CONFIRMED BY THE AUTHOR\], leave goal null/);
});

test("planMerge with card fields: cited like entries, untrusted marked, ≤3 pending per page, new-page cap unchanged", () => {
  const raw: MergeRawWithCards = { pages: [
    mp({ goal: { text: "做成团队的记忆", sources: ["cc:u1", "made-up"] }, pending: [
      { text: "a", sources: ["cc:u1"] }, { text: "没来源", sources: ["nope"] }, { text: "b", sources: ["git:a:1"] }, { text: "c", sources: ["git:a:1"] }, { text: "d", sources: ["git:a:1"] }, { text: " ", sources: ["git:a:1"] },
    ] }),
    mp({ slug: "beta", goal: { text: "无引用目标", sources: [] } }),
    ...["n1", "n2", "n3", "n4"].map((t) => mp({ slug: "", newTitle: t, newType: "topic", timeline: [{ text: t, sources: ["git:a:1"] }], pending: [{ text: `${t} 待处理`, sources: ["git:a:1"] }] })),
  ], question: "" };
  const plan = planMerge(raw, draft(), cands, [], traces, `nightly:${D}`);
  const alpha = plan.inputs.find((i) => i.slug === "alpha")!;
  assert.deepEqual(alpha.goal, { text: "做成团队的记忆", sources: ["cc:u1"], provenance: "inferred" });
  assert.deepEqual(alpha.pending!.map((q) => [q.text, q.sources, q.derivedFrom ?? null, q.date]), [["a", ["cc:u1"], "untrusted", D], ["b", ["git:a:1"], null, D], ["c", ["git:a:1"], null, D]]);
  assert.equal(MAX_PENDING, 3);
  assert.ok(plan.dropped.some((d) => d.text === "d" && /over 3 pending/.test(d.why)));
  assert.ok(plan.dropped.some((d) => d.text === "没来源" && /pending without valid sources/.test(d.why)));
  assert.ok(plan.dropped.some((d) => d.text === "无引用目标" && /goal on a page that is not a project/.test(d.why)), "beta is a topic (S8: project pages only)");
  assert.ok(plan.dropped.some((d) => d.text === "n1 待处理" && /not a project/.test(d.why)));
  assert.ok(plan.inputs.every((i) => i.slug === "alpha" || !i.pending?.length), "no 等我处理 on topics");
  assert.equal(plan.inputs.some((i) => i.slug === "beta"), false, "a page with only an uncited goal isn't written");
  assert.deepEqual(plan.inputs.filter((i) => i.slug !== "alpha").map((i) => i.slug), ["n1", "n2", "n3"]);
  assert.equal(plan.inputs.length - 1, MAX_NEW_PAGES);
});

// ---- a fictional project replayed over four nights ----

test("replay: a fictional project over three nights — card fields, 最近变化 between visits, author edits win, caps hold", async () => {
  const w = await fresh();
  const cand = async (): Promise<Candidate[]> => (await w.listReadablePages()).filter((p) => p.type !== "story").map((p) => ({ slug: p.slug, title: p.title, type: p.type, summary: p.summary, authorOwned: !!p.summaryUserEdited || p.summaryProvenance === "confirmed", entries: [] }));
  const night = async (date: string, items: [string, string[]][], raw: MergeRawWithCards) => {
    const d: DailyDraft = { ...draft(), date, items: items.map(([text, sources], i) => ({ id: `i_${date}_${i}`, text, kind: "did", sources })), entities: [] };
    const tr = new Map<string, Trace>(items.flatMap(([, s]) => s).map((id) => [id, { id, source: id.startsWith("git:") ? "git" : "claude-code", at: "", text: id.startsWith("git:") ? "" : `author asked: ${id}`, untrusted: !id.startsWith("git:") }]));
    const plan = planMerge(raw, d, await cand(), [], tr, `nightly:${date}`);
    for (const inp of plan.inputs) await w.upsertPage(inp, `nightly ${date}`);
    return plan;
  };
  // night 1: a new project «纸鹤» with a goal and two things for the author; plus five other pages (cap: 3 new)
  const p1 = await night("2026-11-06", [["纸鹤：搭好离线同步原型", ["cc:k1", "git:zh:1"]], ["纸鹤：要选同步冲突策略", ["cc:k2"]]], { pages: [
    mp({ slug: "", newTitle: "纸鹤", timeline: [{ text: "搭好离线同步原型", sources: ["git:zh:1"] }], summaryUpdate: { text: "离线同步原型能跑", sources: ["git:zh:1"] },
      goal: { text: "做一个离线优先的记账应用", sources: ["cc:k1"] }, pending: [{ text: "选同步冲突策略：后写赢还是合并", sources: ["cc:k2"] }, { text: "审阅原型的数据格式", sources: ["git:zh:1"] }] }),
    ...["甲", "乙", "丙", "丁"].map((t) => mp({ slug: "", newTitle: t, newType: "topic", timeline: [{ text: t, sources: ["cc:k1"] }] })),
  ], question: "" });
  assert.equal(p1.inputs.length, 1 + MAX_NEW_PAGES - 1, "纸鹤 + 2 more = 3 new pages; the rest dropped");
  let pg = (await w.getPage("纸鹤"))!;
  let c = projectCard(pg, [], "2026-11-06");
  assert.equal(c.goal?.text, "做一个离线优先的记账应用");
  assert.equal(c.status?.text, "离线同步原型能跑");
  assert.equal(c.pending.length, 2);
  assert.equal(c.changesSince.kind, "week");
  assert.ok(c.changes.length >= 3);
  for (const ch of c.changes) assert.ok(ch.sources.length, "every change is cited");

  // the author opens the card, decides the strategy, rewrites the goal
  await w.markSeen("纸鹤", new Date().toISOString());
  const strategy = pg.pending!.find((q) => q.text.startsWith("选同步"))!;
  await w.pendingAction("纸鹤", strategy.id, "done");
  await w.editPage("纸鹤", { goal: "离线优先的家庭记账，先给自己用" });
  await new Promise((r) => setTimeout(r, 5));

  // night 2: the model repeats the closed item and proposes another goal; one genuinely new thing happened
  await night("2026-11-07", [["纸鹤：冲突用合并策略实现了", ["cc:k3", "git:zh:2"]]], { pages: [
    mp({ slug: "纸鹤", timeline: [{ text: "冲突合并策略实现", sources: ["git:zh:2"] }], goal: { text: "做一个记账应用", sources: ["cc:k3"] },
      pending: [{ text: "选同步冲突策略：后写赢还是合并", sources: ["cc:k2", "cc:k3"] }, { text: "确认合并策略的边界情况", sources: ["cc:k3"] }] }),
  ], question: "" });
  pg = (await w.getPage("纸鹤"))!;
  c = projectCard(pg, [], "2026-11-07");
  assert.equal(c.goal?.text, "离线优先的家庭记账，先给自己用", "the author's goal wins");
  assert.equal(c.goal?.provenance, "confirmed");
  assert.deepEqual(c.pending.map((q) => q.text).sort(), ["审阅原型的数据格式", "确认合并策略的边界情况"].sort(), "the closed item did not come back; the untouched one stays");
  assert.equal(c.changesSince.kind, "seen");
  assert.deepEqual(c.changes.map((x) => x.text).sort(), ["冲突合并策略实现", "确认合并策略的边界情况"], "only what night 2 wrote");

  // night 3 undone: what it wrote leaves the card again
  await night("2026-11-08", [["纸鹤：试了导出", ["cc:k4"]]], { pages: [mp({ slug: "纸鹤", timeline: [{ text: "试了导出", sources: ["cc:k4"] }], pending: [{ text: "导出格式要定", sources: ["cc:k4"] }] })], question: "" });
  assert.equal(projectCard((await w.getPage("纸鹤"))!, [], "2026-11-08").pending.length, 3);
  await w.retractOrigin("nightly:2026-11-08");
  c = projectCard((await w.getPage("纸鹤"))!, [], "2026-11-08");
  assert.equal(c.pending.length, 2);
  assert.ok(!c.pending.some((q) => q.text === "导出格式要定"));
  assert.ok(!c.changes.some((x) => x.text === "试了导出"));
});

test("a nightly 现状 change is dated by its night (where its records are stored), not by when it was written", () => {
  const pg = page({ summary: "s", summaryAt: "2026-11-10T00:30:00.000Z", summaryOrigin: "nightly:2026-11-08", summaryProvenance: "inferred", summarySources: ["cc:a"] });
  assert.equal(projectCard(pg, [], "2026-11-10").changes[0]!.date, "2026-11-08");
  assert.equal(projectCard({ ...pg, summaryOrigin: undefined }, [], "2026-11-10").changes[0]!.date, "2026-11-10");
});
