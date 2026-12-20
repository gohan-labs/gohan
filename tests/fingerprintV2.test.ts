import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, processDay, readJsonStrict, runNight, writeJsonAtomic, type RunRecord } from "../src/core/nightly";
import { fingerprint, fingerprintV1, type DayTraces, type Trace, type TraceSource } from "../src/core/traces";
import type { ParseCall } from "../src/core/dailyReview";

// 30 §5.1 + defect D3 (30 §1.1): the day's print covers CONTENT, and moving to it never re-reviews history by itself.
// Proves, on fictional traces in a temp folder with a counting fake model: (1) a v1 history is upgraded in place with ZERO
// model calls and no page written; (2) the same id with new text on a finished day is re-reviewed (D3) — also when the
// change happened before the upgrade; (3) late trivial NEW activity is still debounced; (4) a v1 draft is reused.
// Does not prove anything about real Claude Code / git collection (sources are fakes) or the author's data.

const D = "2026-03-05";
const tr = (id: string, text: string, source: Trace["source"] = "assistant", at = `${D}T10:00:00.000Z`): Trace => ({ id, source, at, text, untrusted: false, meta: { session: "c1" } });
const BASE = [tr("chat:c1:1", "author said: 今天决定不再投代理公司"), tr("chat:c1:2", "author said: 只投产品公司", "assistant", `${D}T10:01:00.000Z`), tr("chat:c1:3", "author said: 下周再看", "assistant", `${D}T10:02:00.000Z`)];
const src = (traces: Trace[]): { sources: TraceSource[]; granted: Set<string> } => ({ sources: [{ name: "fake", collect: async () => ({ traces, truncated: 0, errors: [] }) }], granted: new Set() });
const day = (traces: Trace[]): DayTraces => ({ date: D, collectedAt: "", traces, sources: [] });

async function v1History(status: RunRecord["status"], traces = BASE) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fpv2-"));
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(p.traces(D), day(traces));
  // a record as the code before 30 §5.1 wrote it: v1 print, no fpVersion
  await writeJsonAtomic(p.run(D), { date: D, runId: "run_old", status, reason: "assistant conversation", fingerprint: fingerprintV1(day(traces)), counts: {}, truncated: 0, errors: [], at: "2026-03-05T23:00:00Z" });
  return { dir, p };
}
let calls = 0;
const counting: ParseCall = (async ({ label }: { label: string }) => {
  calls++;
  return { parsed: label.startsWith("daily") ? { noteworthy: false, summary: "", items: [], entities: [] } : { pages: [], question: "" }, usage: { input_tokens: 0, output_tokens: 0 } };
}) as any;

test("v1 history, nothing new: upgraded in place to v2 — 'unchanged', no model call, no page written", async () => {
  const { dir, p } = await v1History("done");
  try {
    const o = await processDay(p, D, src(BASE));
    assert.equal(o.action, "unchanged");
    const rec = (await readJsonStrict<RunRecord>(p.run(D)))!;
    assert.equal(rec.fpVersion, 2);
    assert.equal(rec.fingerprint, fingerprint(day(BASE)));
    assert.equal(rec.status, "done");
    calls = 0;
    assert.equal(await runNight(p, D, { call: counting }), "unchanged");
    assert.equal(calls, 0);
    assert.deepEqual(await fs.readdir(path.join(dir, "wiki")).then((x) => x.sort()), ["runs", "traces"]); // no pages, no days
    // and a second night is plain v2 → v2 'unchanged'
    assert.equal((await processDay(p, D, src(BASE))).action, "unchanged");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("D3: a finished day whose record changed TEXT under the same id is re-reviewed, not filed as trivial", async () => {
  const { dir, p } = await v1History("done");
  try {
    await processDay(p, D, src(BASE)); // upgrade
    const edited = [BASE[0]!, tr("chat:c1:2", "author said: 还是两类公司都投", "assistant", `${D}T10:01:00.000Z`), BASE[2]!];
    const o = await processDay(p, D, src(edited));
    assert.equal(o.action, "written");
    assert.equal(o.record!.status, "collected"); // queued for the review — not "done … late trivial activity"
    assert.doesNotMatch(o.record!.reason, /late trivial/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a change made BEFORE the upgrade is still seen (the v2 baseline is the stored evidence, not the fresh one)", async () => {
  const { dir, p } = await v1History("done");
  try {
    const edited = [BASE[0]!, tr("chat:c1:2", "author said: 还是两类公司都投", "assistant", `${D}T10:01:00.000Z`), BASE[2]!];
    const o = await processDay(p, D, src(edited)); // first night on the new code: ids equal (v1 would say "unchanged")
    assert.equal(o.action, "written");
    assert.equal(o.record!.status, "collected");
    assert.equal(o.record!.fpVersion, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("late trivial NEW activity on a finished day is still only kept as evidence", async () => {
  const { dir, p } = await v1History("done");
  try {
    const more = [...BASE, tr("chat:c2:1", "author said: 嗯", "assistant", `${D}T21:00:00.000Z`)]; // one line in a new chat: not worth a review
    const o = await processDay(p, D, src(more));
    assert.equal(o.record!.status, "done");
    assert.match(o.record!.reason, /late trivial activity kept as evidence/);
    assert.equal(o.record!.fpVersion, 2);
    assert.equal(o.record!.fingerprint, fingerprint(day(more)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("57 1a: late activity keeps the 3-line rule — three new sentences of the author's in one chat re-review a finished day", async () => {
  const { dir, p } = await v1History("done");
  try {
    // (the FIRST review of a day needs one sentence; a day already reviewed is not reviewed again for a "晚安")
    const late = ["还没睡", "明天想早点起", "晚安"].map((t, i) => tr(`chat:c2:${i + 1}`, `author said: ${t}`, "assistant", `${D}T23:1${i}:00.000Z`));
    const o = await processDay(p, D, src([...BASE, ...late]));
    assert.equal(o.record!.status, "collected");
    assert.doesNotMatch(o.record!.reason, /late trivial/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a collected day with a v1 draft: the draft is reused (no daily call) and re-keyed to v2", async () => {
  const { dir, p } = await v1History("collected");
  try {
    await writeJsonAtomic(p.draft(D), { date: D, model: "m", summary: "", summarySources: [], items: [], observed: [], entities: [], dropped: [], traceChars: 0, tracesOmitted: 0, fingerprint: fingerprintV1(day(BASE)) });
    assert.equal((await processDay(p, D, src(BASE))).action, "unchanged");
    calls = 0;
    const labels: string[] = [];
    const spy: ParseCall = (async (a: any) => { labels.push(a.label); return counting(a); }) as any;
    assert.equal(await runNight(p, D, { call: spy }), "done");
    assert.ok(!labels.some((l) => l.startsWith("daily")), `daily call made: ${labels}`);
    const draft = (await readJsonStrict<{ fingerprint: string; fpVersion?: number }>(p.draft(D)))!;
    assert.equal(draft.fpVersion, 2);
    assert.equal(draft.fingerprint, fingerprint(day(BASE)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
