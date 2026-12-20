import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, answerGuard, memoryOnly, runNight, writeJsonAtomic } from "../src/core/nightly";
import { answerTraceId, fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import { purgeProject } from "../src/core/purge";
import { planMerge } from "../src/core/wikiMerge";
import { JsonWikiStore, PURGED_QUESTION, type DayReview } from "../src/core/wikiStore";
import type { DailyDraft, ParseCall } from "../src/core/dailyReview";

// 32 §3 (WP-M round 2; 30-memory-eval-report §22 known gap). An author's answer quotes its question; a question written
// before round 1 (and open / tombstone questions until now) carries no sources. Once a project was revoked there may be no
// read-only project left, so the old rule ("sourceless answers are held while some project is read-only") let them go.
// Fictional data, temp folders, a fake model that records what it was SENT; no network, no real data.
// PROVES (fail closed): a sourceless answer is sent only when code can show its question can't quote a revoked or purged
// project — (b) no unsendable stored record on or before the question's day, (c) no purge whose project's first record is
// on or before that day (older purges without that date: from the start); anything unreadable → held. An answer WITH sources
// citing a revoked project's kept records, or a record no longer stored (purged), is held too (coordinator 11-24: extends
// 31 §4.2, answers only). Revoking with
// purge clears the text of sourceless questions from the project's first record on (the author's answer words stay), their
// stored answer records and what rests only on them, and logs the purge. New open / tombstone questions carry sources.
// End to end: after revoke + purge, and after revoke without purge, re-running the day sends A none of the old question.
// DOES NOT PROVE: how many real answers are held (no real data was looked at — see the report's worst case).

const scopeAll = { memory: new Set(["proj:/x/open"]), readOnly: false };
const ans = (date: string, q: string, sources?: string[]): Trace => ({ id: answerTraceId(date, q), source: "answer", at: "2026-03-20T10:00:00Z", text: `Q: ${q} — author answered: 好`, untrusted: false, ...(sources ? { meta: { sources } } : {}) });
const day = (date: string, traces: Trace[]): DayTraces => ({ date, collectedAt: "", sources: [], traces });

test("memoryOnly: sourceless answers by the guard; with sources, a held record holds it even with no read-only project", () => {
  const d = day("2026-03-20", [ans("2026-03-02", "早的问题"), ans("2026-03-05", "晚的问题"), ans("2026-03-05", "带来源", ["cc:secret:1"]), ans("2026-03-05", "干净来源", ["chat:1"])]);
  const ids = (x: DayTraces) => x.traces.map((t) => t.text.slice(3, 8));
  assert.deepEqual(ids(memoryOnly(d, scopeAll)), ["早的问题 ", "晚的问题 ", "带来源 —", "干净来源 "], "no guard yet (first print): as before");
  const g = { unprovable: (q: string) => q >= "2026-03-03", answerHeld: (s?: string[]) => !!s?.includes("cc:secret:1") };
  assert.deepEqual(ids(memoryOnly(d, scopeAll, g)), ["早的问题 ", "干净来源 "]);
  assert.deepEqual(ids(memoryOnly(d, { ...scopeAll, readOnly: true }, { ...g, unprovable: () => false })), ["干净来源 "], "read-only: sourceless never");
});

async function dataDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oldans-"));
  return { dir, p: new NightlyPaths(dir) };
}
const secretId = (dir: string) => `proj:${path.join(dir, "code", "quiet-heron")}`;
const openId = (dir: string) => `proj:${path.join(dir, "code", "open-kite")}`;
async function consent(dir: string, secret: "granted" | "revoked") {
  await writeJsonAtomic(path.join(dir, "consent.json"), {
    [openId(dir)]: { granted: true, at: "x", label: "open-kite", path: openId(dir).slice(5) },
    [secretId(dir)]: { granted: secret === "granted", at: "x", label: "quiet-heron", path: secretId(dir).slice(5) },
  });
}

