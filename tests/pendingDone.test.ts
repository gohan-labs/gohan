import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, runNight, writeJsonAtomic } from "../src/core/nightly";
import { fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import type { ParseCall } from "../src/core/dailyReview";
import { JsonWikiStore, pendingId } from "../src/core/wikiStore";

// Coordinator 11-24 (after-run 2: a done 等我处理 stayed open): an open 等我处理 that today's items show as done becomes a
// QUESTION, never a silent close. Fictional data, a scripted fake model. Proves: the ask needs today's outcome / decided /
// did items in the author's own words; it is recorded once on the item; 已完成 closes it, 还没有 keeps it and keeps it
// quiet for 30 days; undoing the night takes an unanswered ask back. No real model.

const D = "2026-03-12", D0 = "2026-03-10";
const T: Trace = { id: "chat:c:1", source: "assistant", at: `${D}T10:00:00.000Z`, text: "author said: 内部日期都换成 ZonedDate 了", untrusted: false, meta: { session: "c" } };
const OTHER: Trace = { id: "cc:x:1", source: "claude-code", project: "tally", at: `${D}T11:00:00.000Z`, text: "Claude said: 已替换为 ZonedDate", untrusted: true };
const PENDING = "下周决定是否把日期改成带时区的类型";
const z = { input_tokens: 0, output_tokens: 0 };

async function world(src: Trace) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pdone-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day: DayTraces = { date: D, collectedAt: "", traces: [src], sources: [] };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "collected", reason: "x", fingerprint: fingerprint(day), fpVersion: 2, counts: {}, truncated: 0, errors: [], at: "" });
  await wiki.upsertPage({ title: "tally", type: "project", origin: `nightly:${D0}`, pending: [{ date: D0, text: PENDING, sources: ["chat:c:0"] }] }, "t");
  const fake: ParseCall = (async ({ label }: { label: string }) => {
    if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "s", items: [{ text: "内部日期全部换成 ZonedDate", kind: "did", sources: [src.id] }], entities: [{ title: "tally", type: "project", items: [0] }] }, usage: z };
    if (label.startsWith("merge")) return { parsed: { pages: [{ slug: "tally", newTitle: "", newType: "project", links: [{ item: 0, change: null }], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [{ text: PENDING, items: [0] }] }], question: "" }, usage: z };
    return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: z };
  }) as any;
  return { dir, p, wiki, fake };
}
const pid = pendingId("tally", PENDING);

test("asked once as a question; 已完成 closes it", async () => {
  const { dir, p, wiki, fake } = await world(T);
  try {
    assert.equal(await runNight(p, D, { call: fake }), "done");
    const q = (await wiki.getDay(D))!.questions.find((x) => typeof x !== "string" && x.kind === "pending");
    assert.ok(q && typeof q !== "string" && q.pendingId === pid && /看起来已经完成了/.test(q.text));
    // merge review S2/S3: it carries the sources of what it quotes (the 等我处理 and today's item), and so does its answer
    assert.deepEqual(typeof q !== "string" && q!.sources, ["chat:c:0", "chat:c:1"]);
    const item = (await wiki.getPage("tally"))!.pending!.find((x) => x.id === pid)!;
    assert.deepEqual([item.status, item.doneAsk?.status], ["open", "open"]); // a question, not a close
    const pg = await wiki.answerPendingDone(D, q!.id, true);
    assert.equal(pg.pending!.find((x) => x.id === pid)!.status, "done");
    assert.deepEqual((await wiki.getDay(D))!.answers[0]!.sources, ["chat:c:0", "chat:c:1"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("还没有 keeps it and keeps it quiet for 30 days; undo takes an unanswered ask back; others' words alone never ask", async () => {
  const { dir, p, wiki, fake } = await world(T);
  try {
    await runNight(p, D, { call: fake });
    const q = (await wiki.getDay(D))!.questions.find((x) => typeof x !== "string" && x.kind === "pending") as { id: string };
    await wiki.answerPendingDone(D, q.id, false);
    const item = (await wiki.getPage("tally"))!.pending!.find((x) => x.id === pid)!;
    assert.deepEqual([item.status, item.doneAsk?.status], ["open", "dismissed"]);
    assert.equal(await wiki.askPendingDone("tally", pid, "2026-03-20", "nightly:2026-03-20"), false); // within 30 days
    assert.equal(await wiki.askPendingDone("tally", pid, "2026-04-12", "nightly:2026-04-12"), true);
    await wiki.retractOrigin("nightly:2026-04-12");
    assert.equal((await wiki.getPage("tally"))!.pending!.find((x) => x.id === pid)!.doneAsk, undefined);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
  const theirs = await world(OTHER);
  try {
    await runNight(theirs.p, D, { call: theirs.fake });
    assert.ok(!(await theirs.wiki.getDay(D))!.questions.some((x) => typeof x !== "string" && x.kind === "pending"));
  } finally { await fs.rm(theirs.dir, { recursive: true, force: true }); }
});
