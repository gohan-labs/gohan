import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, answerGuard, memoryOnly, runNight, sendScope, writeJsonAtomic } from "../src/core/nightly";
import { answerSource, answerTraceId, fingerprint, type DayTraces } from "../src/core/traces";
import { purgeProject } from "../src/core/purge";
import { sameCandidates } from "../src/core/wikiMerge";
import { summaryDay } from "../src/core/summaryAfter";
import { JsonWikiStore, PURGED_QUESTION, PURGED_SLUG, type DayReview, type WikiPage } from "../src/core/wikiStore";

// The independent review of feat/wp-m-r2 before merging (coordinator 11-25): one regression test per finding; S1 and S2-5
// grew from the reviewer's own repros (leak.test.ts, ctor.test.ts). Fictional data, temp folders, a fake model that records
// what it was SENT; no network, no real data.
// PROVES: S1 a question with ANY purged source (open = everything B was shown; conflict; same-page) loses its text at purge
// — answered: standard line, author's words kept; unanswered: gone — so answering it AFTER the purge sends nothing of it,
// through the guard and through a real re-run of the day; S2-2 pairs and redirects naming a page that cited the project
// lose that name even with no merge snapshot, and 「不是」 still holds; S2-3 two different author texts of one fact → a
// conflict keeping both, a deletion never takes away what the other side shows nor survives as text; S2-4 the undo window
// counts from the merge; S2-5 a page named "constructor"; S3-6 an impossible merge records no answer; S3-7 a project's
// author goal merged into a topic stays as a conflict; S3-8 undo puts back an entry replaced by a same-day-same-records match.

const D = "2026-03-05";
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "r2rev-"));
async function revokedWorld() {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  const sec = `proj:${path.join(dir, "code", "heron")}`, open = `proj:${path.join(dir, "code", "kite")}`;
  await writeJsonAtomic(path.join(dir, "consent.json"), { [open]: { granted: true, at: "x", label: "kite", path: open.slice(5) }, [sec]: { granted: false, at: "x", label: "heron", path: sec.slice(5) } });
  await writeJsonAtomic(p.traces(D), { date: D, collectedAt: "", sources: [], traces: [
    { id: "cc:heron:1", source: "claude-code", projectId: sec, at: `${D}T09:00:00Z`, text: "ZEBRA", untrusted: true },
    { id: "chat:1", source: "assistant", at: `${D}T09:00:00Z`, text: "author said: ran", untrusted: false, meta: { session: "c" } }] });
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  return { dir, p, sec, w };
}

