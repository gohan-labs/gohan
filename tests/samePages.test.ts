import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { candidates, mergePrompt, namesClose, pairKey, planMerge, sameCandidates, sameName } from "../src/core/wikiMerge";
import { storyContext, storyPrompt } from "../src/core/stories";
import { JsonWikiStore, type DayReview, type MergeRecord, type WikiPage } from "../src/core/wikiStore";
import type { DailyDraft } from "../src/core/dailyReview";

// 32 §2 (WP-M round 2): duplicate pages. Fictional data, temp folders, no model. Proves: a pair is asked about only when
// the names are the same after normalising (titles, aliases) or B said sameAs — contained names, shared records and links
// only rank B's hints (coordinator 11-24) — and never a story; B's hint is dropped when a page has held-back records; at most ONE question a night, only with room among the
// night's ≤2 questions, never while one waits, never again after 「不是」; a merge happens only on the author's answer and
// keeps the author's words (entry, summary → conflict when both are the author's), every entry keeps its own sources, links
// / questions / the old slug follow; the old name still finds the page (store write, B candidates); undo within 7 days;
// a night's retraction takes back its unanswered ask; revoking a project clears the merge snapshot, redirect, alias and
// pair record that name a page citing it; a merged page's held records still reach neither B nor C.
// Does NOT prove: how often the rules fire on real wikis (see the report's p1–p3 counts), the page UI (wikiApiServer test).

const D = "2026-05-13";
const base = (o: Partial<WikiPage>): WikiPage => ({ slug: "x", title: "x", type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "2026-05-01T00:00:00Z", updated_at: "", ...o });
const ent = (id: string, date: string, sources: string[], o: Partial<WikiPage["timeline"][number]> = {}) => ({ id, date, text: id, provenance: "inferred" as const, sources, ...o });

test("name helpers: same name after normalising; containment (≥2 CJK / ≥4 other chars) only ranks hints", () => {
  assert.ok(sameName("Gohan 网站", "gohan网站") && sameName("Gohan-网站", "GOHAN 网站"));
  assert.ok(!sameName("Gohan", "Gohan 网站"));
  assert.ok(namesClose("Gohan", "Gohan 网站") && namesClose("租房", "租房搬家"));
  assert.ok(!namesClose("tally", "ledgerly") && !namesClose("官网", "Gohan 网站") && !namesClose("ui", "build ui"));
});

test("sameCandidates (tightened 11-24): only the same name (titles, aliases) or B's hint asks; contained names, shared records, links only rank hints", () => {
  const pages = [
    base({ slug: "官网", title: "官网", timeline: [ent("e1", "2026-05-01", ["git:w:1"]), ent("e2", "2026-05-02", ["git:w:2"])] }),
    base({ slug: "gohan-网站", title: "Gohan 网站", timeline: [ent("f1", "2026-05-01", ["git:w:1"]), ent("f2", "2026-05-02", ["git:w:2"])] }), // S3 with 官网
    base({ slug: "gohan", title: "Gohan", timeline: [ent("g1", "2026-05-03", ["chat:9"])] }), // contained in "Gohan 网站"
    base({ slug: "英语口语", title: "英语口语" }),
    base({ slug: "英语-口语", title: "英语 口语" }), // the same name
    base({ slug: "旧名", title: "新名", aliases: ["老项目"] }),
    base({ slug: "老项目-2", title: "老 项目" }), // same as an alias
    base({ slug: "a", title: "甲", links: ["b"], timeline: [ent("h1", "2026-05-04", ["r:1"])] }),
    base({ slug: "b", title: "乙", links: ["a"], timeline: [ent("h2", "2026-05-04", ["r:1"])] }), // S4 with a
    base({ slug: "英语-口语线", title: "英语口语", type: "story" }),
  ];
  const none = sameCandidates(pages, [], new Set());
  assert.deepEqual(none.map((x) => [pairKey(x.a, x.b), x.why]), [["旧名|老项目-2", ["name"]], ["英语-口语|英语口语", ["name"]]], "no hint: only the same names (never the story)");
  const hinted = sameCandidates(pages, [{ a: "gohan", b: "gohan-网站" }, { a: "a", b: "b" }, { a: "gohan-网站", b: "官网" }, { a: "a", b: "gohan" }], new Set(["旧名|老项目-2"]));
  assert.deepEqual(hinted.map((x) => [pairKey(x.a, x.b), x.why]), [
    ["英语-口语|英语口语", ["name"]],
    ["gohan-网站|官网", ["hint", "shared"]],
    ["a|b", ["hint", "links"]],
    ["gohan|gohan-网站", ["hint", "contains"]],
    ["a|gohan", ["hint"]],
  ]);
});

