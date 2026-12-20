import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planMerge, MAX_NEW_PAGES, type Candidate, type MergeRawWithCards as MergeRaw } from "../src/core/wikiMerge"; // pre-30 fixtures: model-written timeline entries (still accepted)
import type { DailyDraft, ParseCall } from "../src/core/dailyReview";
import type { Trace } from "../src/core/traces";
import { NightlyPaths, recoverInterrupted, runNight, undoNight, writeJsonAtomic, readJsonStrict } from "../src/core/nightly";
import { JsonWikiStore, normaliseQuestions, type DayReview } from "../src/core/wikiStore";

// M4.2 phase C.2 (PLAN_M4_2 §3.4–3.6): code decides what of the model's merge proposal is written;
// a night is idempotent, retractable, and leaves nothing behind when it fails.

process.env.TZ = "Europe/London";
const D = "2026-10-28";
const draft = (over: Partial<DailyDraft> = {}): DailyDraft => ({
  date: D, model: "m", summary: "s", summarySources: ["git:a:1"], observed: [], dropped: [], traceChars: 0, tracesOmitted: 0,
  items: [{ id: "i_1", text: "决定云端用 Postgres", kind: "decided", sources: ["cc:u1"] }, { id: "i_2", text: "修好上传端口", kind: "did", sources: ["git:a:1"] }],
  entities: [{ title: "alpha", type: "project", items: [0, 1] }],
  ...over,
});
const cand = (over: Partial<Candidate> = {}): Candidate => ({ slug: "alpha", title: "alpha", type: "project", summary: "本地 JSON 存储，云端用 SQLite", authorOwned: true, entries: [{ id: "e_old", date: "2026-10-20", text: "用 SQLite", provenance: "confirmed" }], ...over });
const traces = new Map<string, Trace>([["cc:u1", { id: "cc:u1", source: "claude-code", at: "", text: "", untrusted: true }], ["git:a:1", { id: "git:a:1", source: "git", at: "", text: "", untrusted: false }]]);
const page = (over: Partial<MergeRaw["pages"][number]>) => ({ slug: "alpha", newTitle: "", newType: "project" as const, timeline: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], ...over });

test("author-owned summary is never replaced — the update becomes a conflict + a question", () => {
  const plan = planMerge({ pages: [page({ timeline: [{ text: "改用 Postgres", sources: ["cc:u1", "made-up"] }], summaryUpdate: { text: "云端用 Postgres", sources: ["cc:u1"] } })], question: "" }, draft(), [cand()], [], traces, `nightly:${D}`);
  const inp = plan.inputs[0]!;
  assert.equal(inp.summary, undefined);
  assert.deepEqual(inp.conflicts!.map((c) => [c.target, c.now]), [["summary", "云端用 Postgres"]]);
  assert.deepEqual(inp.timeline![0]!.sources, ["cc:u1"], "made-up id stripped");
  assert.equal(inp.timeline![0]!.derivedFrom, "untrusted");
  assert.equal(plan.questions[0]!.kind, "conflict");
  assert.match(plan.questions[0]!.text, /上次写的是「本地 JSON 存储，云端用 SQLite」，今天的记录是「云端用 Postgres」/);
});

test("pipeline-owned summary is updated; conflicts need a real target; uncited entries dropped", () => {
  const plan = planMerge({ pages: [page({ timeline: [{ text: "无来源", sources: [] }], summaryUpdate: { text: "新摘要", sources: ["git:a:1"] }, conflicts: [{ target: "e_nope", was: "x", now: "y", sources: ["cc:u1"] }, { target: "e_old", was: "用 SQLite", now: "改用 Postgres", sources: ["cc:u1"] }] })], question: "上传修好了吗？" }, draft(), [cand({ authorOwned: false })], [], traces, `nightly:${D}`);
  const inp = plan.inputs[0]!;
  assert.equal(inp.summary, "新摘要");
  assert.deepEqual(inp.conflicts!.map((c) => c.target), ["e_old"]);
  assert.deepEqual(plan.dropped.map((d) => d.why).sort(), ["conflict with unknown target or no sources", "entry without valid sources"]);
  assert.deepEqual(plan.questions.map((q) => q.kind), ["conflict", "open"]);
});

