import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NightlyPaths, memoryOnly, processDay, readJsonStrict, runNight, writeJsonAtomic } from "../src/core/nightly";
import { answerSource, fingerprintV1, mergeStored, type DayTraces, type Trace } from "../src/core/traces";
import { dormantProposals, planPatterns, type RejectedPattern, type WeekPatterns } from "../src/core/weeklyPatterns";
import { JsonWikiStore, PURGED_QUESTION, type CloseProposal, type DayReview, type WikiPage } from "../src/core/wikiStore";
import { purgeProject } from "../src/core/purge";
import { weekFile } from "../src/core/weeklyRun";

// The merge review of feat/wp-m-eval (2026-11-24): one test per S2 finding and the S3 ones not covered in
// weeklyRun.test.ts / uiData.test.ts / lifeSide.test.ts. Fictional data in temp folders, a scripted fake model that records
// what it was SENT, no network, no real data.

const tmp = (n: string) => fs.mkdtemp(path.join(os.tmpdir(), n));
const D = "2026-03-05";
const tr = (id: string, text: string, min = 0, o: Partial<Trace> = {}): Trace => ({ id, source: "assistant", at: `${D}T10:0${min}:00.000Z`, text, untrusted: false, meta: { session: "c1" }, ...o });
const day = (traces: Trace[]): DayTraces => ({ date: D, collectedAt: "", traces, sources: [] });
const src = (traces: Trace[]) => ({ sources: [{ name: "fake", collect: async () => ({ traces, truncated: 0, errors: [] }) }], granted: new Set<string>() }) as any;
const recorder = () => {
  const seen: { label: string; user: string }[] = [];
  const call: any = async (a: { label: string; user: string }) => {
    seen.push(a);
    return { parsed: a.label.startsWith("daily") ? { noteworthy: false, summary: "", items: [], entities: [] } : { pages: [], question: "" }, usage: { input_tokens: 0, output_tokens: 0 } };
  };
  return { seen, call };
};

// ---- S2-1: the night the record format moves to v2, a v1 draft is not reused once the same ids carry new words
test("S2-1: v1 draft + same ids with new words → the day is reviewed again and the new words are sent to A", async () => {
  const dir = await tmp("fp-up-");
  try {
    const p = new NightlyPaths(dir);
    const BASE = [tr("chat:c1:1", "author said: 今天决定不再投代理公司"), tr("chat:c1:2", "author said: 只投产品公司", 1), tr("chat:c1:3", "author said: 下周再看", 2)];
    const EDIT = [BASE[0]!, tr("chat:c1:2", "author said: 还是两类公司都投 NEWWORDS", 1), BASE[2]!];
    const v1 = fingerprintV1(day(BASE));
    await writeJsonAtomic(p.traces(D), day(BASE));
    await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "done", reason: "x", fingerprint: v1, counts: {}, truncated: 0, errors: [], at: "" });
    await writeJsonAtomic(p.draft(D), { date: D, model: "m", summary: "OLD-DRAFT", summarySources: [], items: [], observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0, fingerprint: v1 });
    assert.equal((await processDay(p, D, src(EDIT))).record?.status, "collected");
    const { seen, call } = recorder();
    assert.equal(await runNight(p, D, { call }), "done");
    assert.ok(seen.some((s) => s.label.startsWith("daily") && s.user.includes("NEWWORDS")), "A saw the new words");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S2-1 (control): v1 draft + the very same words → upgraded in place, no record rewritten, no model call", async () => {
  const dir = await tmp("fp-same-");
  try {
    const p = new NightlyPaths(dir);
    const BASE = [tr("chat:c1:1", "author said: 今天决定不再投代理公司"), tr("chat:c1:2", "author said: 只投产品公司", 1)];
    const v1 = fingerprintV1(day(BASE));
    await writeJsonAtomic(p.traces(D), day(BASE));
    await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "done", reason: "x", fingerprint: v1, counts: {}, truncated: 0, errors: [], at: "" });
    await writeJsonAtomic(p.draft(D), { date: D, model: "m", summary: "OLD-DRAFT", items: [], observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0, fingerprint: v1 });
    assert.equal((await processDay(p, D, src(BASE))).action, "unchanged");
    assert.equal((await readJsonStrict<{ summary: string }>(p.draft(D)))!.summary, "OLD-DRAFT");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- S2-2: a page pointing at a gone daily item is offered for a rewrite once for that reason, not every night