test("planMerge: B's sameAs is a clue only — dropped when either page has held-back records or the slug is not a candidate", () => {
  const draft = { date: D, items: [{ id: "i1", text: "改了首页", kind: "did", sources: ["git:w:1"] }], entities: [] } as unknown as DailyDraft;
  const c = (slug: string, anyHeld = false) => ({ slug, title: slug, type: "project" as const, summary: "", authorOwned: false, entries: [], ...(anyHeld ? { anyHeld } : {}) });
  const page = (slug: string, sameAs: string) => ({ slug, newTitle: "", newType: "project" as const, links: [{ item: 0, change: null }], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [], sameAs });
  const ok = planMerge({ pages: [page("官网", "gohan-网站")], question: "" }, draft, [c("官网"), c("gohan-网站")], [], new Map(), `nightly:${D}`);
  assert.deepEqual(ok.sameHints, [{ a: "官网", b: "gohan-网站" }]);
  const held = planMerge({ pages: [page("官网", "gohan-网站")], question: "" }, draft, [c("官网"), c("gohan-网站", true)], [], new Map(), `nightly:${D}`);
  assert.equal(held.sameHints, undefined);
  assert.ok(held.dropped.some((d) => d.why === "a page with held-back records"));
  const unknown = planMerge({ pages: [page("官网", "nope")], question: "" }, draft, [c("官网")], [], new Map(), `nightly:${D}`);
  assert.equal(unknown.sameHints, undefined);
});

// ---- the store

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "same-"));
  const wiki = new JsonWikiStore(dir);
  const put = (pg: WikiPage) => fs.mkdir(path.join(dir, "pages"), { recursive: true }).then(() => fs.writeFile(path.join(dir, "pages", `${pg.slug}.json`), JSON.stringify(pg)));
  await put(base({ slug: "官网", title: "官网", summary: "作者写的官网概述", summaryProvenance: "confirmed", summaryUserEdited: true, summarySources: ["git:w:1"],
    timeline: [ent("e1", "2026-05-01", ["git:w:1"], { itemRef: { date: "2026-05-01", itemId: "i1" }, text: "作者改过的话", userEdited: true, provenance: "confirmed" }), ent("e2", "2026-05-02", ["git:w:2"]), ent("e3", "2026-05-03", ["git:w:3"])],
    related: [{ date: "2026-05-04", itemId: "i4" }], pending: [{ id: "p_1", date: "2026-05-02", text: "看一下首页", sources: ["git:w:2"], status: "open", addedAt: "" }] }));
  await put(base({ slug: "gohan-网站", title: "Gohan 网站", summary: "另一份作者概述", summaryProvenance: "confirmed", summaryUserEdited: true, summarySources: ["git:w:2"],
    timeline: [ent("f1", "2026-05-01", ["git:w:1"], { itemRef: { date: "2026-05-01", itemId: "i1" }, text: "模型的话" }), ent("f2", "2026-05-02", ["git:w:2"]), ent("f4", "2026-05-04", ["git:w:4"])] }));
  await put(base({ slug: "求职", title: "求职", links: ["官网"] }));
  await put(base({ slug: "网站上线", title: "网站上线", type: "story", links: ["官网"], beats: [], status: "active" }));
  await wiki.saveDay({ date: D, summary: "", items: [], answers: [], created_at: "", questions: [
    { id: "q_pend", date: D, kind: "pending", slug: "官网", pendingId: "p_1", text: "「官网」的待办「看一下首页」看起来已经完成了。要关掉吗？", expiresAt: "2026-05-20" }] } as DayReview);
  return { dir, wiki };
}
const pick = sameCandidates;
const H = [{ a: "官网", b: "gohan-网站" }]; // B's hint: the two pages share records but have different names