test("new pages: ≤3, a title that exists merges into it, a trashed slug becomes a restore question", () => {
  const raw: MergeRaw = { pages: [
    page({ slug: "", newTitle: "ALPHA", timeline: [{ text: "合并进已有页", sources: ["git:a:1"] }] }),
    page({ slug: "", newTitle: "已删的页", timeline: [{ text: "x", sources: ["git:a:1"] }] }),
    ...["n1", "n2", "n3", "n4"].map((t) => page({ slug: "", newTitle: t, newType: "topic", timeline: [{ text: t, sources: ["git:a:1"] }] })),
  ], question: "" };
  const plan = planMerge(raw, draft(), [cand()], ["已删的页"], traces, `nightly:${D}`);
  assert.deepEqual(plan.inputs.map((i) => i.slug), ["alpha", "n1", "n2", "n3"]);
  assert.equal(plan.inputs.length - 1, MAX_NEW_PAGES);
  assert.ok(plan.questions.some((q) => q.kind === "tombstone" && q.text.includes("已删的页")));
  assert.ok(plan.dropped.some((d) => d.text === "n4"));
});

// ---- runNight end to end with a fake model ----
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "night-"));
  const p = new NightlyPaths(dir);
  const t = (id: string, source: Trace["source"], text: string, untrusted = false): Trace => ({ id, source, at: `${D}T09:00:00Z`, text, untrusted, project: "alpha" });
  await writeJsonAtomic(p.traces(D), { date: D, collectedAt: "", sources: [], traces: [t("git:a:1", "git", "commit 1: fix(upload) port"), t("cc:u1", "claude-code", "author asked: 用 Postgres", true)] });
  await writeJsonAtomic(p.run(D), { date: D, runId: "run_1", status: "collected", reason: "", fingerprint: "f1", counts: {}, truncated: 0, errors: [], at: "" });
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const calls: string[] = [];
  let failMerge = false;
  const call: ParseCall = async ({ label }) => {
    calls.push(label);
    if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "修好上传端口，决定用 Postgres", items: [{ text: "修好上传端口", kind: "did", sources: ["git:a:1"] }, { text: "决定云端用 Postgres", kind: "decided", sources: ["cc:u1"] }], entities: [{ title: "alpha", type: "project", items: [0, 1] }] } as any, usage: { input_tokens: 10, output_tokens: 10 } };
    if (failMerge) throw new Error("overloaded");
    return { parsed: { pages: [page({ slug: "", newTitle: "alpha", timeline: [{ text: "修好上传端口", sources: ["git:a:1"] }, { text: "决定云端用 Postgres", sources: ["cc:u1"] }] })], question: "上传端口的问题后来修好了吗？" } as any, usage: { input_tokens: 10, output_tokens: 10 } };
  };
  return { dir, p, wiki, call, calls, setFail: (v: boolean) => (failMerge = v) };
}

test("a night: daily page + entity page written with origin; re-run is a no-op; forced re-run makes no duplicates", async () => {
  const s = await setup();
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "done");
  const day = (await s.wiki.getDay(D))!;
  assert.equal(day.status, "done");
  assert.equal(day.items.length, 2);
  assert.equal((day.questions[0] as any).text, "上传端口的问题后来修好了吗？");
  let pg = (await s.wiki.getPage("alpha"))!;
  assert.equal(pg.timeline.length, 2);
  assert.ok(pg.timeline.every((e) => e.origin === `nightly:${D}`));
  const rec: any = await readJsonStrict(s.p.run(D));
  assert.deepEqual([rec.status, rec.review.calls, rec.review.pages], ["done", 2, ["alpha"]]);
  assert.equal(await runNight(s.p, D, { call: s.call }), "unchanged");
  assert.equal(s.calls.length, 2);
  // the author edits one entry, then the night is re-run: no duplicates, the edit survives
  await s.wiki.editPage("alpha", { entryId: pg.timeline.find((e) => e.text.startsWith("修好"))!.id, entryText: "修好上传端口（代理的问题）" });
  assert.equal(await runNight(s.p, D, { call: s.call, force: true }), "done");
  pg = (await s.wiki.getPage("alpha"))!;
  assert.deepEqual(pg.timeline.map((e) => e.text).sort(), ["修好上传端口", "修好上传端口（代理的问题）", "决定云端用 Postgres"].filter((x) => x !== "修好上传端口").sort());
});

