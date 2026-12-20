import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DailyDraft } from "../src/core/dailyReview";
import { planMerge, sameConflict, type Candidate } from "../src/core/wikiMerge";
import { JsonWikiStore, type WikiPage } from "../src/core/wikiStore";

// 34 §2b (coordinator 11-26, added inside task 2): the mem-03 p3 「跑步」 page got two conflict questions the same night —
// one on its summary, one on an older entry — both saying 「不跑半马，只跑 10 公里」 from the same records. Fictional data,
// a temp folder; no model, no network, no real data.
// PROVES: one night's conflicts on one page with the same set of today's records, or similar new words (≥ 0.6), are asked
// as ONE question (the summary's), carrying all of their sources; the others are stored folded into it; the author's answer
// to that one resolves them all with the same choice; undoing the night takes them all back and re-running asks one again;
// conflicts with different records and different words stay separate questions.
// DOES NOT PROVE: that the real model writes fewer duplicate conflicts (the mem-04 eval counts what is asked).

const T = "2026-05-11";
const draft = (): DailyDraft => ({ date: T, summary: "", summarySources: [], observed: [], entities: [], dropped: [], model: "m",
  items: [{ id: "i1", text: "作者决定不跑半马了，6 月只跑 10 公里", kind: "decided", sources: ["chat:c10:1", "chat:c10:2"] }, { id: "i2", text: "买了新跑鞋", kind: "did", sources: ["chat:c10:3"] }] } as unknown as DailyDraft);
const cand: Candidate = { slug: "跑步", title: "跑步", type: "topic", summary: "作者打算报名 6 月的半马。", authorOwned: false, summarySources: ["chat:c3:1"],
  entries: [{ id: "e_hm", date: "2026-05-05", text: "作者说「还是想报 6 月的半马」", provenance: "inferred", sources: ["chat:c3:2"] }, { id: "e_shoe", date: "2026-05-05", text: "旧鞋还能穿", provenance: "inferred", sources: ["chat:c3:3"] }] } as Candidate;
const pageRaw = (conflicts: { target: string; was: string; now: string; sources: string[] }[]) => ({ question: "", answered: [], questionRepeats: "",
  pages: [{ slug: "跑步", newTitle: "", newType: "topic" as const, links: [], summaryUpdate: null, conflicts, goal: null, pending: [], pendingDone: [], sameAs: "" }] });
const plan = (conflicts: Parameters<typeof pageRaw>[0]) => planMerge(pageRaw(conflicts), draft(), [cand], [], new Map(), `nightly:${T}`);

const SUM = { target: "summary", was: "作者打算报名 6 月的半马。", now: "作者决定不跑半马了，6 月只跑 10 公里，说「身体要紧」。", sources: ["chat:c10:1", "chat:c10:2"] };
const ENT = { target: "e_hm", was: "作者说「还是想报 6 月的半马」", now: "作者决定不跑半马了，6 月只跑 10 公里。", sources: ["chat:c10:2", "chat:c10:1"] };

test("planMerge: the p3 pair (same records) is asked once, as the summary's, with both conflicts' sources", () => {
  const p = plan([ENT, SUM]); // the entry's comes first from the model: the summary's is still the one asked
  const qs = p.questions.filter((q) => q.kind === "conflict");
  assert.equal(qs.length, 1);
  assert.match(qs[0]!.text, /^「跑步」上次写的是「作者打算报名 6 月的半马。」.*（页面上还有 1 处同样的旧说法，会一起改）$/);
  assert.deepEqual(new Set(qs[0]!.sources), new Set(["chat:c10:1", "chat:c10:2", "chat:c3:1", "chat:c3:2"]), "what answering it touches");
  const cs = p.inputs[0]!.conflicts!;
  const sum = cs.find((c) => c.target === "summary")!, ent = cs.find((c) => c.target === "e_hm")!;
  assert.equal(sum.foldedInto, undefined);
  assert.equal(ent.foldedInto, qs[0]!.conflictId);
});

