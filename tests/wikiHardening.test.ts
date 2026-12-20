import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { JsonWikiStore, TombstoneError, entryId } from "../src/core/wikiStore";

// M4.2 phase C store hardening (PLAN_M4_2 §6, review B1/B2/M1/M2/M3): the author's edits survive a
// concurrent nightly write in ANOTHER process; corrupt ≠ missing; trash is a tombstone; a night
// can be retracted without touching what the author edited; answered questions survive re-runs.

const fresh = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wikih-"));
  return { dir, w: new JsonWikiStore(dir) };
};
const e = (date: string, text: string, sources: string[]) => ({ date, text, provenance: "inferred" as const, sources });

test("two processes writing the same page: every write survives (shared lock, atomic files)", async () => {
  const { dir, w } = await fresh();
  await w.upsertPage({ title: "alpha", type: "project", timeline: [] }, "init");
  const script = `
    import { JsonWikiStore } from ${JSON.stringify(path.resolve("src/core/wikiStore.ts"))};
    const w = new JsonWikiStore(${JSON.stringify(dir)});
    for (let i = 0; i < 15; i++) await w.upsertPage({ title: "alpha", type: "project", origin: "nightly:2026-10-28",
      timeline: [{ date: "2026-10-28", text: "child " + i, provenance: "inferred", sources: ["git:x:" + i] }] }, "child");`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "inherit" });
  const done = new Promise((r) => child.on("exit", r));
  for (let i = 0; i < 15; i++) await w.upsertPage({ title: "alpha", type: "project", timeline: [e("2026-10-29", "parent " + i, ["cc:" + i])] }, "parent");
  assert.equal(await done, 0);
  const pg = (await w.getPage("alpha"))!;
  assert.equal(pg.timeline.length, 30, "no lost update");
  assert.deepEqual((await fs.readdir(path.join(dir, "pages"))).filter((n) => !n.endsWith(".json")), [], "no temp files left");
});

test("a corrupt page file is NOT treated as missing — the write aborts and the file is untouched", async () => {
  const { dir, w } = await fresh();
  await w.upsertPage({ title: "alpha", type: "project", summary: "mine" }, "init");
  await w.editPage("alpha", { summary: "my words" });
  const f = path.join(dir, "pages", "alpha.json");
  await fs.writeFile(f, '{"slug":"alpha","summ');
  await assert.rejects(w.upsertPage({ title: "alpha", type: "project", summary: "pipeline" }, "nightly"), /corrupt/);
  assert.equal(await fs.readFile(f, "utf8"), '{"slug":"alpha","summ');
});

test("a page the author deleted is a tombstone: the pipeline can't recreate it; restore still works", async () => {
  const { w } = await fresh();
  await w.upsertPage({ title: "pwned topic", type: "topic", timeline: [e("2026-10-28", "x", ["a"])] }, "nightly");
  await w.deletePage("pwned topic");
  await assert.rejects(w.upsertPage({ title: "pwned topic", type: "topic", origin: "nightly:2026-10-29" }, "nightly"), TombstoneError);
  assert.equal(await w.isTombstoned("pwned-topic"), true);
  assert.ok(await w.restorePage("pwned-topic"));
  assert.ok(await w.upsertPage({ title: "pwned topic", type: "topic" }, "after restore"));
});

test("entry ids include the text: two facts citing the same traces on one day stay two entries", async () => {
  const { w } = await fresh();
  const pg = await w.upsertPage({ title: "a", type: "project", timeline: [e("2026-10-28", "修好上传端口", ["git:1"]), e("2026-10-28", "加了回归测试", ["git:1"])] }, "n");
  assert.equal(pg.timeline.length, 2);
  assert.notEqual(entryId("d", ["s"], "x"), entryId("d", ["s"], "y"));
});

test("a fact the author deleted isn't resurrected under new citations or a rewording", async () => {
  const { w } = await fresh();
  let pg = await w.upsertPage({ title: "a", type: "project", timeline: [e("2026-10-28", "修好上传端口", ["git:1", "cc:1"])] }, "n");
  await w.deleteEntry("a", pg.timeline[0]!.id);
  pg = await w.upsertPage({ title: "a", type: "project", timeline: [e("2026-10-28", "修好上传端口。", ["git:1", "cc:2"])] }, "re-run");
  assert.equal(pg.timeline.filter((x) => !x.deleted).length, 0);
});