test("undo: the night's untouched writes and daily page go; the author's edit stays", async () => {
  const s = await setup();
  await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" });
  const pg = (await s.wiki.getPage("alpha"))!;
  await s.wiki.editPage("alpha", { entryId: pg.timeline[0]!.id, entryText: "我的版本" });
  const r = await undoNight(s.p, D);
  assert.equal(r.entries, 1);
  assert.deepEqual((await s.wiki.getPage("alpha"))!.timeline.map((e) => e.text), ["我的版本"]);
  assert.equal(await s.wiki.getDay(D), null);
  assert.equal(((await readJsonStrict(s.p.run(D))) as any).status, "undone");
});

test("a failed model call writes NOTHING to the wiki; the day stays collected for the next run", async () => {
  const s = await setup();
  s.setFail(true);
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "failed");
  assert.equal(await s.wiki.getDay(D), null);
  assert.equal(await s.wiki.getPage("alpha"), null);
  const rec: any = await readJsonStrict(s.p.run(D));
  assert.equal(rec.status, "collected");
  assert.match(rec.review.error, /overloaded|budget/);
  assert.ok(rec.review.calls <= 4, "call cap");
  s.setFail(false);
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "done");
  assert.ok(s.calls.filter((l) => l.startsWith("daily")).length === 1, "the stored draft was reused");
});

test("a corrupt page file stays local (PLAN_IMPROVE 0.2): the night runs, the upsert of that slug is skipped and recorded, the bytes are untouched", async () => {
  const s = await setup();
  await fs.mkdir(path.join(s.dir, "wiki", "pages"), { recursive: true });
  await fs.writeFile(path.join(s.dir, "wiki", "pages", "alpha.json"), "{broken");
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "done");
  assert.equal(await fs.readFile(path.join(s.dir, "wiki", "pages", "alpha.json"), "utf8"), "{broken");
  assert.ok(await s.wiki.getDay(D), "the daily page is written");
  const rec: any = await readJsonStrict(s.p.run(D));
  assert.deepEqual(rec.review.writeSkipped, ["alpha"]);
});

test("crash in the MIDDLE of the write step → the partial night (pages + daily page) is rolled back", async () => {
  const s = await setup();
  const realCall = s.call;
  const twoPages: ParseCall = async (a) => a.label.startsWith("merge")
    ? { parsed: { pages: [page({ slug: "", newTitle: "alpha", timeline: [{ text: "修好上传端口", sources: ["git:a:1"] }] }), page({ slug: "", newTitle: "beta", newType: "topic", timeline: [{ text: "Postgres", sources: ["cc:u1"] }] })], question: "" } as any, usage: { input_tokens: 1, output_tokens: 1 } }
    : realCall(a);
  const orig = JsonWikiStore.prototype.upsertPage;
  let n = 0;
  JsonWikiStore.prototype.upsertPage = function (this: JsonWikiStore, ...args: any[]) {
    if (++n === 2) return Promise.reject(new Error("disk full"));
    return (orig as any).apply(this, args);
  } as any;
  try {
    assert.equal(await runNight(s.p, D, { call: twoPages, model: "claude-opus-5-5" }), "failed");
  } finally {
    JsonWikiStore.prototype.upsertPage = orig;
  }
  assert.equal(await s.wiki.getDay(D), null, "half-written daily page removed");
  assert.equal((await s.wiki.getPage("alpha")), null, "the page written before the crash was rolled back");
  const rec: any = await readJsonStrict(s.p.run(D));
  assert.equal(rec.status, "collected");
  assert.match(rec.review.error, /disk full/);
});

// ---- docs/gohan/26: undo takes back only what Gohan wrote on the daily page; the author's answers stay ----
const trashDays = async (dir: string) => {
  const t = path.join(dir, "wiki", "trash", "days");
  // oldest first: "<date>.<stamp>.json" then "<date>.<stamp>-2.json" ("-" sorts before ".", so compare as "-1")
  const key = (n: string) => (/-\d+\.json$/.test(n) ? n : n.replace(/\.json$/, "-1.json"));
  const names = (await fs.readdir(t).catch(() => [] as string[])).filter((n) => n.endsWith(".json")).sort((a, b) => key(a).localeCompare(key(b)));
  return Promise.all(names.map(async (n) => JSON.parse(await fs.readFile(path.join(t, n), "utf8")) as DayReview));
};
async function answeredNight() {
  const s = await setup();
  await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" });
  const q = normaliseQuestions((await s.wiki.getDay(D))!)[0]!;
  await s.wiki.answerDay(D, q.id, "修好了，是代理的问题");
  return { ...s, q };
}

