import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ParseCall } from "../src/core/dailyReview";
import {
  assertJudgeDiffers, blindPair, citeMap, expandDay, fakeCall, loadPersonas, memoryOffProbe, metrics, modelJudge, nearDup, renderSnapshot,
  replayPersona, resolvePlants, rubricPass, snapshot, RUBRIC, UNRESOLVED, type Judge, type Persona, type Snapshot,
} from "../src/evalMemoryLib";

// WP-M step 2/3 (docs/gohan/29 §C). What these tests prove: the persona fixtures are well-formed (every planted answer
// resolves to a real trace), the eval's code metrics compute what they claim on hand-made snapshots, the replay drives the
// CURRENT nightly pipeline end to end with a fake model at $0, judges are swappable and must differ from the writer, and the
// memory-off probe detects request content. What they do NOT prove: anything about real model quality — fake-model scores
// mean nothing; no real model, key or author data is used.

const DIR = path.join(import.meta.dirname, "fixtures", "personas");
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "evalmem-test-"));

test("personas: three, distinct profiles, 10–14 days, every planted answer resolves to a trace", async () => {
  const ps = await loadPersonas(DIR);
  assert.equal(ps.length, 3);
  assert.deepEqual(ps.map((p) => p.profile).sort(), ["coding", "job-life", "mixed-noncode"]);
  for (const p of ps) {
    assert.ok(p.days.length >= 10 && p.days.length <= 14, `${p.id}: ${p.days.length} days`);
    const r = resolvePlants(p);
    for (const pl of p.plants) assert.ok(r.get(pl.id)!.length >= pl.evidence.length, pl.id);
    for (const k of ["cross-day-pattern", "goal-outcome", "emotion-event", "quiet-decision"]) assert.ok(p.plants.some((x) => x.kind === k), `${p.id} lacks ${k}`);
    // fictional paths only: nothing under a real home folder
    for (const pr of p.projects) assert.match(pr.path, /^\/fixtures\//);
    // trace ids unique within the persona (a collision would merge two facts)
    const ids = p.days.flatMap((d) => expandDay(p, d).map((t) => t.id));
    assert.equal(new Set(ids).size, ids.length, `${p.id}: duplicate trace ids`);
  }
  assert.ok(ps.some((p) => p.plants.some((x) => x.kind === "renamed-project")));
  assert.ok(ps.some((p) => p.plants.some((x) => x.kind === "memory-off")), "a memory-off case for window A's fix");
});

test("a fixture typo in a plant's evidence fails loudly", async () => {
  const [p] = await loadPersonas(DIR);
  const bad: Persona = { ...p!, plants: [{ ...p!.plants[0]!, evidence: [{ date: p!.days[0]!.date, match: "这句话不存在" }] }] };
  assert.throws(() => resolvePlants(bad), /not found/);
});

test("nearDup: copies and paraphrase-by-trimming count, different facts do not", () => {
  assert.ok(nearDup("修复了 CSV 导入的时区问题", "修复了CSV导入的时区问题。"));
  assert.ok(nearDup("作者修复了 CSV 导入的时区问题", "修复了 CSV 导入的时区问题"));
  assert.ok(!nearDup("修复了 CSV 导入的时区问题", "给报表加了按类别汇总"));
});

const P: Persona = {
  id: "t", label: "t", profile: "coding", background: "", projects: [],
  topics: [{ title: "ledgerly", aliases: ["tally"] }, { title: "演讲", aliases: [] }],
  days: [], plants: [
    { id: "o", kind: "goal-outcome", description: "", evidence: [], keywords: [["演讲", "接受"]], layer: "synth", after: "2026-03-11", story: ["演讲"] },
    { id: "q", kind: "quiet-decision", description: "", evidence: [], keywords: [["周末", "不写代码"]], layer: "any" },
  ],
};
const S: Snapshot = {
  days: [
    { date: "2026-03-05", summary: "", items: [{ kind: "did", text: "提交了演讲投稿", sources: ["a"] }] },
    { date: "2026-03-07", summary: "", items: [{ kind: "decided", text: "决定以后周末不写代码", sources: ["b"] }] },
  ],
  pages: [
    { title: "tally", type: "project", summary: "记账工具", summaryDate: "2026-03-02", pending: [], timeline: [{ date: "2026-03-05", text: "提交了演讲投稿" }, { date: "2026-03-09", text: "新功能" }] },
    { title: "ledgerly", type: "project", summary: "改名后的工具", pending: [], timeline: [] },
  ],
  stories: [{ title: "Northwind 演讲", goal: "在大会上讲", status: "active", summary: "演讲被接受", beats: [{ date: "2026-03-05", text: "提交了演讲投稿", confirmed: false }, { date: "2026-03-12", text: "修了一个 bug", confirmed: false }] }],
  patterns: [], questions: [],
};

test("metrics on a hand-made snapshot: duplication, split topic, staleness, beats after an outcome, plant recall layers", () => {
  const m = metrics(S, P);
  assert.equal(m.downstream, 4);
  assert.equal(m.downstreamPerItem, 2); // 4 downstream lines for 2 daily items
  assert.equal(m.duplicated, 2); // the投稿 line copied into a page and a story
  assert.deepEqual(m.splitTopics, ["ledgerly"]); // tally + ledgerly pages for one topic
  assert.equal(m.staleDaysMax, 7); // summary of 03-02, last entry 03-09
  assert.equal(m.attachedAfterOutcome, 1); // the 03-12 beat on the talk story after the 03-11 outcome
  assert.equal(m.storiesOpenAfterOutcome, 1);
  const o = m.plants.find((x) => x.id === "o")!, q = m.plants.find((x) => x.id === "q")!;
  assert.equal(o.inSynth, true); // story summary
  assert.equal(q.inDays, true);
  assert.equal(q.inSynth, false);
  assert.equal(m.plantRecall, 1);
});

test("rendered snapshot is neutral (no model or version names) and carries citations when asked", () => {
  const txt = renderSnapshot(S, new Map([["a", "author bookmarked: 投稿"]]));
  assert.match(txt, /出处：author bookmarked: 投稿/);
  assert.doesNotMatch(txt, /opus|sonnet|baseline|基线|改造/i);
});

test("judges: writer and judge must differ; a missing rubric score is an error, not a pass; blind pair cancels position bias", async () => {
  const fake = modelJudge(fakeCall(), "claude-sonnet-5-5");
  assert.throws(() => assertJudgeDiffers("claude-sonnet-5-5", { primary: fake }), /writer model/);
  assert.doesNotThrow(() => assertJudgeDiffers("claude-opus-5-5", { primary: fake }));
  const r = await fake.rubric(P, "x");
  assert.equal(Object.keys(r.scores).length, RUBRIC.length);
  const short: ParseCall = (async () => ({ parsed: { scores: [{ dim: "citation", score: 5, reason: "" }], plants: [] }, usage: { input_tokens: 0, output_tokens: 0 } })) as any;
  await assert.rejects(modelJudge(short, "m").rubric(P, "x"), /left out/);
  assert.equal(rubricPass({ citation: 4, causal: 4, insight: 4, redundancy: 4, newInfo: 3, actionable: 3, emotion: 4, structure: 3, staleness: 4, recall: 3 }), true); // rest avg 3.5
  assert.equal(rubricPass({ citation: 3, causal: 5, insight: 5, redundancy: 5, newInfo: 5, actionable: 5, emotion: 5, structure: 5, staleness: 5, recall: 5 }), false);
  // a judge that always picks the first position: A wins once, B wins once → 0, not a win for A
  const firstPicker: Judge = { ...fake, pair: async () => ({ winner: "X", reason: "", newInsight: "neither", usd: 0 }) };
  assert.equal((await blindPair(firstPicker, P, "a", "b")).score, 0);
  const prefersA: Judge = { ...fake, pair: async (_p, x) => ({ winner: x === "a" ? "X" : "Y", reason: "", newInsight: "neither", usd: 0 }) };
  const won = await blindPair(prefersA, P, "a", "b");
  assert.equal(won.score, 1);
  assert.equal(won.reasons.length, 2); // the judge's reasons are kept
});

test("replay: the fake model drives the CURRENT nightly pipeline over a persona at $0; only changes and milestones go downstream", async () => {
  const p = (await loadPersonas(DIR)).find((x) => x.id === "p1-coder")!;
  const dir = await tmp();
  try {
    const rep = await replayPersona(p, path.join(dir, "data"), fakeCall(), "claude-opus-5-5");
    assert.equal(rep.nights.length, p.days.length);
    assert.ok(rep.nights.every((n) => n.outcome === "done"), JSON.stringify(rep.nights.filter((n) => n.outcome !== "done")));
    assert.equal(rep.log.reduce((s, l) => s + l.usd, 0), 0);
    const s = await snapshot(rep.dataDir);
    assert.equal(s.days.length, p.days.length);
    assert.ok(s.pages.length > 0);
    // 30 §2.2–2.3: only state changes reach a page's timeline, only milestones become story steps
    const kindOf = new Map(s.days.flatMap((d) => d.items.map((i) => [`${d.date}|${i.text}`, i.kind] as const)));
    for (const st of s.stories) for (const b of st.beats) assert.ok(["decided", "outcome", "learned", "stuck"].includes(kindOf.get(`${b.date}|${b.text}`) ?? ""), `non-milestone step: ${b.text}`);
    const m = metrics(s, p);
    assert.ok(m.downstream < m.dayItems, `downstream ${m.downstream} vs day items ${m.dayItems}`);
    assert.ok(renderSnapshot(s, citeMap(p)).includes("出处："));
    // memory off from 03-09: the blog project's later work never reached a request
    assert.ok(!rep.log.some((l) => l.user.includes("评论区接一个第三方服务")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("memory-off probe: re-reviewing a day from before memory was switched off — reports whether the project's text was sent", async () => {
  const p = (await loadPersonas(DIR)).find((x) => x.id === "p1-coder")!;
  const dir = await tmp();
  try {
    const rep = await replayPersona(p, path.join(dir, "data"), fakeCall(), "claude-opus-5-5");
    const r = await memoryOffProbe(p, rep.dataDir, path.join(dir, "probe"));
    assert.equal(r.length, 1);
    assert.equal(r[0]!.date, "2026-03-05");
    assert.ok(r[0]!.calls > 0);
    // 27a-2, fixed by window A (main 1d558ee, docs/gohan/31): after memory is switched off (read still on), re-reviewing an
    // earlier day sends none of that project's records. Before the fix this was `true` (the baseline run of 11-24 shows it).
    assert.equal(r[0]!.leaked, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("replay budget: stops BEFORE a night that could cross the ceiling, never after", async () => {
  const p = (await loadPersonas(DIR)).find((x) => x.id === "p3-teacher")!;
  const dir = await tmp();
  try {
    // every call "costs" 10k in + 2k out on Opus = $0.08; a night with 3 calls = $0.24
    const base = fakeCall();
    const pricey: ParseCall = (async (a: any) => ({ ...(await base(a)), usage: { input_tokens: 10_000, output_tokens: 2_000 } })) as any;
    const rep = await replayPersona(p, path.join(dir, "data"), pricey, "claude-opus-5-5", { maxUsd: 1 });
    const spent = rep.log.reduce((s, l) => s + l.usd, 0);
    assert.ok(spent > 0 && spent <= 1, `spent ${spent}`);
    assert.equal(rep.nights.at(-1)!.outcome, "budget-stop");
    assert.ok(rep.nights.length < p.days.length + 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("snapshot measures what is SHOWN: a pointer to a daily item counts as a copy; a dangling pointer does not", async () => {
  const dir = await tmp();
  try {
    const w = path.join(dir, "wiki");
    await fs.mkdir(path.join(w, "days"), { recursive: true });
    await fs.mkdir(path.join(w, "pages"), { recursive: true });
    const day = { date: "2026-03-05", summary: "s", items: [{ id: "i_aaaaaaaaaa", text: "提交了演讲投稿", kind: "did", sources: ["x"] }], questions: [], answers: [], created_at: "2026-03-05T22:00:00Z" };
    await fs.writeFile(path.join(w, "days", "2026-03-05.json"), JSON.stringify(day));
    const page = { slug: "talk", title: "演讲", type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
      timeline: [
        { id: "e1", date: "2026-03-05", text: "", provenance: "inferred", sources: ["x"], itemRef: { date: "2026-03-05", itemId: "i_aaaaaaaaaa" } },
        { id: "e2", date: "2026-03-05", text: "", provenance: "inferred", sources: ["x"], itemRef: { date: "2026-03-05", itemId: "i_bbbbbbbbbb" } },
      ] };
    await fs.writeFile(path.join(w, "pages", "talk.json"), JSON.stringify(page));
    const s = await snapshot(dir);
    assert.deepEqual(s.pages[0]!.timeline.map((e) => e.text), ["提交了演讲投稿", UNRESOLVED]);
    const m = metrics(s, { ...P, topics: [] });
    assert.equal(m.downstream, 2);
    assert.equal(m.duplicated, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test("the judged snapshot shows what the redesigned page shows: related count; a close proposal only as its question", () => {
  const s: Snapshot = { ...S, pages: [{ ...S.pages[0]!, related: 3 }], stories: [{ ...S.stories[0]!, closeProposal: "演讲已被接受" }] };
  const txt = renderSnapshot(s);
  assert.match(txt, /（还有 3 条相关记录，在每日复盘里）/);
  // 30 §4 rule 8: a close proposal reaches the reader as a question on the day page, not as text inside the story
  // (rejudge 11-24: the judge read an in-story line as "system noise")
  assert.doesNotMatch(txt, /建议收起/);
  assert.doesNotMatch(renderSnapshot(S), /相关记录|建议收起/); // nothing of the kind on a baseline snapshot
});

test("snapshot shows only questions still open on the last day (as the page does)", async () => {
  const dir = await tmp();
  try {
    const w = path.join(dir, "wiki", "days");
    await fs.mkdir(w, { recursive: true });
    const q = (id: string, expiresAt: string) => ({ id, date: "2026-03-01", kind: "open", text: id, expiresAt });
    await fs.writeFile(path.join(w, "2026-03-01.json"), JSON.stringify({ date: "2026-03-01", summary: "", items: [], questions: [q("old", "2026-03-08"), q("live", "2026-03-12")], answers: [], created_at: "" }));
    await fs.writeFile(path.join(w, "2026-03-10.json"), JSON.stringify({ date: "2026-03-10", summary: "", items: [], questions: [], answers: [], created_at: "" }));
    assert.deepEqual((await snapshot(dir)).questions.map((x) => x.text), ["live"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test("position bias (after2 §7): a verdict from separate rubrics; the pair prompt asks for each side's notes first", async () => {
  const { rubricVerdict } = await import("../src/evalMemoryLib");
  const base = { citation: 5, causal: 5, insight: 2, redundancy: 2, newInfo: 2, actionable: 3, emotion: 3, structure: 3, staleness: 3, recall: 4 };
  assert.deepEqual(rubricVerdict({ ...base, insight: 4, redundancy: 4 }, base), { diff: 0.5, verdict: "THIS" });
  assert.deepEqual(rubricVerdict(base, { ...base, insight: 3 }), { diff: -0.125, verdict: "tie" });
  assert.deepEqual(rubricVerdict({ ...base, citation: 1 }, base).verdict, "tie"); // citation / causal are pass lines, not in the mean
  const seen: string[] = [];
  const j = modelJudge((async (a: any) => { seen.push(a.system); return { parsed: { xNotes: { good: [], bad: [] }, yNotes: { good: [], bad: [] }, winner: "X", reason: "r", newInsight: "X" }, usage: { input_tokens: 0, output_tokens: 0 } }; }) as any, "m");
  assert.equal((await j.pair(P, "a", "b")).winner, "X");
  assert.match(seen[0]!, /先分别评：xNotes/);
  assert.match(seen[0]!, /不要因为先看到哪一份就偏向它/);
});

test("33 metrics: repeats within 14 days (strict = the product's check, loose = Jaccard ≥ 0.4), marks, empty and thin pages", () => {
  const s: Snapshot = { ...S,
    pages: [...S.pages, { title: "inkpot", type: "project", summary: "", pending: [], timeline: [], related: 1 }, { title: "作品集", type: "project", summary: "", pending: [], timeline: [], related: 5 },
      { title: "tally2", type: "project", summary: "s", pending: ["换类型（看起来已完成，2026-03-12：换完了）"], pendingLooks: 1, timeline: [] }],
    questions: [{ date: "2026-03-04", text: "投稿交上了吗？", looks: { date: "2026-03-05", text: "提交了演讲投稿" } }],
    asked: [{ date: "2026-03-01", text: "演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？" }, { date: "2026-03-02", text: "演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？" },
      { date: "2026-03-03", text: "演讲大纲里第二部分想清楚了吗？" }, { date: "2026-03-30", text: "演讲大纲第二部分（纯文本账本的取舍）现在想清楚了吗？" }] };
  const m = metrics(s, P);
  assert.deepEqual([m.repeatQuestions, m.repeatLoose], [1, 2], "3/02 repeats 3/01; 3/03 only loosely; 3/30 is past 14 days");
  assert.deepEqual([m.looksAnswered, m.looksDone, m.emptySummaryPages, m.thinPages], [1, 1, 2, 1]);
  const r = renderSnapshot(s);
  assert.ok(r.includes("投稿交上了吗？（看起来 2026-03-05 已经有答案：提交了演讲投稿）") && r.includes("等处理：换类型（看起来已完成，2026-03-12：换完了）"));
});