test("S2-2: staleGone marks a story once per gone item — after clearStale the same gone item doesn't mark it again", async () => {
  const dir = await tmp("stale-once-");
  try {
    const w = new JsonWikiStore(dir);
    await w.upsertStory({ title: "找工作", goal: "找到工作", beats: [{ date: "2026-03-01", itemId: "it_gone", text: "投了简历", sources: ["chat:x"] } as any], origin: "nightly:2026-03-01" }, "t");
    assert.deepEqual(await w.staleGone(), ["找工作"]);
    await w.clearStale(["找工作"]); // rewritten that night
    assert.deepEqual(await w.staleGone(), []); // night 2: same reason, no new rewrite (no forced B/C call)
    assert.deepEqual(await w.staleGone(), []);
    // a DIFFERENT step going is a new reason: marked again, once
    const pg = (await w.getPage("找工作"))!;
    pg.beats!.push({ id: "b2", date: "2026-03-02", itemId: "it_gone2", text: "二面", sources: ["chat:y"], provenance: "inferred" });
    await writeJsonAtomic(path.join(dir, "pages", "找工作.json"), pg);
    assert.deepEqual(await w.staleGone(), ["找工作"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- S2/S3: an answer carries its question's sources; while a project is read-only, only answers about allowed records go
test("S2/S3: memoryOnly — answers about a held record, or that can't say what they quote, are not sent while a project is read-only", () => {
  const ans = (id: string, sources?: string[]): Trace => ({ id, source: "answer", at: "", text: `Q: ${id}`, untrusted: false, ...(sources ? { meta: { sources } } : {}) });
  const d = day([ans("a-held", ["cc:secret:1"]), ans("a-ok", ["chat:1"]), ans("a-legacy")]);
  const held = (s: string[] | undefined) => !!s?.includes("cc:secret:1");
  const ids = (x: DayTraces) => x.traces.map((t) => t.id);
  assert.deepEqual(ids(memoryOnly(d, { memory: new Set(), readOnly: false })), ["a-held", "a-ok", "a-legacy"]); // all memory on: as before
  assert.deepEqual(ids(memoryOnly(d, { memory: new Set(), readOnly: true }, { held })), ["a-ok"]);
  assert.deepEqual(ids(memoryOnly(d, { memory: new Set(), readOnly: true })), []); // what is held not known yet: none
});

test("S2/S3: answering a question keeps its sources on the answer, and the answers source passes them on", async () => {
  const dir = await tmp("ans-src-");
  try {
    const w = new JsonWikiStore(dir);
    await w.saveDay({ date: D, summary: "", items: [], answers: [], created_at: "", questions: [
      { id: "q_p", date: D, kind: "pending", slug: "x", pendingId: "pd", text: "「x」的待办「SECRET-TASK」看起来已经完成了。要关掉吗？", sources: ["cc:secret:1"] },
      { id: "q_o", date: D, kind: "open", text: "上传修好了吗？" }] } as DayReview);
    await w.answerDay(D, "q_p", "已完成");
    await w.answerDay(D, "q_o", "修好了");
    const today = new Date().toLocaleDateString("sv-SE");
    const got = (await answerSource(path.join(dir, "days")).collect(today)).traces;
    const bySource = Object.fromEntries(got.map((t) => [t.text.includes("SECRET-TASK") ? "pending" : "open", t.meta?.sources]));
    assert.deepEqual(bySource, { pending: ["cc:secret:1"], open: undefined });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- S2-4: revoking a project purges the new derived text too
test("S2-4: purge removes a story step's background, the close proposal, the questions and the weekly patterns resting on the project", async () => {
  const dir = await tmp("purge-new-");
  try {
    const P = { id: "proj:/fixtures/secret", label: "secret" };
    await writeJsonAtomic(path.join(dir, "wiki", "traces", `${D}.json`), day([tr("cc:s:1", "SECRET", 0, { projectId: P.id }), tr("chat:1", "author said: 累", 1)]));
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay({ date: D, summary: "", answers: [], created_at: "",
      items: [{ id: "i_s", text: "SECRET-ITEM", kind: "outcome", sources: ["cc:s:1"] }, { id: "i_c", text: "作者说「累」", kind: "felt", sources: ["chat:1"], verbatim: true }],
      questions: [
        { id: "q_close", date: D, kind: "close", slug: "s", text: "「s」看起来有结果了：SECRET-REASON。要收起吗？", sources: ["cc:s:1"] },
        { id: "q_keep", date: D, kind: "close", slug: "s", text: "「s」21 天没有新进展。要收起吗？", sources: ["chat:1"] }] } as DayReview);
    await w.answerDay(D, "q_close", "先不收");
    const story: WikiPage = { slug: "s", title: "s", type: "story", status: "active", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
      beats: [{ id: "b1", date: D, itemId: "i_c", text: "累", sources: ["chat:1"], provenance: "inferred", context: [{ itemId: "i_s", kind: "stuck", text: "SECRET-CONTEXT", sources: ["cc:s:1"] }] }],
      closeProposal: { kind: "reached", reason: "SECRET-REASON", items: ["i_s"], proposedAt: D, status: "open", origin: `nightly:${D}`, sources: ["cc:s:1"] },
      closeHistory: [{ kind: "ended", reason: "OLD-SECRET-REASON", items: [], proposedAt: D, status: "dismissed", origin: "x", sources: ["cc:s:1"] }] };
    await writeJsonAtomic(path.join(dir, "wiki", "pages", "s.json"), story);
    const np = new NightlyPaths(dir);
    const ptn = (id: string, ev: string) => ({ id, kind: "other", text: id, evidence: [{ date: D, itemId: ev }], provenance: "inferred", status: "kept", origin: "weekly:2026-W10" });
    await writeJsonAtomic(weekFile(np, "2026-W10"), { week: "2026-W10", status: "done", attempts: 1, runId: "r", model: "m", created_at: "", patterns: [ptn("SECRET-PATTERN", "i_s"), ptn("LIFE-PATTERN", "i_c")] });
    await writeJsonAtomic(path.join(dir, "wiki", "patterns", "rejected.json"), [{ id: "pt_r1", kind: "other", text: "SECRET-REJECTED", evidence: [{ date: D, itemId: "i_s" }], rejectedAt: "" }]);
    // 32 §2 (coordinator 11-24): a page citing the project, merged into another — snapshot, redirect, alias, question
    const pgx = (slug: string, sources: string[]): WikiPage => ({ slug, title: slug, type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
      timeline: sources.map((x, n) => ({ id: `e_${x}`, date: D, text: `记录 ${x}`, provenance: "inferred" as const, sources: [x] })) });
    await writeJsonAtomic(path.join(dir, "wiki", "pages", "secret-oldname.json"), pgx("secret-oldname", ["cc:s:1", "chat:1"]));
    await writeJsonAtomic(path.join(dir, "wiki", "pages", "keep.json"), pgx("keep", ["chat:1"]));
    const d0 = (await w.getDay(D))!;
    d0.questions.push({ id: "q_same", date: D, kind: "same", slug: "keep", other: "secret-oldname", text: "「keep」和「secret-oldname」是不是同一件事？", sources: ["cc:s:1", "chat:1"] });
    await writeJsonAtomic(path.join(dir, "wiki", "days", `${D}.json`), d0);
    await w.answerSame(D, "q_same", "a");
    assert.equal(await w.redirectOf("secret-oldname"), "keep");

    const r = await purgeProject(dir, P);
    const everything = async () => {
      let all = "";
      for (const sub of ["pages", "days", "patterns"]) for (const n of await fs.readdir(path.join(dir, "wiki", sub))) all += await fs.readFile(path.join(dir, "wiki", sub, n), "utf8");
      return all;
    };
    const text = await everything();
    for (const secret of ["SECRET-CONTEXT", "SECRET-REASON", "SECRET-PATTERN", "SECRET-REJECTED", "SECRET-ITEM"]) assert.ok(!text.includes(secret), `${secret} purged`);
    // 32 §2: the merged-away page's old name is gone everywhere (snapshot, redirect, alias, pair, question)
    const sameFile = await fs.readFile(path.join(dir, "wiki", "same.json"), "utf8");
    assert.deepEqual(await fs.readdir(path.join(dir, "wiki", "merged")), [], "merge snapshot cleared");
    assert.ok(!text.includes("secret-oldname") && !sameFile.includes("secret-oldname"), "old title: no alias, no question text, no redirect / pair");
    const d = (await w.getDay(D))!;
    assert.deepEqual(d.questions.map((q) => (typeof q === "string" ? q : q.id)), ["q_keep", "q_same"]); // the other project-free question stays
    assert.deepEqual(d.answers.map((a) => [a.question, a.answer]), [[PURGED_QUESTION, "先不收"], [PURGED_QUESTION, "合成一页，叫「keep」"]]); // the author's words stay
    assert.ok(text.includes("LIFE-PATTERN"));
    assert.ok(r.derived >= 4 && r.patterns === 2, JSON.stringify(r)); // the counts the settings page reports
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- S3: migrateMemory --undo only takes a manifest it wrote (inside <wiki>/migrations/)
test("S3: migrateMemory --undo refuses a manifest outside <wiki>/migrations/ and renames nothing", async () => {
  const dir = await tmp("mig-undo-");
  try {
    const wiki = path.join(dir, "wiki");
    await fs.mkdir(path.join(wiki, "migrations"), { recursive: true });
    const outside = path.join(dir, "elsewhere.json");
    await fs.writeFile(outside, JSON.stringify({ version: 1, at: "", origin: "x", changes: [] }));
    const run = (manifest: string) => promisify(execFile)("npx", ["tsx", "src/migrateMemory.ts", "--wiki", wiki, "--undo", manifest], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH!, HOME: dir, TMPDIR: os.tmpdir() } });
    await assert.rejects(run(outside), /must be a \.json file in/);
    await fs.access(outside); // not renamed
    const inside = path.join(wiki, "migrations", "m.json");
    await fs.writeFile(inside, JSON.stringify({ version: 1, at: "", origin: "x", changes: [] }));
    await run(inside);
    await fs.access(path.join(wiki, "migrations", "m.undone.json"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("S2-4: a close proposal records the sources of the steps it cites (all steps for dormant) — what purge and answers judge by", async () => {
  const dir = await tmp("cp-src-");
  try {
    const w = new JsonWikiStore(dir);
    const story = (slug: string): WikiPage => ({ slug, title: slug, type: "story", status: "active", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
      beats: [{ id: "b1", date: D, itemId: "i_1", text: "a", sources: ["chat:1"], provenance: "inferred" }, { id: "b2", date: D, itemId: "i_2", text: "b", sources: ["cc:s:1"], provenance: "inferred" }] });
    for (const s of ["reached", "dormant"]) await writeJsonAtomic(path.join(dir, "pages", `${s}.json`), story(s));
    assert.deepEqual((await w.proposeClose("reached", { kind: "reached", reason: "r", items: ["i_2"], proposedAt: D, status: "open", origin: "o" }))!.closeProposal!.sources, ["cc:s:1"]);
    assert.deepEqual((await w.proposeClose("dormant", { kind: "dormant", reason: "r", items: [], proposedAt: D, status: "open", origin: "o" }))!.closeProposal!.sources, ["chat:1", "cc:s:1"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- merge re-review (11-24)
test("re-review S2: after a purge, the old answer record (question quoting the project) is gone from the store and never sent again", async () => {
  const dir = await tmp("purge-ans-");
  try {
    const today = new Date().toLocaleDateString("sv-SE");
    const P = { id: "proj:/fixtures/p", label: "p" };
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay({ date: today, summary: "", answers: [], created_at: "", items: [{ id: "i_1", text: "按回答写的条目 SECRETWORDS", kind: "decided", sources: ["x"] }], questions: [
      { id: "q1", date: today, kind: "conflict", slug: "x", text: "「X」上次写的是「SECRETWORDS」，今天的记录是「Y」。以哪个为准？", sources: ["cc:p1"] }] } as DayReview);
    await w.answerDay(today, "q1", "以今天为准");
    const src = answerSource(path.join(dir, "wiki", "days"));
    const first = (await src.collect(today)).traces;
    // the day's item rests on the answer record (as A would cite it)
    const d0 = (await w.getDay(today))!; d0.items[0]!.sources = [first[0]!.id]; await writeJsonAtomic(path.join(dir, "wiki", "days", `${today}.json`), d0);
    const stored = path.join(dir, "wiki", "traces", `${today}.json`);
    await writeJsonAtomic(stored, { date: today, collectedAt: "", sources: [], traces: [{ id: "cc:p1", source: "claude-code", projectId: P.id, at: `${today}T01:00:00Z`, text: "SECRETWORDS", untrusted: true }, ...first] });
    await purgeProject(dir, P);
    const after = (await readJsonStrict<DayTraces>(stored))!;
    assert.ok(!JSON.stringify(after).includes("SECRETWORDS"), "stored records no longer hold the old question");
    const again = memoryOnly(mergeStored({ date: today, collectedAt: "", sources: [], traces: (await src.collect(today)).traces }, after, new Set()), { memory: new Set(), readOnly: false });
    assert.ok(!JSON.stringify(again.traces).includes("SECRETWORDS"), "nothing sent quotes it");
    assert.ok(again.traces.some((t) => t.text.includes("以今天为准")), "the author's answer itself still goes");
    assert.ok(!JSON.stringify(await w.getDay(today)).includes("SECRETWORDS"), "an item resting on that answer record goes too");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("re-review S3-1: purge removes only patterns resting on the revoked records; a rejected one stays as a marker that still blocks the claim", async () => {
  const dir = await tmp("purge-pt-");
  try {
    const P = { id: "proj:/fixtures/secret", label: "secret" };
    await writeJsonAtomic(path.join(dir, "wiki", "traces", `${D}.json`), day([tr("cc:s:1", "SECRET", 0, { projectId: P.id }), tr("chat:1", "author said: 累", 1)]));
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay({ date: D, summary: "", answers: [], questions: [], created_at: "",
      items: [{ id: "i_s", text: "SECRET-ITEM", kind: "outcome", sources: ["cc:s:1", "chat:1"] }, { id: "i_c", text: "累", kind: "felt", sources: ["chat:1"] }] } as DayReview);
    const np = new NightlyPaths(dir);
    const ptn = (id: string, ev: string[]) => ({ id, kind: "other", text: id, evidence: ev.map((itemId) => ({ date: D, itemId })), provenance: "inferred", status: "kept", origin: "weekly:2026-W10" });
    // UNRELATED rests on an item missing for another reason (a night undone): not this purge's business
    await writeJsonAtomic(weekFile(np, "2026-W10"), { week: "2026-W10", status: "done", attempts: 1, runId: "r", model: "m", created_at: "", patterns: [ptn("SECRET-PATTERN", ["i_s", "i_c"]), ptn("UNRELATED", ["i_c", "i_undone"])] });
    const rejected = { id: "r1", kind: "other", text: "SECRET-REJECTED 两次都卡在部署", evidence: [{ date: D, itemId: "i_s" }], rejectedAt: new Date().toISOString() };
    await writeJsonAtomic(path.join(dir, "wiki", "patterns", "rejected.json"), [rejected]);
    await purgeProject(dir, P);
    const wk = (await readJsonStrict<WeekPatterns>(weekFile(np, "2026-W10")))!;
    assert.deepEqual(wk.patterns.map((x) => x.id), ["UNRELATED"]);
    const rj = (await readJsonStrict<RejectedPattern[]>(path.join(dir, "wiki", "patterns", "rejected.json")))!;
    assert.equal(rj.length, 1);
    assert.ok(!JSON.stringify(rj).includes("SECRET-REJECTED"));
    // the marker still blocks the same claim
    const plan = planPatterns({ patterns: [{ kind: "other", text: rejected.text, evidence: ["i_a", "i_b"], counter: [], question: "" }] } as any,
      { week: "2026-W11", today: "2026-03-20", items: [{ id: "i_a", date: "2026-03-16", kind: "stuck", text: "a", sources: ["chat:9"] }, { id: "i_b", date: "2026-03-18", kind: "stuck", text: "b", sources: ["chat:9"] }], sourceTexts: () => "", rejected: rj });
    assert.equal(plan.patterns.length, 0);
    assert.ok(plan.dropped.some((x) => /rejected/.test(x.why)));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("re-review S3-2: purge keeps a dismissed close proposal's cooldown (kind, status, dates) without its words", async () => {
  const dir = await tmp("purge-cd-");
  try {
    const P = { id: "proj:/fixtures/secret", label: "secret" };
    await writeJsonAtomic(path.join(dir, "wiki", "traces", `${D}.json`), day([tr("cc:s:1", "SECRET", 0, { projectId: P.id })]));
    const dismissed: CloseProposal = { kind: "dormant", reason: "SECRET-DORMANT", items: [], proposedAt: D, status: "dismissed", closedAt: D, origin: "x", sources: ["cc:s:1"] };
    const story: WikiPage = { slug: "s", title: "s", type: "story", status: "active", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
      beats: [{ id: "b1", date: "2026-01-01", itemId: "i_x", text: "old", sources: ["chat:1"], provenance: "inferred" }], closeHistory: [{ ...dismissed }], closeProposal: { ...dismissed } };
    await writeJsonAtomic(path.join(dir, "wiki", "pages", "s.json"), story);
    await purgeProject(dir, P);
    const pg = (await new JsonWikiStore(path.join(dir, "wiki")).getPage("s"))!;
    assert.ok(!JSON.stringify(pg).includes("SECRET-DORMANT"));
    assert.deepEqual([pg.closeProposal?.status, pg.closeHistory?.[0]?.status, pg.closeHistory?.[0]?.closedAt], ["dismissed", "dismissed", D]);
    // the cooldown still holds: no dormant proposal within 30 days of that dismissal
    assert.deepEqual(dormantProposals([pg], "2026-03-20"), []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("re-review S3-3: an item that comes back leaves goneSeen — gone again, the page is offered for a rewrite again", async () => {
  const dir = await tmp("stale-back-");
  try {
    const w = new JsonWikiStore(dir);
    await w.upsertStory({ title: "找工作", goal: "找到工作", beats: [{ date: "2026-03-01", itemId: "it_1", text: "投了简历", sources: ["chat:x"] } as any], origin: "nightly:2026-03-01" }, "t");
    assert.deepEqual(await w.staleGone(), ["找工作"]);
    await w.clearStale(["找工作"]);
    await w.saveDay({ date: "2026-03-01", summary: "", answers: [], questions: [], created_at: "", items: [{ id: "it_1", text: "投了简历", kind: "did", sources: ["chat:x"] }] } as DayReview); // rewritten back
    assert.deepEqual(await w.staleGone(), []);
    assert.equal((await w.getPage("找工作"))!.goneSeen, undefined);
    await fs.rm(path.join(dir, "days", "2026-03-01.json")); // and gone again
    assert.deepEqual(await w.staleGone(), ["找工作"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- merge re-review 3 (11-24)
test("re-review 3 S2: a stray file name in days/ (a Finder / sync copy) is skipped — the wiki, staleGone and purge still work", async () => {
  const dir = await tmp("day-stray-");
  try {
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    const d = { date: D, summary: "", answers: [], questions: [], created_at: "", items: [{ id: "i_1", text: "x", kind: "did", sources: ["chat:1"] }] } as DayReview;
    await w.saveDay(d);
    await fs.copyFile(path.join(dir, "wiki", "days", `${D}.json`), path.join(dir, "wiki", "days", `${D} 2.json`));
    await fs.writeFile(path.join(dir, "wiki", "days", "notes.json"), "{}");
    assert.deepEqual((await w.listReadableDays()).map((x) => x.date), [D]); // once, not twice
    assert.equal((await w.listDays()).length, 1); // the strict reader doesn't throw either
    assert.deepEqual(await w.staleGone(), []);
    await purgeProject(dir, { id: "proj:/fixtures/none", label: "none" });
    assert.equal((await answerSource(path.join(dir, "wiki", "days")).collect(D)).traces.length, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("re-review 3 S3: two purged answers on one day keep distinct record ids", async () => {
  const dir = await tmp("purge-ids-");
  try {
    const today = new Date().toLocaleDateString("sv-SE");
    const P = { id: "proj:/fixtures/p", label: "p" };
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await writeJsonAtomic(path.join(dir, "wiki", "traces", `${today}.json`), { date: today, collectedAt: "", sources: [], traces: [{ id: "cc:p1", source: "claude-code", projectId: P.id, at: `${today}T01:00:00Z`, text: "S", untrusted: true }] });
    await w.saveDay({ date: today, summary: "", answers: [], created_at: "", items: [], questions: [
      { id: "q1", date: today, kind: "conflict", slug: "x", text: "Q-ONE", sources: ["cc:p1"] },
      { id: "q2", date: today, kind: "conflict", slug: "x", text: "Q-TWO", sources: ["cc:p1"] }] } as DayReview);
    await w.answerDay(today, "q1", "A1");
    await w.answerDay(today, "q2", "A2");
    await purgeProject(dir, P);
    const ids = (await answerSource(path.join(dir, "wiki", "days")).collect(today)).traces.map((t) => t.id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