test("26 T1: undo of a night the author answered — the page stays with their answers only; Gohan's parts go; a full copy in trash", async () => {
  const s = await answeredNight();
  const d0 = (await s.wiki.getDay(D))!;
  d0.questions.push({ id: "q_extra", date: D, text: "另一个没回答的问题？", kind: "open" }); // Gohan's, unanswered
  await writeJsonAtomic(path.join(s.dir, "wiki", "days", `${D}.json`), d0);
  const r = await undoNight(s.p, D);
  const d = await s.wiki.getDay(D);
  assert.ok(d, "the daily page with the author's answers stays");
  assert.deepEqual(d.answers, d0.answers, "answers exactly as written");
  assert.deepEqual(normaliseQuestions(d).map((x) => x.id), [s.q.id], "only the answered question stays");
  assert.deepEqual([d.summary, d.items, d.observed ?? [], d.summarySources ?? []], ["", [], [], []]);
  assert.equal(d.runId, undefined);
  assert.equal(d.status, undefined);
  assert.ok(!(await s.wiki.openQuestions(D)).some((x) => x.id === "q_extra"), "Gohan's unanswered question no longer asked");
  assert.deepEqual(await trashDays(s.dir), [d0], "the whole original page is in trash");
  assert.deepEqual([r.day.action, r.day.answers], ["kept-answers", 1]);
  assert.equal(((await readJsonStrict(s.p.run(D))) as any).status, "undone");
});

test("26 T2: undo with no answers — the page goes, its full copy is in trash", async () => {
  const s = await setup();
  await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" });
  const d0 = (await s.wiki.getDay(D))!;
  const r = await undoNight(s.p, D);
  assert.equal(await s.wiki.getDay(D), null);
  const names = await fs.readdir(path.join(s.dir, "wiki", "trash", "days")).catch(() => [] as string[]);
  assert.deepEqual(names.map((n) => /^2026-10-28\.\d{8}T\d{9}Z\.json$/.test(n)), [true], "one trash copy, named <date>.<UTC stamp>.json (never the reusable <date>.json)");
  assert.deepEqual([r.day.action, (r.day as any).trash], ["removed", names[0]], "undo reports the copy it made");
  assert.deepEqual(await trashDays(s.dir), [d0], "trash copy of the removed page");
});

test("26 T10: a write that fails half way leaves no .tmp in trash/days, and the page is untouched", async () => {
  const s = await answeredNight();
  const d0 = (await s.wiki.getDay(D))!;
  const fsp = (await import("node:fs")).promises;
  const real = fsp.writeFile;
  fsp.writeFile = (async (f: any, data: any, o: any) => {
    if (String(f).endsWith(".tmp") && String(f).includes(`${path.sep}trash${path.sep}days${path.sep}`)) {
      await real(f, String(data).slice(0, 5), o); // half a file, then the disk is full
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    return real(f, data, o);
  }) as any;
  try {
    await assert.rejects(s.wiki.removeDay(D), /ENOSPC/);
  } finally {
    fsp.writeFile = real;
  }
  const left = await fs.readdir(path.join(s.dir, "wiki", "trash", "days")).catch(() => [] as string[]);
  assert.deepEqual(left, [], "no half-written .tmp left behind");
  assert.deepEqual(await s.wiki.getDay(D), d0);
});

test("26 T11: no hard links on the disk (link → ENOTSUP) — undo still completes with an exclusive copy; two at the same instant both kept", async () => {
  const s = await answeredNight();
  const d0 = (await s.wiki.getDay(D))!;
  const fsp = (await import("node:fs")).promises;
  const realLink = fsp.link;
  const realIso = Date.prototype.toISOString;
  fsp.link = (async () => { throw Object.assign(new Error("ENOTSUP: operation not supported"), { code: "ENOTSUP" }); }) as any;
  try {
    let r: Awaited<ReturnType<typeof undoNight>> | undefined;
    let err: unknown;
    try { r = await undoNight(s.p, D); } catch (e) { err = e; }
    assert.equal(err, undefined, "undo completes without hard links");
    assert.equal(r!.day.action, "kept-answers");
    assert.equal(((await readJsonStrict(s.p.run(D))) as any).status, "undone");
    assert.deepEqual(await trashDays(s.dir), [d0]);
    // same instant twice: the exclusive copy refuses the taken name too
    Date.prototype.toISOString = function () { return "2026-11-11T09:30:12.345Z"; };
    const w = new JsonWikiStore(path.join(s.dir, "wiki2"));
    await w.saveDay({ ...d0, summary: "a" });
    await w.removeDay(D);
    await w.saveDay({ ...d0, summary: "b" });
    await w.removeDay(D);
    const t = path.join(s.dir, "wiki2", "trash", "days");
    const both = await Promise.all((await fs.readdir(t)).sort().map(async (n) => JSON.parse(await fs.readFile(path.join(t, n), "utf8")).summary));
    assert.deepEqual(both.sort(), ["a", "b"], "both exclusive copies kept");
  } finally {
    fsp.link = realLink;
    Date.prototype.toISOString = realIso;
  }
});

test("26 T3: undo → re-run → answer → undo again: two trash copies, the first not overwritten; answers still on the page", async () => {
  const s = await answeredNight();
  const first = (await s.wiki.getDay(D))!;
  await undoNight(s.p, D);
  await writeJsonAtomic(s.p.run(D), { ...((await readJsonStrict(s.p.run(D))) as any), status: "collected" });
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "done");
  await s.wiki.answerDay(D, s.q.id, "第二次的回答");
  const second = (await s.wiki.getDay(D))!;
  await undoNight(s.p, D);
  const copies = await trashDays(s.dir);
  assert.equal(copies.length, 2, "both trash copies are there");
  assert.deepEqual(copies, [first, second], "each copy is complete");
  assert.deepEqual((await s.wiki.getDay(D))!.answers.map((a) => a.answer), ["第二次的回答"]);
});