test("answerGuard (b): a revoked project's kept records from day F on make sourceless answers from F on unprovable", async () => {
  const { dir, p } = await dataDir();
  try {
    await consent(dir, "revoked");
    await writeJsonAtomic(p.traces("2026-03-03"), day("2026-03-03", [{ id: "cc:heron:1", source: "claude-code", projectId: secretId(dir), at: "2026-03-03T09:00:00Z", text: "x", untrusted: true }]));
    await writeJsonAtomic(p.traces("2026-03-01"), day("2026-03-01", [{ id: "git:open-kite:aaaaaaaaaa", source: "git", projectId: openId(dir), at: "2026-03-01T09:00:00Z", text: "y", untrusted: false }]));
    const { sendScope } = await import("../src/core/nightly");
    const g = await answerGuard(p, await sendScope(dir));
    assert.deepEqual(["2026-03-02", "2026-03-03", "2026-03-09"].map((q) => g.unprovable!(q)), [false, true, true]);
    assert.equal(g.answerHeld?.(["cc:heron:1"]), true);
    assert.equal(g.answerHeld?.(["git:open-kite:aaaaaaaaaa"]), false);
    await consent(dir, "granted");
    const ok = await answerGuard(p, await sendScope(dir));
    assert.equal(ok.unprovable!("2026-03-09"), false, "nothing revoked, nothing purged: as before");
    assert.equal(ok.answerHeld?.(["git:open-kite:aaaaaaaaaa"]), false);
    assert.equal(ok.answerHeld?.(["cc:gone:1"]), true, "a source no longer stored (purged): held");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("answerGuard (c): purges.json spans, older audit purges from the start, anything unreadable → all held", async () => {
  const { dir, p } = await dataDir();
  try {
    await consent(dir, "granted");
    const { sendScope } = await import("../src/core/nightly");
    const g = async () => answerGuard(p, await sendScope(dir));
    await writeJsonAtomic(path.join(dir, "wiki", "purges.json"), [{ at: "2026-03-10", firstRecord: "2026-03-03" }, { at: "2026-03-11", firstRecord: null }]);
    let x = await g();
    assert.deepEqual(["2026-03-02", "2026-03-05", "2026-03-10", "2026-03-12"].map((q) => x.unprovable!(q)), [false, true, true, false]);
    await fs.writeFile(path.join(dir, "wiki", "audit.jsonl"), JSON.stringify({ at: "2026-02-20T10:00:00Z", action: "purge", entries: 1 }) + "\n" + JSON.stringify({ at: "2026-03-10T10:00:00Z", action: "purge", firstRecord: "2026-03-03" }) + "\n");
    x = await g();
    assert.deepEqual(["2026-01-01", "2026-02-21", "2026-03-02"].map((q) => x.unprovable!(q)), [true, false, false], "an older purge line: from the start to its day");
    await fs.appendFile(path.join(dir, "wiki", "audit.jsonl"), '{"action":"purge", broken\n');
    x = await g();
    assert.equal(x.unprovable!("2026-03-02"), true, "a broken purge line: all held");
    await fs.writeFile(path.join(dir, "wiki", "audit.jsonl"), "");
    await fs.writeFile(path.join(dir, "wiki", "purges.json"), "{not json");
    x = await g();
    assert.equal(x.unprovable!("2026-03-02"), true, "unreadable purges.json: all held");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("purge: sourceless questions from the project's first record on lose their text (answers keep the author's words); records and what rests on them go; logged", async () => {
  const { dir, p } = await dataDir();
  try {
    const P = { id: secretId(dir), label: "quiet-heron" };
    const QOLD = "上周的事怎么样了？", QNEW = "ZEBRA 那个项目的发布顺利吗？", QOPEN = "ZEBRA 的测试修好了吗？";
    await writeJsonAtomic(p.traces("2026-03-03"), day("2026-03-03", [{ id: "cc:heron:1", source: "claude-code", projectId: P.id, at: "2026-03-03T09:00:00Z", text: "ZEBRA", untrusted: true }]));
    await writeJsonAtomic(p.traces("2026-03-20"), day("2026-03-20", [ans("2026-03-05", QNEW), ans("2026-03-01", QOLD)]));
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay({ date: "2026-03-01", summary: "", items: [], created_at: "", questions: [QOLD], answers: [{ question: QOLD, answer: "好", at: "2026-03-20T10:00:00Z" }] } as DayReview);
    await w.saveDay({ date: "2026-03-05", summary: "", items: [], created_at: "", questions: [QNEW, { id: "q_open", date: "2026-03-05", kind: "open", text: QOPEN }, { id: "q_clean", date: "2026-03-05", kind: "open", text: "跑步了吗？", sources: ["chat:1"] }],
      answers: [{ question: QNEW, answer: "很顺利", at: "2026-03-20T10:00:00Z" }] } as DayReview);
    await w.saveDay({ date: "2026-03-20", summary: "", created_at: "", questions: [], answers: [],
      items: [{ id: "i_rest", text: "ZEBRA 发布顺利", kind: "outcome", sources: [answerTraceId("2026-03-05", QNEW)] }, { id: "i_old", text: "上周的事好了", kind: "did", sources: [answerTraceId("2026-03-01", QOLD)] }] } as DayReview);
    await purgeProject(dir, P);
    const d5 = (await w.getDay("2026-03-05"))!;
    assert.deepEqual(d5.questions.map((q) => (typeof q === "string" ? q : [q.id.startsWith("q_") ? "q" : q.id, q.text])), [["q", PURGED_QUESTION], ["q", "跑步了吗？"]], "answered → standard line; unanswered sourceless → gone; with sources → kept");
    assert.deepEqual(d5.answers.map((a) => [a.question, a.answer]), [[PURGED_QUESTION, "很顺利"]], "the author's words stay");
    assert.deepEqual((await w.getDay("2026-03-01"))!.questions, [QOLD], "before the project's first record: untouched");
    const stored = JSON.stringify(await fs.readFile(p.traces("2026-03-20"), "utf8"));
    assert.ok(!stored.includes("ZEBRA") && stored.includes(QOLD), "the stored answer record with the old question goes; the earlier one stays");
    assert.deepEqual((await w.getDay("2026-03-20"))!.items.map((i) => i.id), ["i_old"], "an item resting only on it goes");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "wiki", "purges.json"), "utf8")).map((x: any) => x.firstRecord), ["2026-03-03"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("new questions carry sources: open = everything B was shown; tombstone = today's items", () => {
  const draft = { date: "2026-03-05", items: [{ id: "i1", text: "改了首页", kind: "did", sources: ["chat:1"] }], entities: [] } as unknown as DailyDraft;
  const cand = { slug: "官网", title: "官网", type: "project" as const, summary: "s", summarySources: ["git:w:9"], goalSources: ["chat:0"], authorOwned: false, entries: [{ id: "e", date: "2026-03-01", text: "t", provenance: "inferred", sources: ["git:w:1"] }] };
  const plan = planMerge({ pages: [{ slug: "", newTitle: "旧页", newType: "topic", links: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [], sameAs: "" }], question: "官网上线了吗？" }, draft, [cand], ["旧页"], new Map(), "nightly:2026-03-05");
  const by = Object.fromEntries(plan.questions.map((q) => [q.kind, [...(q.sources ?? [])].sort()]));
  assert.deepEqual(by, { tombstone: ["chat:1"], open: ["chat:0", "chat:1", "git:w:1", "git:w:9"] });
});

// ---- end to end: re-running the day the old answer was given

async function rerunWorld() {
  const { dir, p } = await dataDir();
  const Q = "ZEBRA-SECRET 那个项目的发布顺利吗？";
  const R = "2026-03-20";
  await writeJsonAtomic(p.traces("2026-03-03"), day("2026-03-03", [{ id: "cc:heron:1", source: "claude-code", projectId: secretId(dir), at: "2026-03-03T09:00:00Z", text: "ZEBRA-SECRET", untrusted: true }]));
  const traces = [ans("2026-03-05", Q), ans("2026-03-05", "ZEBRA-CITED 的问题", ["cc:heron:1"]), { id: `chat:c:${R}`, source: "assistant", at: `${R}T11:00:00Z`, text: "author said: OPENWORDS 今天跑步了", untrusted: false, meta: { session: "c" } } as Trace];
  const d = day(R, traces);
  await writeJsonAtomic(p.traces(R), d);
  await writeJsonAtomic(p.run(R), { date: R, runId: "run_1", status: "collected", reason: "x", fingerprint: fingerprint(d), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  await w.saveDay({ date: "2026-03-05", summary: "", items: [], created_at: "", questions: [Q], answers: [{ question: Q, answer: "很顺利", at: `${R}T10:00:00Z` }] } as DayReview);
  const sent: string[] = [];
  const call: ParseCall = (async ({ label, user }: { label: string; user: string }) => {
    sent.push(`${label}\n${user}`);
    return { parsed: label.startsWith("daily") ? { noteworthy: false, summary: "", items: [], entities: [] } : { pages: [], question: "" }, usage: { input_tokens: 0, output_tokens: 0 } };
  }) as any;
  return { dir, p, R, call, sent };
}

test("end to end: revoked WITHOUT purge (records kept, no read-only project) — A gets neither old answer", async () => {
  const w = await rerunWorld();
  try {
    await consent(w.dir, "revoked");
    assert.equal(await runNight(w.p, w.R, { call: w.call }), "done");
    const a = w.sent.find((s) => s.startsWith("daily"))!;
    assert.ok(a.includes("OPENWORDS"), "the day is still reviewed");
    assert.ok(!a.includes("ZEBRA"), "no old question text, sourceless or citing the revoked project");
  } finally { await fs.rm(w.dir, { recursive: true, force: true }); }
});

test("end to end: revoked and purged — A gets neither old answer; with nothing revoked both still go", async () => {
  const w = await rerunWorld();
  try {
    await consent(w.dir, "granted");
    await runNight(w.p, w.R, { call: w.call });
    assert.ok(w.sent.find((s) => s.startsWith("daily"))!.includes("ZEBRA-SECRET 那个项目"), "control: nothing revoked → sent as before");
    await consent(w.dir, "revoked");
    await purgeProject(w.dir, { id: secretId(w.dir), label: "quiet-heron" });
    w.sent.length = 0;
    assert.equal(await runNight(w.p, w.R, { call: w.call, force: true }), "done");
    const a = w.sent.find((s) => s.startsWith("daily"))!;
    assert.ok(a.includes("OPENWORDS") && !a.includes("ZEBRA"), "after the purge: no old question text");
  } finally { await fs.rm(w.dir, { recursive: true, force: true }); }
});
