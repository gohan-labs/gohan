import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { BrokenPage, JsonWikiStore } from "../src/core/wikiStore";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { purgeProject } from "../src/core/purge";
import { NightlyPaths, recoverInterrupted, undoNight, writeJsonAtomic, readJsonStrict } from "../src/core/nightly";

// PLAN_IMPROVE §11 0.2 — a broken wiki file stays local: readers skip it, writers never touch it, nothing fails open.
const fresh = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0b-"));
  const w = new JsonWikiStore(dir);
  await w.upsertPage({ title: "good", type: "project", summary: "fine", timeline: [{ date: "2026-11-01", text: "ok", provenance: "inferred", sources: ["git:x:1"] }] }, "init");
  await w.upsertPage({ title: "victim", type: "topic", summary: "will break", origin: "nightly:2026-11-01", timeline: [{ date: "2026-11-01", text: "v", provenance: "inferred", sources: ["git:x:2"] }] }, "init");
  return { dir, w, f: path.join(dir, "pages", "victim.json") };
};
const CORRUPT: Record<string, string> = {
  parse: '{"slug":"victim","summ',
  schema: JSON.stringify({ slug: "victim", title: 42, timeline: "nope" }),
};
const bytes = (f: string) => fs.readFile(f, "utf8");

for (const [why, raw] of Object.entries(CORRUPT)) {
  test(`broken page (${why}): readers skip it, listBroken names it, strict listPages throws BrokenPage(slug)`, async () => {
    const { dir, w, f } = await fresh();
    await fs.writeFile(f, raw);
    assert.deepEqual((await w.listReadablePages()).map((p) => p.slug), ["good"]);
    const other = new JsonWikiStore(dir); // a second store instance (several exist) — the scan is on disk
    assert.deepEqual((await other.listBroken()).map((b) => [b.kind, b.slug, b.why]), [["page", "victim", why]]);
    await assert.rejects(w.listPages(), (e: any) => e instanceof BrokenPage && e.slugs.join() === "victim" && !String(e.message).includes(dir));
    await assert.rejects(w.getPage("victim"), BrokenPage);
    assert.deepEqual((await w.search("fine will")).map((h) => h.slug), ["good"]);
    assert.equal(await bytes(f), raw);
  });
}

test("broken page (read error: no permission) counts as unreadable; bytes untouched", { skip: process.getuid?.() === 0 }, async () => {
  const { w, f } = await fresh();
  await fs.chmod(f, 0o000);
  try {
    assert.deepEqual((await w.listBroken()).map((b) => [b.slug, b.why]), [["victim", "read"]]);
    assert.deepEqual((await w.listReadablePages()).map((p) => p.slug), ["good"]);
  } finally { await fs.chmod(f, 0o600); }
});

test("every write to a broken slug is refused and leaves the bytes (upsert, edit, confirm, story, restore over corrupt)", async () => {
  const { w, f } = await fresh();
  await w.upsertPage({ title: "gone", type: "topic" }, "x");
  await w.deletePage("gone"); // in the trash, restorable
  await fs.writeFile(f, CORRUPT.parse!);
  await assert.rejects(w.upsertPage({ title: "victim", type: "topic", summary: "pipeline" }, "nightly"), BrokenPage);
  await assert.rejects(w.editPage("victim", { summary: "mine" }), BrokenPage);
  await assert.rejects(w.confirm("victim", "summary"), BrokenPage);
  await assert.rejects(w.upsertStory({ slug: "victim", title: "victim", goal: "g", beats: [], origin: "nightly:x" }, "n"), BrokenPage);
  // restore writes without reading today: a broken destination must refuse it too
  const g = path.join(path.dirname(f), "gone.json");
  await fs.writeFile(g, "{half");
  await assert.rejects(w.restorePage("gone"), BrokenPage);
  assert.equal(await bytes(g), "{half");
  assert.equal(await bytes(f), CORRUPT.parse);
});

test("corruption after the store was used: the next write re-validates under the lock and refuses", async () => {
  const { w, f } = await fresh();
  const pg = (await w.getPage("victim"))!;
  await fs.writeFile(f, CORRUPT.schema!);
  await assert.rejects(w.deleteEntry("victim", pg.timeline[0]!.id), BrokenPage);
  assert.equal(await bytes(f), CORRUPT.schema);
});

test("writer loops never report success over a broken page: retract → skipped, reconcile → skipped, export names it", async () => {
  const { w, f } = await fresh();
  await fs.writeFile(f, CORRUPT.parse!);
  const r = await w.retractOrigin("nightly:2026-11-01");
  assert.deepEqual(r.skipped, ["victim"]);
  const rb = await w.reconcileBeats("2026-11-01", []);
  assert.deepEqual(rb.skipped, ["victim"]);
  const md = await w.exportMarkdown();
  assert.match(md, /good/);
  assert.match(md, /读不了.*victim/);
  assert.equal(await bytes(f), CORRUPT.parse);
});