test("S1 (reviewer's repro): a mixed-source open question loses its text at purge; answering it afterwards sends nothing of it", async () => {
  const { dir, p, sec, w } = await revokedWorld();
  try {
    await w.saveDay({ date: D, summary: "", items: [], created_at: "", answers: [],
      questions: [{ id: "q_open", date: D, kind: "open", text: "ZEBRA 的测试修好了吗？", sources: ["cc:heron:1", "chat:1"] }] } as DayReview);
    await purgeProject(dir, { id: sec, label: "heron" });
    assert.deepEqual((await w.getDay(D))!.questions, [], "unanswered → gone");
    await w.answerDay(D, "q_open", "修好了"); // a page left open from before the purge still posts it
    const d2 = (await w.getDay(D))!;
    const col = await answerSource(path.join(dir, "wiki", "days")).collect(new Date(d2.answers[0]!.at).toLocaleDateString("sv-SE"));
    const scope = await sendScope(dir);
    const sent = memoryOnly({ date: "x", collectedAt: "", sources: [], traces: col.traces }, scope, { ...(await answerGuard(p, scope)) });
    assert.ok(!JSON.stringify(sent.traces).includes("ZEBRA"), JSON.stringify(sent.traces));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S1: answered conflict / same-page / open questions with one purged source keep only the standard line; the author's words stay", async () => {
  const { dir, sec, w } = await revokedWorld();
  try {
    await w.saveDay({ date: D, summary: "", items: [], created_at: "", answers: [], questions: [
      { id: "q_c", date: D, kind: "conflict", slug: "kite", conflictId: "c_1", text: "「kite」上次写的是「ZEBRA-WAS」……以哪个为准？", sources: ["cc:heron:1", "chat:1"] },
      { id: "q_s", date: D, kind: "same", slug: "kite", other: "heron-page", text: "「kite」和「ZEBRA 页」是不是同一件事？", sources: ["cc:heron:1", "chat:1"] },
      { id: "q_o", date: D, kind: "open", text: "ZEBRA 好了吗？", sources: ["chat:1", "cc:heron:1"] },
      { id: "q_ok", date: D, kind: "open", text: "跑步了吗？", sources: ["chat:1"] }] } as DayReview);
    for (const q of ["q_c", "q_s", "q_o", "q_ok"]) await w.answerDay(D, q, `答 ${q}`);
    const before = (await w.getDay(D))!.answers.map((a) => a.question);
    await purgeProject(dir, { id: sec, label: "heron" });
    const d = (await w.getDay(D))!;
    assert.deepEqual(d.questions.map((q) => typeof q !== "string" && [q.id, q.text]), [["q_c", PURGED_QUESTION], ["q_s", PURGED_QUESTION], ["q_o", PURGED_QUESTION], ["q_ok", "跑步了吗？"]]);
    assert.deepEqual(d.answers.map((a) => [a.question === PURGED_QUESTION, a.answer]), [[true, "答 q_c"], [true, "答 q_s"], [true, "答 q_o"], [false, "答 q_ok"]], "the author's words stay");
    assert.ok(!JSON.stringify(d).includes("ZEBRA"));
    assert.equal(before.length, 4);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S1 end to end: purge, THEN answer, then re-run the answer's day — A gets nothing of the question", async () => {
  const { dir, p, sec, w } = await revokedWorld();
  try {
    await w.saveDay({ date: D, summary: "", items: [], created_at: "", answers: [],
      questions: [{ id: "q_open", date: D, kind: "open", text: "ZEBRA 的测试修好了吗？", sources: ["cc:heron:1", "chat:1"] }, { id: "q_ok", date: D, kind: "open", text: "OPENQ 跑步了吗？", sources: ["chat:1"] }] } as DayReview);
    await purgeProject(dir, { id: sec, label: "heron" });
    await w.answerDay(D, "q_open", "修好了");
    await w.answerDay(D, "q_ok", "跑了");
    const R = new Date((await w.getDay(D))!.answers[0]!.at).toLocaleDateString("sv-SE");
    const traces = (await answerSource(path.join(dir, "wiki", "days")).collect(R)).traces;
    const day: DayTraces = { date: R, collectedAt: "", sources: [], traces };
    await writeJsonAtomic(p.traces(R), day);
    await writeJsonAtomic(p.run(R), { date: R, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
    const sent: string[] = [];
    const call = (async ({ label, user }: { label: string; user: string }) => { sent.push(`${label}\n${user}`); return { parsed: label.startsWith("daily") ? { noteworthy: false, summary: "", items: [], entities: [] } : { pages: [], question: "" }, usage: { input_tokens: 0, output_tokens: 0 } }; }) as any;
    assert.equal(await runNight(p, R, { call }), "done");
    const a = sent.find((s) => s.startsWith("daily"))!;
    assert.ok(a.includes("OPENQ") && !a.includes("ZEBRA"), a);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

const page = (slug: string, o: Partial<WikiPage> = {}): WikiPage => ({ slug, title: slug, type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "", ...o });
async function put(dir: string, pg: WikiPage) { await writeJsonAtomic(path.join(dir, "wiki", "pages", `${pg.slug}.json`), pg); }

test("S2-2: pairs and redirects naming a page that cited the project lose that name without any snapshot; 「不是」 still holds", async () => {
  const { dir, sec, w } = await revokedWorld();
  try {
    await put(dir, page("heron-notes", { timeline: [{ id: "e1", date: D, text: "x", provenance: "inferred", sources: ["cc:heron:1"] }] })); // stood only on the project
    await put(dir, page("kite", { timeline: [{ id: "e2", date: D, text: "y", provenance: "inferred", sources: ["chat:1"] }] }));
    await writeJsonAtomic(path.join(dir, "wiki", "trash", "pages", "old-heron-name.json"), page("old-heron-name", { timeline: [{ id: "e9", date: D, text: "z", provenance: "inferred", sources: ["cc:heron:1"] }] }));
    await put(dir, page("kite-notes", { timeline: [{ id: "e3", date: D, text: "z", provenance: "inferred", sources: ["chat:1"] }] }));
    await writeJsonAtomic(path.join(dir, "wiki", "same.json"), { pairs: [
      { a: "heron-notes", b: "kite", status: "no", why: [], date: D },
      { a: "kite", b: "kite-notes", status: "undone", why: [], date: D },
      { a: "old-heron-name", b: "kite", status: "open", why: [], date: D }], redirects: { "old-heron-name": "kite", "kite-old": "kite" } });
    await purgeProject(dir, { id: sec, label: "heron" });
    const raw = await fs.readFile(path.join(dir, "wiki", "same.json"), "utf8");
    assert.ok(!raw.includes("heron"), raw);
    const same = JSON.parse(raw);
    assert.deepEqual(same.pairs.map((x: any) => [x.a, x.b]), [[PURGED_SLUG("heron-notes"), "kite"], ["kite", "kite-notes"], [PURGED_SLUG("old-heron-name"), "kite"]]);
    assert.deepEqual(same.redirects, { "kite-old": "kite" }, "the old name from the project goes; an unrelated redirect stays");
    await w.saveDay({ date: "2026-03-06", summary: "", items: [], answers: [], created_at: "", questions: [] } as DayReview);
    assert.equal(await w.askSame("2026-03-06", "nightly:2026-03-06", [{ a: "heron-notes", b: "kite" }], 2, sameCandidates), null, "the 「不是」 on the hashed slug still blocks the live pair");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

async function mergeWorld(from: WikiPage, into: WikiPage) {
  const dir = await tmp();
  await put(dir, from);
  await put(dir, into);
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  await w.saveDay({ date: D, summary: "", items: [], answers: [], created_at: "", questions: [{ id: "q_s", date: D, kind: "same", slug: into.slug, other: from.slug, text: "同一件事吗？", sources: [] }] } as DayReview);
  return { dir, w };
}
const ent = (id: string, o: Partial<WikiPage["timeline"][number]> = {}) => ({ id, date: D, text: id, provenance: "inferred" as const, sources: ["chat:1"], itemRef: { date: D, itemId: "i1" }, ...o });

test("S2-3: two author texts of one fact → a conflict keeping both; a deletion never takes away what the other side shows nor stays as text", async () => {
  const both = await mergeWorld(page("from", { timeline: [ent("f1", { text: "作者在 from 写的", userEdited: true })] }), page("into", { timeline: [ent("i1", { text: "作者在 into 写的", provenance: "confirmed" })] }));
  try {
    await both.w.answerSame(D, "q_s", "a");
    const pg = (await both.w.getPage("into"))!;
    assert.deepEqual(pg.timeline.map((e) => e.text), ["作者在 into 写的"]);
    assert.deepEqual(pg.conflicts?.map((c) => [c.target, c.was, c.now]), [["i1", "作者在 into 写的", "作者在 from 写的"]]);
  } finally { await fs.rm(both.dir, { recursive: true, force: true }); }
  const del = await mergeWorld(page("from", { timeline: [ent("f1", { deleted: true, userEdited: true })] }), page("into", { timeline: [ent("i1", { text: "into 还在用" })] }));
  try {
    await del.w.answerSame(D, "q_s", "a");
    assert.deepEqual((await del.w.getPage("into"))!.timeline.map((e) => [e.text, !!e.deleted]), [["into 还在用", false]], "the deletion on from does not hide into's entry");
  } finally { await fs.rm(del.dir, { recursive: true, force: true }); }
  const del2 = await mergeWorld(page("from", { timeline: [ent("f1", { text: "from 还在用" })] }), page("into", { timeline: [ent("i1", { deleted: true })] }));
  try {
    await del2.w.answerSame(D, "q_s", "a");
    assert.deepEqual((await del2.w.getPage("into"))!.timeline.map((e) => [e.id, !!e.deleted]), [["i1", true]], "re-review S3: deleted on into by the author → stays deleted, from's model entry doesn't bring it back");
  } finally { await fs.rm(del2.dir, { recursive: true, force: true }); }
});

test("S2-5 (reviewer's repro): a page named Constructor — the store, redirects and a merge all work", async () => {
  const dir = await tmp();
  try {
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    assert.equal(await w.redirectOf("Constructor"), null);
    const pg = await w.upsertPage({ title: "Constructor", type: "topic", origin: `nightly:${D}`, timeline: [{ date: D, text: "x", provenance: "inferred", sources: ["chat:1"] }] }, "t");
    assert.equal(pg.slug, "constructor");
    await put(dir, page("tostring", { type: "topic", links: ["constructor"], linkOrigins: { constructor: `nightly:${D}` } }));
    await w.saveDay({ date: D, summary: "", items: [], answers: [], created_at: "", questions: [{ id: "q_s", date: D, kind: "same", slug: "tostring", other: "constructor", text: "?", sources: [] }] } as DayReview);
    await w.answerSame(D, "q_s", "a");
    assert.equal(await w.redirectOf("constructor"), "tostring");
    assert.equal(await w.redirectOf("hasOwnProperty"), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S3-6: a merge that can't happen records no answer", async () => {
  const { dir, w } = await mergeWorld(page("from"), page("into"));
  try {
    await fs.rm(path.join(dir, "wiki", "pages", "from.json"));
    await assert.rejects(w.answerSame(D, "q_s", "a"));
    assert.deepEqual((await w.getDay(D))!.answers, []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S3-7: a project's author-written goal merged into a topic stays, as a conflict", async () => {
  const { dir, w } = await mergeWorld(page("from", { goal: "做成作者的工具", goalUserEdited: true, goalProvenance: "confirmed", goalSources: ["chat:1"] }), page("into", { type: "topic" }));
  try {
    await w.answerSame(D, "q_s", "a");
    assert.deepEqual((await w.getPage("into"))!.conflicts?.map((c) => c.now), ["目标：做成作者的工具"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S3-8: undo puts back the into entry a moved author entry replaced, matched by same day + same records (no itemRef)", async () => {
  const noRef = (id: string, o: Partial<WikiPage["timeline"][number]> = {}) => ({ id, date: D, text: id, provenance: "inferred" as const, sources: ["git:w:1"], ...o });
  const { dir, w } = await mergeWorld(page("from", { timeline: [noRef("f1", { text: "作者版本", userEdited: true })] }), page("into", { timeline: [noRef("i1", { text: "模型版本" })] }));
  try {
    await w.answerSame(D, "q_s", "a");
    assert.deepEqual((await w.getPage("into"))!.timeline.map((e) => e.id), ["f1"]);
    await w.undoMerge((await w.getPage("into"))!.merges![0]!.id, new Date().toLocaleDateString("sv-SE"));
    assert.deepEqual((await w.getPage("into"))!.timeline.map((e) => [e.id, e.text]), [["i1", "模型版本"]]);
    assert.deepEqual((await w.getPage("from"))!.timeline.map((e) => [e.id, e.text]), [["f1", "作者版本"]]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S2-2: a same-page question whose sources didn't show the purged record still loses the old title once its page is gone", async () => {
  const { dir, sec, w } = await revokedWorld();
  try {
    // the page stood only on the project, through an open 等我处理 — not among the question's sources
    await put(dir, page("heron-notes", { pending: [{ id: "p1", date: D, text: "看一下", sources: ["cc:heron:1"], status: "open", addedAt: "" }] }));
    await put(dir, page("kite", { timeline: [{ id: "e2", date: D, text: "y", provenance: "inferred", sources: ["chat:1"] }] }));
    await w.saveDay({ date: D, summary: "", items: [], answers: [], created_at: "", questions: [{ id: "q_s", date: D, kind: "same", slug: "kite", other: "heron-notes", text: "「kite」和「heron-notes」是不是同一件事？", sources: ["chat:1"] }] } as DayReview);
    await w.answerDay(D, "q_s", "不是同一件事");
    await purgeProject(dir, { id: sec, label: "heron" });
    const d = (await w.getDay(D))!;
    assert.ok(!JSON.stringify(d).includes("heron"), JSON.stringify(d));
    assert.equal(d.answers[0]!.answer, "不是同一件事");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("re-review S2 (reviewer's repro): a purge never rewrites the slugs of unrelated questions — conflict and tombstone answers still work", async () => {
  const { dir, sec, w } = await revokedWorld();
  try {
    await w.upsertPage({ title: "kite", type: "project", origin: `nightly:${D}`, timeline: [{ date: D, text: "a", provenance: "inferred", sources: ["chat:1"] }, { date: D, text: "b", provenance: "inferred", sources: ["cc:heron:1"] }],
      conflicts: [{ target: "summary", was: "旧", now: "新", sources: ["chat:1"], date: D }] }, "t");
    const cid = (await w.getPage("kite"))!.conflicts![0]!.id;
    await writeJsonAtomic(path.join(dir, "wiki", "trash", "pages", "old-thing.json"), page("old-thing", { type: "topic", timeline: [{ id: "e1", date: D, text: "x", provenance: "inferred", sources: ["chat:1"] }] }));
    await w.saveDay({ date: "2026-03-06", summary: "", items: [], created_at: "", answers: [], questions: [
      { id: "q_c", date: "2026-03-06", kind: "conflict", slug: "kite", conflictId: cid, text: "以哪个为准？", sources: ["chat:1"] },
      { id: "q_t", date: "2026-03-06", kind: "tombstone", slug: "old-thing", text: "要恢复吗？", sources: ["chat:1"] }] } as DayReview);
    await writeJsonAtomic(path.join(dir, "wiki", "same.json"), { pairs: [{ a: "kite", b: "kite-2", status: "no", why: [], date: D }, { a: "old-thing", b: "kite-3", status: "no", why: [], date: D }], redirects: {} });
    // a page that stood only on the project: its NAME leaves same.json, but a conflict question about it keeps working
    await put(dir, page("heron-only", { timeline: [{ id: "eh", date: D, text: "h", provenance: "inferred", sources: ["cc:heron:1"], userEdited: true }], conflicts: [{ id: "c_h", target: "summary", was: "", now: "新", sources: [], date: D, status: "open" }] })); // no sources of its own: the page stands only on the project
    const d6 = (await w.getDay("2026-03-06"))!;
    d6.questions.push({ id: "q_c2", date: "2026-03-06", kind: "conflict", slug: "heron-only", conflictId: "c_h", text: "以哪个为准？", sources: ["chat:1"] });
    await writeJsonAtomic(path.join(dir, "wiki", "days", "2026-03-06.json"), d6);
    await purgeProject(dir, { id: sec, label: "heron" });
    const q2 = (await w.getDay("2026-03-06"))!.questions.find((q) => typeof q !== "string" && q.id === "q_c2");
    assert.ok(q2 && typeof q2 !== "string" && q2.slug === "heron-only", "only same-page questions are rewritten");
    assert.equal((await w.resolveConflict("heron-only", "c_h", "take")).summary, "新");
    assert.ok(await w.getPage("kite"));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "wiki", "same.json"), "utf8")).pairs.map((x: any) => x.a), ["kite", "old-thing"],
      "a page that merely cited the project, and a trashed page that never did, keep their names");
    assert.deepEqual((await w.getDay("2026-03-06"))!.questions.map((q) => typeof q !== "string" && [q.kind, q.slug]), [["conflict", "kite"], ["tombstone", "old-thing"], ["conflict", "heron-only"]]);
    assert.equal((await w.resolveConflict("kite", cid, "take")).summary, "新", "the conflict's button still works");
    assert.ok(await w.restorePage("old-thing"), "the tombstone's button still works");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("33 §3 (re-review S3): a page left with nothing by the purge loses its name from same.json — via removed answer records, or only via removed daily items", async () => {
  const { dir, sec, w } = await revokedWorld();
  try {
    const Q = "ZEBRA 发布了吗？";
    await w.saveDay({ date: D, summary: "", created_at: "", questions: [{ id: "q_z", date: D, kind: "open", text: Q, sources: ["cc:heron:1"] }],
      answers: [{ questionId: "q_z", question: Q, answer: "发了", at: `${D}T20:00:00Z`, sources: ["cc:heron:1"] }],
      items: [{ id: "i_h", text: "heron 发布", kind: "did", sources: ["cc:heron:1"] }, { id: "i_k", text: "kite 跑步", kind: "did", sources: ["chat:1"] }, { id: "i_m", text: "两边都有", kind: "did", sources: ["cc:heron:1", "chat:1"] }] } as DayReview);
    // (1) its only source is the answer record this purge removes (the question cited the project)
    await put(dir, page("heron-answers", { timeline: [{ id: "e1", date: D, text: "x", provenance: "inferred", sources: [answerTraceId(D, Q)] }] }));
    // (2) no sources at all, only daily items — every one of them goes in this purge
    await put(dir, page("heron-pointers", { related: [{ date: D, itemId: "i_h" }] }));
    // controls: an item that stays; an item that loses only one of its sources
    await put(dir, page("kite-pointers", { related: [{ date: D, itemId: "i_k" }] }));
    await put(dir, page("mixed-pointers", { related: [{ date: D, itemId: "i_m" }, { date: D, itemId: "i_h" }] }));
    const pairs = ["heron-answers", "heron-pointers", "kite-pointers", "mixed-pointers"].map((a) => ({ a, b: "kite", status: "no", why: [], date: D }));
    await writeJsonAtomic(path.join(dir, "wiki", "same.json"), { pairs, redirects: { "heron-answers": "kite", "heron-pointers": "kite", "kite-pointers": "kite" } });
    await purgeProject(dir, { id: sec, label: "heron" });
    const same = JSON.parse(await fs.readFile(path.join(dir, "wiki", "same.json"), "utf8"));
    assert.deepEqual(same.pairs.map((x: any) => x.a), [PURGED_SLUG("heron-answers"), PURGED_SLUG("heron-pointers"), "kite-pointers", "mixed-pointers"]);
    assert.deepEqual(same.redirects, { "kite-pointers": "kite" });
    assert.ok(!JSON.stringify(same).includes("heron-"), "neither title is left in same.json");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("34 review: an author's summary merged in keeps its own time — before and after undoing the merge, the date goes with the text shown", async () => {
  const { dir, w } = await mergeWorld(page("from", { summary: "作者写的现状", summaryUserEdited: true, summaryProvenance: "confirmed", summaryAt: "2026-04-09T10:00:00" }),
    page("into", { summary: "每晚写的现状", summaryOrigin: "nightly:2026-04-06", summaryAt: "2026-04-06T22:00:00" }));
  try {
    await w.answerSame(D, "q_s", "a");
    const merged = (await w.getPage("into"))!;
    assert.deepEqual([merged.summary, merged.summaryAt, summaryDay(merged)], ["作者写的现状", "2026-04-09T10:00:00", "2026-04-09"]);
    await w.undoMerge(merged.merges![0]!.id, new Date().toLocaleDateString("sv-SE"));
    const back = (await w.getPage("into"))!;
    // existing behaviour (32 §2, unchanged here): undo keeps the author's summary on `into` (its flag changed since the merge)
    assert.deepEqual([back.summary, back.summaryAt, summaryDay(back)], ["作者写的现状", "2026-04-09T10:00:00", "2026-04-09"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("34 review: undoing a merge that put back into's own summary puts back its time too", async () => {
  // from's summary confirmed (not edited): the merge leaves into's flag as it was, so undo restores into's summary
  const { dir, w } = await mergeWorld(page("from", { summary: "确认过的现状", summaryProvenance: "confirmed", summaryAt: "2026-04-09T10:00:00" }),
    page("into", { summary: "每晚写的现状", summaryOrigin: "nightly:2026-04-06", summaryAt: "2026-04-06T22:00:00" }));
  try {
    await w.answerSame(D, "q_s", "a");
    const merged = (await w.getPage("into"))!;
    assert.deepEqual([merged.summary, merged.summaryAt], ["确认过的现状", "2026-04-09T10:00:00"]);
    await w.undoMerge(merged.merges![0]!.id, new Date().toLocaleDateString("sv-SE"));
    const back = (await w.getPage("into"))!;
    assert.deepEqual([back.summary, back.summaryOrigin, back.summaryAt, summaryDay(back)], ["每晚写的现状", "nightly:2026-04-06", "2026-04-06T22:00:00", "2026-04-06"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