test("retractOrigin: removes only that night's untouched writes; author-edited entries, confirmed summary and other nights stay", async () => {
  const { w } = await fresh();
  const N = "nightly:2026-10-28";
  await w.upsertPage({ title: "old", type: "project", summary: "v0", origin: "nightly:2026-10-27", timeline: [e("2026-10-27", "older night", ["a"])] }, "n27");
  let pg = await w.upsertPage({ title: "old", type: "project", summary: "v1 from the 28th", origin: N, links: ["new"], timeline: [e("2026-10-28", "keep me (edited)", ["b"]), e("2026-10-28", "drop me", ["c"])] }, "n28");
  await w.editPage("old", { entryId: pg.timeline.find((x) => x.text.startsWith("keep"))!.id, entryText: "author's words" });
  await w.upsertPage({ title: "brand new", type: "topic", origin: N, timeline: [e("2026-10-28", "only that night", ["d"])] }, "n28");
  const r = await w.retractOrigin(N);
  assert.deepEqual(r.pages, ["brand-new"]);
  pg = (await w.getPage("old"))!;
  assert.deepEqual(pg.timeline.map((x) => x.text).sort(), ["author's words", "older night"]);
  assert.equal(pg.summary, "v0", "pipeline summary of that night reverted");
  assert.deepEqual(pg.links, []);
  assert.equal(await w.getPage("brand-new"), null);
  assert.equal(await w.isTombstoned("brand-new"), false, "undo is not a tombstone");
  // an author-confirmed summary is never reverted
  await w.upsertPage({ title: "old", type: "project", summary: "v2", origin: "nightly:2026-10-29" }, "n29");
  await w.confirm("old", "summary");
  await w.retractOrigin("nightly:2026-10-29");
  assert.equal((await w.getPage("old"))!.summary, "v2");
});

test("conflicts: stored, never applied; resolving keep/take/own edits as the author", async () => {
  const { w } = await fresh();
  await w.upsertPage({ title: "p", type: "project", summary: "uses SQLite" }, "n");
  await w.editPage("p", { summary: "uses SQLite (my words)" });
  let pg = await w.upsertPage({ title: "p", type: "project", origin: "nightly:2026-10-29", conflicts: [{ target: "summary", was: "uses SQLite (my words)", now: "uses Postgres for cloud", sources: ["cc:9"], date: "2026-10-29" }] }, "n");
  pg = await w.upsertPage({ title: "p", type: "project", origin: "nightly:2026-10-29", conflicts: [{ target: "summary", was: "x", now: "uses Postgres for cloud", sources: ["cc:9"], date: "2026-10-29" }] }, "re-run");
  assert.equal(pg.conflicts!.length, 1, "deduped");
  assert.equal(pg.summary, "uses SQLite (my words)");
  pg = await w.resolveConflict("p", pg.conflicts![0]!.id, "take");
  assert.equal(pg.summary, "uses Postgres for cloud");
  assert.equal(pg.summaryProvenance, "confirmed");
  assert.equal(pg.conflicts![0]!.status, "resolved");
});

test("questions: by id, across days; an answered question survives a re-run that rewords it; expired ones stop", async () => {
  const { w } = await fresh();
  const q = (id: string, text: string, date: string, expiresAt = "2026-11-05") => ({ id, date, text, kind: "open" as const, expiresAt });
  await w.saveDay({ date: "2026-10-27", summary: "", items: [], questions: [q("q_a", "旧问题？", "2026-10-27", "2026-10-28")], answers: [], created_at: "x" });
  await w.saveDay({ date: "2026-10-28", summary: "", items: [], questions: [q("q_b", "上传修好了吗？", "2026-10-28")], answers: [], created_at: "x" });
  await w.saveDay({ date: "2026-10-29", summary: "", items: [], questions: ["legacy string question"], answers: [], created_at: "x" });
  assert.deepEqual((await w.openQuestions("2026-10-29")).map((x) => x.text), ["legacy string question", "上传修好了吗？"]);
  await w.answerDay("2026-10-28", "q_b", "修好了");
  await w.saveDay({ date: "2026-10-28", summary: "re-run", items: [], questions: [q("q_c", "上传的问题解决了吗？", "2026-10-28")], answers: [], created_at: "y" });
  const d = (await w.getDay("2026-10-28"))!;
  assert.deepEqual(d.answers.map((a) => [a.questionId, a.answer]), [["q_b", "修好了"]]);
  assert.ok(d.questions.some((x: any) => x.id === "q_b"), "answered question kept with its answer");
  assert.deepEqual((await w.openQuestions("2026-10-29")).map((x) => x.id).sort(), ["q_c", (await w.openQuestions("2026-10-29")).find((x) => x.text.startsWith("legacy"))!.id].sort());
});