test("revocation purge over a broken page returns incomplete with the page named; bytes untouched", async () => {
  const { dir, f } = await fresh();
  // the store lives at <data>/wiki for purgeProject
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "wp0p-"));
  await fs.cp(dir, path.join(data, "wiki"), { recursive: true });
  const vf = path.join(data, "wiki", "pages", "victim.json");
  await fs.writeFile(vf, CORRUPT.parse!);
  const r = await purgeProject(data, { id: "x", label: "x" });
  assert.deepEqual(r.incomplete, ["victim"]);
  assert.equal(r.entries, 1, "the readable page was purged");
  assert.equal(await bytes(vf), CORRUPT.parse);
  void f;
});

test("corrupt about.json and day file: /wiki readers drop that block with a hint; writes refuse", async () => {
  const { dir, w } = await fresh();
  await w.addAbout("fact", "我住在上海");
  await w.saveDay({ date: "2026-11-01", summary: "s", items: [], questions: [], answers: [], created_at: "" });
  await w.saveDay({ date: "2026-11-02", summary: "s2", items: [], questions: [], answers: [], created_at: "" });
  await fs.writeFile(path.join(dir, "about.json"), "[{oops");
  await fs.writeFile(path.join(dir, "days", "2026-11-01.json"), JSON.stringify({ date: 5 }));
  assert.deepEqual(await w.readableAbout(), []);
  assert.deepEqual((await w.listReadableDays()).map((d) => d.date), ["2026-11-02"]);
  assert.deepEqual((await w.listBroken()).map((b) => [b.kind, b.slug]).sort(), [["about", "about"], ["day", "2026-11-01"]]);
  await assert.rejects(w.addAbout("fact", "x"), BrokenPage);
  await assert.rejects(w.answerDay("2026-11-01", "q", "a"), BrokenPage);
  assert.equal((await w.openQuestions("2026-11-03")).length, 0);
  assert.equal(await bytes(path.join(dir, "about.json")), "[{oops");
});

// ---- the turn and the nightly ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
test("a turn answers over a broken page, about.json and day file; the model is told the page name; show_wiki_page on it → a hint, not a failed turn", async () => {
  const { dir, w, f } = await fresh();
  await fs.writeFile(f, CORRUPT.parse!);
  await fs.writeFile(path.join(dir, "about.json"), "{x");
  await fs.mkdir(path.join(dir, "days"), { recursive: true });
  await fs.writeFile(path.join(dir, "days", "2026-11-01.json"), "{x");
  const sent: any[] = [];
  const steps = [msg([{ type: "tool_use", id: "t1", name: "show_wiki_page", input: { slug: "victim" } }], "tool_use"), msg([{ type: "text", text: "那页读不了。" }], "end_turn")];
  const create: CreateMessage = async (p) => { sent.push(structuredClone(p)); return steps.shift() ?? msg([{ type: "text", text: "好" }], "end_turn"); };
  const a = new Assistant(w, create, { model: "m", logDir: path.join(dir, "log") });
  const r = await a.turn("c1", "打开 victim 那页", undefined);
  assert.equal(r.reply, "那页读不了。");
  const sys = JSON.stringify(sent[0].system);
  assert.match(sys, /good \[good\]/);
  assert.match(sys, /有 2 页读不了：victim、关于我（文件没动）/, "the page and about.json (0.5) in one line");
  const tr = JSON.stringify(sent[1].messages);
  assert.match(tr, /读不了/);
  assert.equal(await bytes(f), CORRUPT.parse);
});

const D = "2026-11-01";
async function night() {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "wp0n-"));
  const p = new NightlyPaths(data);
  const w = new JsonWikiStore(path.join(data, "wiki"));
  await w.upsertPage({ title: "victim", type: "topic", origin: `nightly:${D}`, timeline: [{ date: D, text: "v", provenance: "inferred", sources: ["git:a:2"] }] }, "n");
  const f = path.join(data, "wiki", "pages", "victim.json");
  await fs.writeFile(f, CORRUPT.parse!);
  return { data, p, w, f };
}
test("undo of a night over a broken page records retractSkipped; recoverInterrupted too; bytes untouched", async () => {
  const s = await night();
  await writeJsonAtomic(s.p.run(D), { date: D, runId: "run_1", status: "done", reason: "", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: "" });
  const r = await undoNight(s.p, D);
  assert.deepEqual(r.skipped, ["victim"]);
  const rec: any = await readJsonStrict(s.p.run(D));
  assert.equal(rec.status, "undone");
  assert.deepEqual(rec.retractSkipped, ["victim"]);
  await writeJsonAtomic(s.p.run(D), { ...rec, status: "writing" });
  await recoverInterrupted(s.p);
  assert.deepEqual(((await readJsonStrict(s.p.run(D))) as any).retractSkipped, ["victim"]);
  assert.equal(await bytes(s.f), CORRUPT.parse);
});