test("askSame: one question a night, only with room, never while one waits; 「不是」 is never asked again", async () => {
  const { dir, wiki } = await world();
  try {
    assert.equal(await wiki.askSame(D, `nightly:${D}`, H, 1, pick), null, "no room: the night already has its 1 question");
    const q = await wiki.askSame(D, `nightly:${D}`, H, 2, pick);
    assert.equal(q?.kind, "same");
    assert.equal(q?.text, "「官网」和「Gohan 网站」是不是同一件事？");
    assert.ok(q?.sources?.includes("git:w:1") && q.sources.includes("git:w:2"), "the answer carries both pages' records");
    assert.ok((await wiki.getDay(D))!.questions.some((x) => typeof x !== "string" && x.id === q!.id));
    await wiki.saveDay({ date: "2026-05-14", summary: "", items: [], answers: [], created_at: "", questions: [] } as DayReview);
    await wiki.upsertPage({ title: "英语口语", type: "topic", origin: "seed" }, "t"); // another candidate pair (the same name)…
    await wiki.upsertPage({ title: "英语 口语", type: "topic", origin: "seed" }, "t");
    assert.equal(await wiki.askSame("2026-05-14", "nightly:2026-05-14", H, 2, pick), null, "…still not asked: one is waiting");
    await wiki.answerSame(D, q!.id, "no");
    const next = await wiki.askSame("2026-05-14", "nightly:2026-05-14", H, 2, pick);
    assert.deepEqual([next?.slug, next?.other].sort(), ["英语-口语", "英语口语"], "「不是」: that pair never again — the next one is asked");
    assert.deepEqual((await wiki.listSame()).pairs.map((p) => p.status), ["no", "open"]);
    assert.ok(await wiki.getPage("gohan-网站"), "nothing merged");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a night's retraction takes back its unanswered ask; an expired ask may be asked again", async () => {
  const { dir, wiki } = await world();
  try {
    const q = await wiki.askSame(D, `nightly:${D}`, H, 2, pick);
    assert.ok(q);
    await wiki.retractOrigin(`nightly:${D}`);
    assert.deepEqual((await wiki.listSame()).pairs, []);
    await wiki.askSame(D, `nightly:${D}`, H, 3, pick);
    await wiki.saveDay({ date: "2026-05-25", summary: "", items: [], answers: [], created_at: "", questions: [] } as DayReview);
    assert.ok(await wiki.askSame("2026-05-25", "nightly:2026-05-25", H, 2, pick), "7 days without an answer: asked again");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("answer 「是，叫官网」: one page, the author's words win, sources kept per entry, links / questions / old name follow", async () => {
  const { dir, wiki } = await world();
  try {
    const q = (await wiki.askSame(D, `nightly:${D}`, H, 2, pick))!;
    assert.equal(q.slug, "官网"); // a = more entries
    assert.deepEqual(await wiki.answerSame(D, q.id, "a"), { into: "官网" });
    assert.equal(await wiki.getPage("gohan-网站"), null);
    const pg = (await wiki.getPage("官网"))!;
    assert.deepEqual(pg.timeline.map((e) => [e.id, e.text, e.sources]).sort(), [["e1", "作者改过的话", ["git:w:1"]], ["e2", "e2", ["git:w:2"]], ["e3", "e3", ["git:w:3"]], ["f4", "f4", ["git:w:4"]]], "one entry per fact (same daily item / same day and records); the author's version; own sources");
    assert.equal(pg.summary, "作者写的官网概述", "the chosen page's author summary stays");
    assert.deepEqual(pg.conflicts?.map((c) => [c.target, c.now]), [["summary", "另一份作者概述"]], "the other author summary is not lost");
    assert.deepEqual(pg.aliases, ["Gohan 网站"]);
    assert.equal(pg.merges?.length, 1);
    assert.deepEqual((await wiki.getPage("求职"))!.links, ["官网"]);
    assert.equal(await wiki.redirectOf("gohan-网站"), "官网");
    const rec = JSON.parse(await fs.readFile(path.join(dir, "merged", `${pg.merges![0]!.id}.json`), "utf8")) as MergeRecord;
    assert.equal(rec.from.title, "Gohan 网站", "the merged-away page is kept for undo");
    // the old name: a pipeline write lands on the merged page; B's candidates find it by the old title
    await wiki.upsertPage({ slug: "gohan-网站", title: "Gohan 网站", type: "project", origin: "nightly:2026-05-14", related: [{ date: "2026-05-14", itemId: "i9" }] }, "t");
    assert.equal(await wiki.getPage("gohan-网站"), null);
    assert.ok((await wiki.getPage("官网"))!.related!.some((r) => r.itemId === "i9"));
    const draft = { date: "2026-05-15", items: [], entities: [{ title: "Gohan 网站", type: "project", items: [] }] } as unknown as DailyDraft;
    await wiki.clearStale(["官网"]); // answering marked it stale (stale pages are offered anyway) — test the name lookup alone
    assert.deepEqual((await candidates(wiki, draft)).list.map((c) => c.slug), ["官网"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("answer 「是，叫 Gohan 网站」: questions about the merged-away page follow it", async () => {
  const { dir, wiki } = await world();
  try {
    const q = (await wiki.askSame(D, `nightly:${D}`, H, 2, pick))!;
    await wiki.answerSame(D, q.id, "b");
    const into = (await wiki.getPage("gohan-网站"))!;
    assert.deepEqual(into.timeline.filter((e) => e.itemRef?.itemId === "i1").map((e) => e.text), ["作者改过的话"], "the author's version replaces the model's one of the same item");
    const pend = (await wiki.getDay(D))!.questions.find((x) => typeof x !== "string" && x.id === "q_pend");
    assert.ok(pend && typeof pend !== "string" && pend.slug === "gohan-网站");
    assert.equal((await wiki.answerPendingDone(D, "q_pend", true)).pending!.find((x) => x.id === "p_1")!.status, "done");
    assert.deepEqual((await wiki.getPage("网站上线"))!.links, ["gohan-网站"], "a story's link follows too");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("undo within 7 days: both pages back (what changed since stays), redirect and alias gone, never asked again; after 7 days refused", async () => {
  const { dir, wiki } = await world();
  try {
    const q = (await wiki.askSame(D, `nightly:${D}`, H, 2, pick))!;
    await wiki.answerSame(D, q.id, "a");
    const id = (await wiki.getPage("官网"))!.merges![0]!.id;
    await wiki.editPage("官网", { entryId: "f4", entryText: "合并后作者改的" }); // a moved entry edited after the merge
    await wiki.upsertPage({ slug: "官网", title: "官网", type: "project", origin: "nightly:2026-05-14", related: [{ date: "2026-05-14", itemId: "i9" }] }, "t"); // a later night
    const today = new Date().toLocaleDateString("sv-SE"), plus = (n: number) => { const t = new Date(`${today}T12:00:00`); t.setDate(t.getDate() + n); return t.toLocaleDateString("sv-SE"); };
    await assert.rejects(wiki.undoMerge(id, plus(8)), /7 days/, "counted from the merge, not from the question (review S2-4)");
    await wiki.undoMerge(id, plus(7));
    const back = (await wiki.getPage("gohan-网站"))!;
    assert.deepEqual(back.timeline.map((e) => [e.id, e.text]).sort(), [["f1", "模型的话"], ["f2", "f2"], ["f4", "合并后作者改的"]]);
    assert.equal(back.summary, "另一份作者概述");
    const kept = (await wiki.getPage("官网"))!;
    assert.deepEqual(kept.timeline.map((e) => e.id).sort(), ["e1", "e2", "e3"]);
    assert.ok(kept.related!.some((r) => r.itemId === "i9"), "a later night's pointer stays");
    assert.equal(kept.conflicts?.length ?? 0, 0);
    assert.equal(kept.aliases, undefined);
    assert.equal(await wiki.redirectOf("gohan-网站"), null);
    assert.deepEqual((await wiki.getPage("求职"))!.links, ["官网"]);
    assert.deepEqual((await wiki.listSame()).pairs.map((p) => p.status), ["undone"]);
    await wiki.saveDay({ date: "2026-05-20", summary: "", items: [], answers: [], created_at: "", questions: [] } as DayReview);
    assert.equal(await wiki.askSame("2026-05-20", "nightly:2026-05-20", H, 2, pick), null, "an undone merge is not asked again");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("revoking a project: the merge snapshot, redirect, alias and pair record naming a page that cited it are cleared", async () => {
  const { dir, wiki } = await world();
  try {
    const q = (await wiki.askSame(D, `nightly:${D}`, H, 2, pick))!;
    await wiki.answerSame(D, q.id, "a");
    await wiki.purgeDerived((s) => s === "git:w:2"); // the merged-away page cited it
    assert.deepEqual(await fs.readdir(path.join(dir, "merged")), []);
    assert.equal(await wiki.redirectOf("gohan-网站"), null);
    const pg = (await wiki.getPage("官网"))!;
    assert.equal(pg.aliases, undefined);
    assert.equal(pg.merges, undefined);
    const raw = await fs.readFile(path.join(dir, "same.json"), "utf8");
    assert.ok(!raw.includes("gohan-网站") && !raw.includes("Gohan 网站"), "the old name is gone from same.json");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("privacy: after a merge, an entry citing a held record still reaches neither B nor C", async () => {
  const { dir, wiki } = await world();
  try {
    await wiki.upsertPage({ slug: "gohan-网站", title: "Gohan 网站", type: "project", origin: "nightly:2026-05-05", timeline: [{ date: "2026-05-05", text: "HELD-SECRET 关掉记忆的项目", provenance: "inferred", sources: ["cc:secret"] }] }, "t");
    const q = (await wiki.askSame(D, `nightly:${D}`, H, 2, pick))!;
    await wiki.answerSame(D, q.id, q.slug === "官网" ? "a" : "b");
    assert.ok((await wiki.getPage("官网"))!.timeline.some((e) => e.text.startsWith("HELD-SECRET") && e.sources.join() === "cc:secret"), "kept with its own source");
    const held = (s: string[] | undefined) => !!s?.includes("cc:secret");
    const draft = { date: "2026-05-15", items: [{ id: "i_t", text: "改了官网", kind: "did", sources: ["git:w:9"] }], entities: [{ title: "官网", type: "project", items: [0] }] } as unknown as DailyDraft;
    const { list } = await candidates(wiki, draft, held, "nightly:2026-05-15");
    assert.ok(!mergePrompt(draft, list).includes("HELD-SECRET"), "B");
    assert.equal(list[0]!.anyHeld, true, "so B's sameAs about this page is not used");
    assert.ok(!storyPrompt(await storyContext(wiki, draft, held, "nightly:2026-05-15"), "2026-05-15").includes("HELD-SECRET"), "C");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- end to end through runNight: after the night's writes, the duplicate pair becomes the night's question

test("runNight: B's hint becomes the night's question, after the night's writes (a page created tonight counts)", async () => {
  const { NightlyPaths, runNight, writeJsonAtomic } = await import("../src/core/nightly");
  const { fingerprint } = await import("../src/core/traces");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "same-night-"));
  try {
    const p = new NightlyPaths(dir);
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    const N = "2026-05-14";
    const traces = [{ id: "chat:c:1", source: "assistant", at: `${N}T11:00:00.000Z`, text: "author said: 官网改了首页", untrusted: false, meta: { session: "c" } }] as any;
    const day = { date: N, collectedAt: "", traces, sources: [] };
    await writeJsonAtomic(p.traces(N), day);
    await writeJsonAtomic(p.run(N), { date: N, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
    await wiki.upsertPage({ title: "官网", type: "project", origin: "seed", timeline: [{ date: "2026-05-01", text: "a", provenance: "inferred", sources: ["git:w:1"] }, { date: "2026-05-02", text: "b", provenance: "inferred", sources: ["git:w:2"] }] }, "t");
    const call = (async ({ label }: { label: string }) => {
      const u = { input_tokens: 0, output_tokens: 0 };
      if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items: [{ text: "官网改了首页", kind: "did", sources: ["chat:c:1"] }], entities: [{ title: "官网", type: "project", items: [0] }] }, usage: u };
      if (label.startsWith("merge")) return { parsed: { pages: [{ slug: "", newTitle: "Gohan 官网", newType: "project", links: [{ item: 0, change: null }], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [], sameAs: "官网" }], question: "" }, usage: u }; // B's hint
      return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: u };
    }) as any;
    assert.equal(await runNight(p, N, { call }), "done");
    const qs = (await wiki.getDay(N))!.questions.filter((q) => typeof q !== "string" && q.kind === "same");
    assert.deepEqual(qs.map((q) => typeof q !== "string" && [q.slug, q.other].sort()), [["gohan-官网", "官网"]], "B's hint about a page created tonight");
    assert.ok(await wiki.getPage("gohan-官网"), "asked, never merged by itself");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
