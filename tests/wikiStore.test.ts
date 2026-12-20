import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonWikiStore, slugify } from "../src/core/wikiStore";

async function fresh() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-"));
  return new JsonWikiStore(dir);
}

const day1 = { date: "2026-10-28", text: "3 commits: fix upload port", provenance: "observed" as const, sources: ["git:aaa", "git:bbb"] };
const day2 = { date: "2026-10-29", text: "Practised product overview", provenance: "observed" as const, sources: ["session:s1"] };

test("slugify keeps CJK titles readable and file-safe", () => {
  assert.equal(slugify("英语口语练习"), "英语口语练习");
  assert.equal(slugify("Tidewell Core / API"), "tidewell-core-api");
  assert.ok(slugify("!!!").startsWith("page-"));
});

test("upsert is idempotent: re-running the same day adds nothing new", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "tidewell-core", type: "project", timeline: [day1] }, "seed");
  const pg = await w.upsertPage({ title: "tidewell-core", type: "project", timeline: [day1, day2] }, "seed again");
  assert.equal(pg.timeline.length, 2);
  assert.equal(pg.timeline[0]!.date, "2026-10-29", "newest first");
});

test("THE AUTHOR'S EDITS WIN: a re-summary never overwrites an edited summary or entry", async () => {
  const w = await fresh();
  let pg = await w.upsertPage({ title: "tidewell-core", type: "project", summary: "model summary v1", timeline: [day1] }, "nightly");
  const id = pg.timeline[0]!.id;
  await w.editPage("tidewell-core", { summary: "My own words about Tidewell." });
  await w.editPage("tidewell-core", { entryId: id, entryText: "Fixed the upload port bug (it was the proxy)." });
  pg = await w.upsertPage(
    { title: "tidewell-core", type: "project", summary: "model summary v2", timeline: [{ ...day1, text: "model rewrite of the same day" }] },
    "nightly re-run",
  );
  assert.equal(pg.summary, "My own words about Tidewell.");
  assert.equal(pg.summaryProvenance, "confirmed");
  assert.equal(pg.timeline[0]!.text, "Fixed the upload port bug (it was the proxy).");
  assert.equal(pg.timeline[0]!.provenance, "confirmed");
});

test("an entry the author deleted is never resurrected by a re-run — and undo restores it", async () => {
  const w = await fresh();
  let pg = await w.upsertPage({ title: "t", type: "topic", timeline: [day1] }, "seed");
  const id = pg.timeline[0]!.id;
  await w.deleteEntry("t", id);
  pg = await w.upsertPage({ title: "t", type: "topic", timeline: [day1] }, "re-run");
  assert.equal(pg.timeline.length, 1);
  assert.equal(pg.timeline[0]!.deleted, true);
  pg = await w.restoreEntry("t", id);
  assert.equal(pg.timeline[0]!.deleted, false);
});

test("confirm vouches for model text without changing it, and protects it from re-summary", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "t", type: "topic", summary: "inferred text", summaryProvenance: "inferred" }, "nightly");
  let pg = await w.confirm("t", "summary");
  assert.equal(pg.summaryProvenance, "confirmed");
  pg = await w.upsertPage({ title: "t", type: "topic", summary: "different" }, "nightly");
  assert.equal(pg.summary, "inferred text");
});

test("delete page goes to trash and can be restored", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "t", type: "topic", timeline: [day1] }, "seed");
  await w.deletePage("t");
  assert.equal(await w.getPage("t"), null);
  const back = await w.restorePage("t");
  assert.equal(back!.timeline.length, 1);
});

test("about me: proposed → confirmed; forget hands back the item for undo", async () => {
  const w = await fresh();
  const g = await w.proposeAbout("goal", "Explain tidewell-core in English for 90 seconds", "conversation 10/29");
  assert.equal((await w.listAbout())[0]!.status, "proposed");
  await w.confirmAbout(g.id);
  assert.equal((await w.listAbout())[0]!.status, "confirmed");
  const gone = await w.forgetAbout(g.id);
  assert.equal((await w.listAbout()).length, 0);
  await w.restoreAbout(gone!);
  assert.equal((await w.listAbout()).length, 1);
});

test("search finds pages by summary/timeline text (case-insensitive) and skips deleted entries", async () => {
  const w = await fresh();
  const pg = await w.upsertPage({ title: "tidewell-core", type: "project", summary: "FastAPI backend", timeline: [day1] }, "seed");
  assert.equal((await w.search("fastapi"))[0]!.slug, "tidewell-core");
  assert.equal((await w.search("upload port")).length, 1);
  await w.deleteEntry("tidewell-core", pg.timeline[0]!.id);
  assert.equal((await w.search("upload port")).length, 0);
});

test("saveDay re-run replaces the draft but keeps the author's answers", async () => {
  const w = await fresh();
  const base = { date: "2026-10-29", summary: "v1", items: [], questions: ["q?"], answers: [], created_at: "x" };
  await w.saveDay(base);
  await w.saveDay({ ...base, answers: [{ question: "q?", answer: "yes, fixed", at: "t" }] });
  await w.saveDay({ ...base, summary: "v2" });
  const d = await w.getDay("2026-10-29");
  assert.equal(d!.summary, "v2");
  assert.equal(d!.answers[0]!.answer, "yes, fixed");
});

test("every write is audited", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-"));
  const w = new JsonWikiStore(dir);
  await w.upsertPage({ title: "t", type: "topic", timeline: [day1] }, "seed");
  await w.addAbout("preference", "Reply in Chinese");
  const lines = (await fs.readFile(path.join(dir, "audit.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.action), ["page.create", "about.add"]);
  assert.equal(lines[0].why, "seed");
});

test("export to Markdown includes confirmed about-me, pages and live entries only", async () => {
  const w = await fresh();
  const pg = await w.upsertPage({ title: "tidewell-core", type: "project", summary: "FastAPI backend", timeline: [day1, day2] }, "seed");
  await w.deleteEntry("tidewell-core", pg.timeline[1]!.id);
  await w.addAbout("goal", "Speak fluently");
  await w.proposeAbout("fact", "not yet confirmed");
  const md = await w.exportMarkdown();
  assert.match(md, /## 关于我[\s\S]*Speak fluently/);
  assert.doesNotMatch(md, /not yet confirmed/);
  assert.match(md, /Practised product overview/);
  assert.doesNotMatch(md, /fix upload port/);
});

test("answerDay records (and can revise) the author's answer to a review question", async () => {
  const w = await fresh();
  await w.saveDay({ date: "2026-10-29", summary: "s", items: [], questions: ["Fixed?"], answers: [], created_at: "x" });
  await w.answerDay("2026-10-29", "Fixed?", "not yet");
  const d = await w.answerDay("2026-10-29", "Fixed?", "yes");
  assert.deepEqual(d.answers.map((a) => a.answer), ["yes"]);
});

test("search matches by keywords (any word, ranked), not only the exact phrase", async () => {
  const w = await fresh();
  await w.upsertPage({ title: "tidewell-core", type: "project", timeline: [{ date: "2026-05-30", text: "1 个提交：fix(uploads): only inherit internal port", provenance: "observed", sources: ["git:6d1d013"] }] }, "seed");
  await w.upsertPage({ title: "other", type: "topic", summary: "port forwarding notes" }, "seed");
  const hits = await w.search("upload port");
  assert.equal(hits[0]!.slug, "tidewell-core", "page with both words ranks first");
  assert.equal(hits.length, 2);
  assert.deepEqual(await w.search("上传"), []);
});