test("planMerge: different records and different words stay two questions; similar words alone fold", () => {
  const other = { target: "e_shoe", was: "旧鞋还能穿", now: "买了新跑鞋", sources: ["chat:c10:3"] };
  assert.equal(plan([SUM, other]).questions.filter((q) => q.kind === "conflict").length, 2);
  assert.equal(plan([SUM, other]).inputs[0]!.conflicts!.some((c) => c.foldedInto), false);
  assert.equal(sameConflict({ now: SUM.now, sources: ["a"] }, { now: "作者决定不跑半马了，6 月只跑 10 公里，说「身体要紧」", sources: ["b"] }), true, "≥ 0.6 words, different records");
  assert.equal(sameConflict({ now: "x", sources: [] }, { now: "y", sources: [] }), false, "no records is not the same set");
  assert.equal(sameConflict({ now: "二面定在周三下午", sources: ["a"] }, { now: "三面定在周三下午", sources: ["b"] }), false, "review S3-2: a different stage never folds");
  assert.equal(sameConflict({ now: "改用 Postgres 存数据", sources: ["a", "b"] }, { now: "云端数据库定下来了", sources: ["b", "a"] }), true, "the same records, different words");
  assert.equal(sameConflict({ now: "改用 Postgres 存数据", sources: ["a", "b"] }, { now: "云端数据库定下来了", sources: ["a"] }), false, "a different set");
});

test("store: answering the asked one resolves the folded one with the same choice; undoing the night takes both back; re-run folds again", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cfold-"));
  try {
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    const base: WikiPage = { slug: "跑步", title: "跑步", type: "topic", summary: cand.summary, summaryProvenance: "inferred", summarySources: ["chat:c3:1"], links: [], created_at: "", updated_at: "",
      timeline: cand.entries.map((e) => ({ ...e, provenance: "inferred" as const, sources: e.sources ?? [] })) };
    await fs.mkdir(path.join(dir, "wiki", "pages"), { recursive: true });
    await fs.writeFile(path.join(dir, "wiki", "pages", "跑步.json"), JSON.stringify(base));
    const write = async () => { const p = plan([SUM, ENT]); for (const i of p.inputs) await w.upsertPage(i, "t"); return p.questions.find((q) => q.kind === "conflict")!; };
    let q = await write();
    let pg = (await w.getPage("跑步"))!;
    assert.deepEqual(pg.conflicts!.map((c) => [c.target, c.status, !!c.foldedInto]), [["summary", "open", false], ["e_hm", "open", true]]);
    // undo the night: both go; re-run: both back, folded again
    await w.retractOrigin(`nightly:${T}`);
    assert.deepEqual((await w.getPage("跑步"))!.conflicts ?? [], []);
    q = await write();
    pg = (await w.getPage("跑步"))!;
    assert.deepEqual(pg.conflicts!.map((c) => [c.target, c.status, c.foldedInto === q.conflictId]), [["summary", "open", false], ["e_hm", "open", true]]);
    // 「以今天为准」 on the one asked: both resolved, each target takes its own new words
    pg = await w.resolveConflict("跑步", q.conflictId!, "take");
    assert.deepEqual(pg.conflicts!.map((c) => c.status), ["resolved", "resolved"]);
    assert.equal(pg.summary, SUM.now);
    assert.equal(pg.timeline.find((e) => e.id === "e_hm")!.text, ENT.now);
    assert.equal(pg.timeline.find((e) => e.id === "e_shoe")!.text, "旧鞋还能穿", "nothing else touched");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("store: 「以原来为准」 keeps both; the author's own words go to both", async () => {
  for (const choice of ["keep", { text: "6 月跑 10 公里" }] as const) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cfold-"));
    try {
      const w = new JsonWikiStore(path.join(dir, "wiki"));
      await fs.mkdir(path.join(dir, "wiki", "pages"), { recursive: true });
      await fs.writeFile(path.join(dir, "wiki", "pages", "跑步.json"), JSON.stringify({ slug: "跑步", title: "跑步", type: "topic", summary: cand.summary, summaryProvenance: "inferred", summarySources: ["chat:c3:1"], links: [], created_at: "", updated_at: "", timeline: cand.entries }));
      const p = plan([SUM, ENT]);
      for (const i of p.inputs) await w.upsertPage(i, "t");
      const pg = await w.resolveConflict("跑步", p.questions[0]!.conflictId!, choice);
      const want = choice === "keep" ? [cand.summary, cand.entries[0]!.text] : ["6 月跑 10 公里", "6 月跑 10 公里"];
      assert.deepEqual([pg.summary, pg.timeline.find((e) => e.id === "e_hm")!.text], want);
      assert.deepEqual(pg.conflicts!.map((c) => c.status), ["resolved", "resolved"]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
});