test("26 T4: a crash mid-write is recovered without losing the answers merged into the half-written page", async () => {
  const s = await answeredNight();
  const d0 = (await s.wiki.getDay(D))!;
  await writeJsonAtomic(s.p.run(D), { ...((await readJsonStrict(s.p.run(D))) as any), status: "writing" });
  assert.equal(d0.runId, ((await readJsonStrict(s.p.run(D))) as any).runId);
  assert.deepEqual(await recoverInterrupted(s.p), [D]);
  const d = await s.wiki.getDay(D);
  assert.ok(d, "the half-written page keeps the author's answers");
  assert.deepEqual(d.answers, d0.answers);
  assert.deepEqual([d.summary, d.items], ["", []]);
  assert.deepEqual(await trashDays(s.dir), [d0]);
});

test("26 T5: after undo, a re-run of the night writes a new page that still carries the author's answers", async () => {
  const s = await answeredNight();
  const answers = (await s.wiki.getDay(D))!.answers;
  await undoNight(s.p, D);
  await writeJsonAtomic(s.p.run(D), { ...((await readJsonStrict(s.p.run(D))) as any), status: "collected" });
  assert.equal(await runNight(s.p, D, { call: s.call, model: "claude-opus-5-5" }), "done");
  const d = (await s.wiki.getDay(D))!;
  assert.equal(d.items.length, 2);
  assert.deepEqual(d.answers, answers, "the re-run carries the answers");
});

test("26 T6: the same date undone twice at the same instant — both trash copies kept, each complete (no overwrite)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "undo2-"));
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const base: DayReview = { date: D, summary: "v1", items: [], questions: [{ id: "q1", date: D, text: "q?", kind: "open" }], answers: [], created_at: "x" };
  const realIso = Date.prototype.toISOString;
  Date.prototype.toISOString = function () { return "2026-11-11T09:30:12.345Z"; }; // same stamp → same first-choice name
  try {
    await w.saveDay(base);
    await w.answerDay(D, "q1", "第一次");
    const a = (await w.getDay(D))!;
    const r1 = await w.removeDay(D);
    await w.saveDay({ ...base, summary: "v2" });
    await w.answerDay(D, "q1", "第二次");
    const b = (await w.getDay(D))!;
    const r2 = await w.removeDay(D);
    const copies = await trashDays(dir);
    assert.equal(copies.length, 2, "both copies are there");
    assert.deepEqual(copies, [a, b], "each copy is complete");
    assert.notEqual(r1.trash, r2.trash);
  } finally {
    Date.prototype.toISOString = realIso;
  }
});
