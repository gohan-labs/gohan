import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import { answerPattern, rejectedFile, runWeek, unrejectPattern, weekFile, weekForModel, weekStateLine, weekSummary, weeklyView, withoutQuoteMarks, WEEK_RUNNING_MS, type WeekSummary } from "../src/core/weeklyRun";
import { MAX_WEEKLY_ATTEMPTS, type Pattern, type WeekPatterns } from "../src/core/weeklyPatterns";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import type { DayTraces, Trace } from "../src/core/traces";
import { checkQuotes, holdsQuote } from "../src/core/quoteCheck";
import type { ParseCall } from "../src/core/dailyReview";

// docs/gohan/61 §3 step 7, 61-ink-step7-brief §2 §3 §4 (B1): weekSummary — the one reader behind the 「这一周」 block (and,
// in B2, the week_summary tool) — and weekForModel, what that tool may hand the model. Fictional data in temp folders; the
// only model is a scripted fake for runWeek (which counts its calls). No real data, no network, no paid call.
// PROVES (each on the home's data, weekSummary, AND on what would go to the model, weekForModel):
//   · a project's memory switched off, or its reading revoked, with its records KEPT on disk: every pattern resting on an
//     item from it (evidence or counter-example only) is gone; a pattern resting on the same day page's OTHER item stays;
//   · a 「今晚先别写」 day's items take their patterns away;
//   · 「不对」: not in the model's lines, the home keeps a wordless 「已不再提类似的 · 撤销」 row; undo brings both back; a
//     week file still saying open while rejected.json has the id (crash between the two writes) gives nothing; a
//     rejected.json that can't be read → "unreadable", no line anywhere;
//   · the weekly patterns or the whole nightly switched off → "off", no words; a broken consent file, config, skippedDays
//     or week file → "unreadable" (never "nothing found"), and no path or error text;
//   · the record's states: running / retry / failed (after MAX_WEEKLY_ATTEMPTS) / held / empty / undone / no record with
//     and without a day page in that week;
//   · Sunday's run missed, Monday's first run succeeds → not-yet, then the lines; Sunday settled as empty, Monday fills a
//     day page → not run again (fake model called 0 times), still "empty";
//   · the week: Monday, Sunday, across a month, across a year (ISO weeks 2026-W01 and 2026-W53);
//   · weekForModel: no quote mark left (quoteCheck's holdsQuote finds none, checkQuotes leaves the text alone), no pattern,
//     item or conversation id, no path; the projects behind the lines come back separately (for the turn's `read`).
// DOES NOT PROVE: the tool in the conversation, its taint / read marks or the reply's quote check (B2); the browser
// (tests/e2e/ink7_week_ui.py); what a real model or a real week looks like.

const TODAY = "2026-12-14"; // Monday → the week 2026-12-07 … 2026-12-13 (2026-W50)
const W = "2026-W50";
const WED = "2026-12-09", FRI = "2026-12-11";
const NOW = new Date(`${TODAY}T09:00:00`);

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink7-week-"));
  const p = new NightlyPaths(dir);
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const proj = `proj:${path.join(dir, "code", "quiet-heron")}`;
  return { dir, p, wiki, proj };
}
type World = Awaited<ReturnType<typeof world>>;
async function consent(x: World, project: "on" | "memory-off" | "revoked" | "broken") {
  const f = path.join(x.dir, "consent.json");
  if (project === "broken") return fs.writeFile(f, "{ not json");
  await writeJsonAtomic(f, {
    [x.proj]: { granted: project !== "revoked", at: "x", label: "quiet-heron", path: x.proj.slice(5) },
    ...(project === "memory-off" ? { [`memory:${x.proj}`]: { granted: false, at: "x", label: "quiet-heron", path: x.proj.slice(5) } } : {}),
  });
}
const chatId = (conv: string, day: string) => `chat:${conv}:${day}T10:00:00.000Z`;
const said = (conv: string, day: string, text: string): Trace => ({ id: chatId(conv, day), source: "assistant", at: `${day}T10:00:00.000Z`, text: `author said: ${text}`, untrusted: false, meta: { session: conv } });
const cc = (x: World, id: string, day: string): Trace => ({ id, source: "claude-code", projectId: x.proj, at: `${day}T11:00:00.000Z`, text: "改了登录页", untrusted: true });
const page = (date: string, items: DayReview["items"]): DayReview => ({ date, summary: "", summarySources: [], items, observed: [], questions: [], answers: [], status: "done", created_at: `${date}T23:05:00` } as DayReview);
const pattern = (id: string, text: string, evidence: [string, string][], counter: [string, string][] = [], over: Partial<Pattern> = {}): Pattern =>
  ({ id, kind: "other", text, evidence: evidence.map(([date, itemId]) => ({ date, itemId })), ...(counter.length ? { counter: counter.map(([date, itemId]) => ({ date, itemId })) } : {}), provenance: "inferred", status: "open", origin: `weekly:${W}`, ...over });

const TEXT_A = "你两次在面试后说「好累」。";
const TEXT_P = "你在登录页上来回改了两次。";
const TEXT_C = "你提到临时需求两次，但有一次你说“还好”。";
/** Wednesday: i_c (her own words) and i_p (project P's record) on ONE page; Friday: i_d, i_e (her own words).
 *  A rests on i_c + i_d; P on i_p + i_e; C on i_c + i_d with i_p as its counter-example. */
async function fixture(o: { project?: "on" | "memory-off" | "revoked" | "broken"; patterns?: Pattern[]; status?: WeekPatterns["status"]; config?: unknown } = {}) {
  const x = await world();
  await consent(x, o.project ?? "on");
  if (o.config !== undefined) await writeJsonAtomic(x.p.config(), o.config);
  await writeJsonAtomic(x.p.traces(WED), { date: WED, collectedAt: "", sources: [], traces: [said("c1", WED, "面试完好累"), cc(x, "cc:s1", WED)] } satisfies DayTraces);
  await writeJsonAtomic(x.p.traces(FRI), { date: FRI, collectedAt: "", sources: [], traces: [said("c2", FRI, "又是临时需求，好累")] } satisfies DayTraces);
  await x.wiki.saveDay(page(WED, [{ id: "i_c", kind: "felt", text: "作者说「面试完好累」", sources: [chatId("c1", WED)], verbatim: true }, { id: "i_p", kind: "did", text: "改了登录页", sources: ["cc:s1"] }]));
  await x.wiki.saveDay(page(FRI, [{ id: "i_d", kind: "did", text: "又来了临时需求", sources: [chatId("c2", FRI)] }, { id: "i_e", kind: "did", text: "又改了登录页", sources: [chatId("c2", FRI)] }]));
  const patterns = o.patterns ?? [
    pattern("pt_A", TEXT_A, [[WED, "i_c"], [FRI, "i_d"]]),
    pattern("pt_P", TEXT_P, [[WED, "i_p"], [FRI, "i_e"]]),
    pattern("pt_C", TEXT_C, [[WED, "i_c"], [FRI, "i_d"]], [[WED, "i_p"]]),
  ];
  await writeJsonAtomic(weekFile(x.p, W), { week: W, status: o.status ?? "done", attempts: 1, runId: "wk_x_abc", model: "m", created_at: "", patterns } satisfies WeekPatterns);
  return x;
}
const sum = (x: World, today = TODAY, now = NOW) => weekSummary(x.p, today, { now });
const texts = (s: WeekSummary) => s.lines.filter((l) => !l.undoable).map((l) => l.text);
const model = (s: WeekSummary) => weekForModel(s);
const modelTexts = (s: WeekSummary) => model(s).result.lines.map((l) => l.text);
const clean = async (x: World) => fs.rm(x.dir, { recursive: true, force: true });

test("all granted: three lines in D's order, each with its evidence days; the model gets them without quote marks and ids", async () => {
  const x = await fixture();
  try {
    const s = await sum(x);
    assert.deepEqual([s.week, s.from, s.to, s.state], [W, "2026-12-07", "2026-12-13", "ready"]);
    assert.deepEqual(texts(s), [TEXT_A, TEXT_P, TEXT_C]);
    assert.deepEqual(s.lines.map((l) => l.days), [[WED, FRI], [WED, FRI], [WED, FRI]]); // evidence days only, never the counter's
    const m = model(s);
    assert.deepEqual(m.result, { state: "ready", from: "2026-12-07", to: "2026-12-13", lines: [
      { text: "你两次在面试后说好累。", days: [WED, FRI] }, { text: TEXT_P, days: [WED, FRI] }, { text: "你提到临时需求两次，但有一次你说还好。", days: [WED, FRI] }] });
    assert.deepEqual(m.projects, [x.proj]); // P (evidence) and C (counter) rest on the project: its id goes to `read`
    const out = JSON.stringify(m.result);
    for (const bad of ["pt_", "i_c", "i_p", "chat:", "cc:", x.dir, "proj:", "wk_", ".json"]) assert.ok(!out.includes(bad), `${bad} in ${out}`);
  } finally { await clean(x); }
});

for (const how of ["memory-off", "revoked"] as const) {
  test(`撤授权保留记录 (${how}): every pattern resting on the project's item goes — home and model; the same page's other item still carries its pattern`, async () => {
    const x = await fixture({ project: how });
    try {
      const s = await sum(x);
      assert.equal(s.state, "ready");
      assert.deepEqual(texts(s), [TEXT_A], "home: only A — P (evidence) and C (counter-example) rest on the project's kept record");
      assert.deepEqual(modelTexts(s), ["你两次在面试后说好累。"], "model: only A");
      assert.ok(!JSON.stringify(model(s)).includes("登录页") && !JSON.stringify(model(s)).includes("临时需求"));
      assert.deepEqual(model(s).projects, []);
      // the records are still on disk (kept), and the day page still holds both items
      assert.equal((await x.wiki.getDay(WED))!.items.length, 2);
    } finally { await clean(x); }
  });
}

test("a counter-example alone failing takes the whole pattern away", async () => {
  const x = await fixture({ project: "memory-off", patterns: [pattern("pt_C", TEXT_C, [[WED, "i_c"], [FRI, "i_d"]], [[WED, "i_p"]])] });
  try {
    const s = await sum(x);
    assert.deepEqual([s.state, s.lines.length], ["hidden", 0]);
    assert.deepEqual(model(s).result, { state: "hidden", from: "2026-12-07", to: "2026-12-13", say: weekStateLine("hidden"), lines: [] });
  } finally { await clean(x); }
});

test("an item gone from its page (night undone), a draft page, or a missing record → the pattern goes", async () => {
  const x = await fixture();
  try {
    await x.wiki.saveDay(page(FRI, [{ id: "i_e", kind: "did", text: "又改了登录页", sources: [chatId("c2", FRI)] }])); // i_d gone
    assert.deepEqual(texts(await sum(x)), [TEXT_P]);
    await x.wiki.saveDay({ ...page(FRI, [{ id: "i_e", kind: "did", text: "又改了登录页", sources: [chatId("c2", FRI)] }]), status: "draft" } as DayReview);
    assert.equal((await sum(x)).state, "hidden", "a draft page carries nothing");
    await x.wiki.saveDay(page(FRI, [{ id: "i_e", kind: "did", text: "又改了登录页", sources: [chatId("c2", FRI)] }]));
    assert.deepEqual(texts(await sum(x)), [TEXT_P]);
    await writeJsonAtomic(x.p.traces(FRI), { date: FRI, collectedAt: "", sources: [], traces: [] }); // Friday's records gone
    assert.equal((await sum(x)).state, "hidden");
  } finally { await clean(x); }
});

test("3a: a 「今晚先别写」 day's items take their patterns away (skippedDays, and the current pausedUntil)", async () => {
  for (const config of [{ enabled: true, skippedDays: [FRI] }, { enabled: true, pausedUntil: WED }]) {
    const x = await fixture({ config });
    try {
      const s = await sum(x);
      assert.deepEqual([s.state, s.lines.length, model(s).result.lines.length], ["hidden", 0, 0], JSON.stringify(config));
    } finally { await clean(x); }
  }
});

test("不对 then 撤销: the model never gets a rejected line; the home keeps a wordless undo row for 7 days; undo brings both back", async () => {
  const x = await fixture();
  try {
    await answerPattern(x.p, W, "pt_P", "reject");
    let s = await sum(x);
    assert.deepEqual(texts(s), [TEXT_A, TEXT_C]);
    const row = s.lines.find((l) => l.pid === "pt_P")!;
    assert.deepEqual([row.undoable, row.text, row.days], [true, "", []], "the home's row says 已不再提类似的 · 撤销 — no words");
    assert.ok(!JSON.stringify(model(s)).includes("登录页"));
    assert.deepEqual(modelTexts(s).length, 2);
    // 8 days later: no undo row any more, still not for the model
    s = await sum(x, "2026-12-14", new Date(Date.now() + 8 * 86_400_000));
    assert.equal(s.lines.some((l) => l.pid === "pt_P"), false);
    await unrejectPattern(x.p, W, "pt_P");
    s = await sum(x);
    assert.deepEqual(texts(s), [TEXT_A, TEXT_P, TEXT_C]);
    assert.ok(modelTexts(s).includes(TEXT_P));
  } finally { await clean(x); }
});

test("rejected.json is the one to believe: the week file still says open (crash between the writes) → nowhere", async () => {
  const x = await fixture();
  try {
    await writeJsonAtomic(rejectedFile(x.p), [{ id: "pt_A", kind: "other", text: TEXT_A, evidence: [], rejectedAt: new Date().toISOString() }]);
    const s = await sum(x);
    assert.deepEqual(texts(s), [TEXT_P, TEXT_C]);
    assert.equal(s.lines.some((l) => l.pid === "pt_A"), false, "no undo row either: the week file can't undo it");
    assert.ok(!modelTexts(s).some((t) => t.includes("面试")));
  } finally { await clean(x); }
});

test("rejected.json can't be read → unreadable: no line on the home, none for the model, no error text", async () => {
  const x = await fixture();
  try {
    await fs.mkdir(path.dirname(rejectedFile(x.p)), { recursive: true });
    await fs.writeFile(rejectedFile(x.p), "[ broken");
    const s = await sum(x);
    assert.deepEqual([s.state, s.lines.length], ["unreadable", 0]);
    const m = JSON.stringify(model(s));
    assert.ok(m.includes(weekStateLine("unreadable")) && !/corrupt|\.json|\//.test(m.replace(/\d{4}-\d{2}-\d{2}/g, "")), m);
  } finally { await clean(x); }
});

test("weekly patterns off, or the nightly off → off: no line, no words, for the home and the model; weeklyView says disabled", async () => {
  for (const config of [{ enabled: true, weeklyPatterns: false }, { enabled: false }]) {
    const x = await fixture({ config });
    try {
      const s = await sum(x);
      assert.deepEqual([s.state, s.lines], ["off", []], JSON.stringify(config));
      const m = model(s);
      // B3 §6.3: which switch is off, in its own sentence
      const say = (config as { enabled?: boolean }).enabled === false ? "每晚整理关着，所以也没有每周小结。" : "每周找规律关着（设置 · 记忆）。";
      assert.deepEqual([m.result.state, m.result.say, m.result.lines], ["off", say, []]);
      assert.equal(s.say, say, "the home's say is the same sentence");
      for (const w of ["面试", "登录页", "临时需求"]) assert.ok(!JSON.stringify(m).includes(w));
      const v = await weeklyView(x.p, TODAY, { now: NOW });
      assert.equal(v.enabled, false);
      assert.ok(v.weeks.every((w) => !w.patterns.length), "心情和生活 and the old card get no pattern either");
    } finally { await clean(x); }
  }
});

test("a broken consent file, config, skippedDays or week file → unreadable (never 「没有找到」), no path in the result", async () => {
  const cases: [string, (x: World) => Promise<unknown>, Parameters<typeof fixture>[0]][] = [
    ["consent", async () => {}, { project: "broken" }],
    ["config", (x) => fs.writeFile(x.p.config(), "{ nope"), {}],
    ["skippedDays", async () => {}, { config: { enabled: true, skippedDays: "2026-12-09" } }],
    ["week file", (x) => fs.writeFile(weekFile(x.p, W), "{ broken"), {}],
  ];
  for (const [name, breakIt, o] of cases) {
    const x = await fixture(o);
    try {
      await fs.mkdir(path.dirname(x.p.config()), { recursive: true });
      await breakIt(x);
      const s = await sum(x);
      assert.deepEqual([s.state, s.lines.length], ["unreadable", 0], name);
      const out = JSON.stringify({ s: { ...s, projects: undefined }, m: model(s) });
      assert.ok(!out.includes(x.dir) && !/corrupt|consent|config\.json/i.test(out), `${name}: ${out}`);
    } finally { await clean(x); }
  }
});

test("the week record's states: running / retry / failed / held / empty / undone; no record with and without a day page", async () => {
  const x = await fixture();
  try {
    const put = (over: Partial<WeekPatterns>) => writeJsonAtomic(weekFile(x.p, W), { week: W, status: "done", attempts: 1, runId: "wk_x_abc", model: "m", created_at: "", patterns: [], ...over });
    const state = async () => (await sum(x)).state;
    const runId = (t: number) => `wk_${t.toString(36)}_a1b2c3`;
    await put({ status: "reserved", attempts: 1, runId: runId(NOW.getTime() - 10 * 60_000) });
    assert.equal(await state(), "running", "reserved 10 minutes ago");
    await put({ status: "reserved", attempts: 1, runId: runId(NOW.getTime() - WEEK_RUNNING_MS - 1) });
    assert.equal(await state(), "retry", "a reserved record left by a crash, an attempt left");
    await put({ status: "reserved", attempts: MAX_WEEKLY_ATTEMPTS, runId: runId(NOW.getTime() - 5 * 3_600_000) });
    assert.equal(await state(), "failed");
    await put({ status: "failed", attempts: 1 });
    assert.equal(await state(), "retry");
    await put({ status: "failed", attempts: MAX_WEEKLY_ATTEMPTS });
    assert.equal(await state(), "failed", "two attempts used: no 「今晚会再试」");
    await put({ status: "held", attempts: 0 });
    assert.equal(await state(), "unreadable");
    await put({ status: "empty" });
    assert.equal(await state(), "empty");
    await put({ status: "undone", patterns: [pattern("pt_A", TEXT_A, [[WED, "i_c"], [FRI, "i_d"]], [], { status: "kept" })] });
    assert.equal(await state(), "hidden", "a week taken back shows none of its patterns, kept ones included");
    assert.equal(model(await sum(x)).result.lines.length, 0);
    await fs.rm(weekFile(x.p, W));
    assert.equal(await state(), "not-yet", "no record, the week has day pages");
    for (const d of [WED, FRI]) await fs.rm(path.join(x.dir, "wiki", "days", `${d}.json`));
    assert.equal(await state(), "no-diary", "no record, not one day page that week");
    for (const st of ["not-yet", "no-diary", "running", "retry", "failed", "empty", "hidden", "unreadable"] as const)
      assert.ok(!/\d/.test(weekStateLine(st)), `${st}: a fixed sentence, no counts`);
  } finally { await clean(x); }
});

// ---- the nights around the week's end (runWeek with a scripted fake model that counts its calls)
const calls: string[] = [];
const fakeD: ParseCall = (async ({ user }: { user: string }) => {
  calls.push(user);
  return { parsed: { patterns: [{ kind: "other", text: "你两次提到临时需求", evidence: ["i_c", "i_d"], counter: [], question: "" }] }, usage: { input_tokens: 10, output_tokens: 10 } };
}) as any;

test("周日未结算、周一第一次成功: not-yet on Monday morning, the new line once Monday's run is done", async () => {
  const x = await fixture();
  try {
    await fs.rm(weekFile(x.p, W)); // Sunday 23:00 never ran (the computer slept)
    assert.equal((await sum(x)).state, "not-yet");
    calls.length = 0;
    const r = await runWeek(x.p, W, { today: TODAY, call: fakeD });
    assert.equal(r.outcome, "done");
    assert.equal(calls.length, 1);
    const s = await sum(x);
    assert.deepEqual([s.state, texts(s)], ["ready", ["你两次提到临时需求"]]);
    assert.deepEqual(modelTexts(s), ["你两次提到临时需求"]);
  } finally { await clean(x); }
});

test("周日已结算为没有规律、周一补齐日页: not run again (0 calls), still 「没有找到跨天的规律」", async () => {
  const x = await fixture();
  try {
    await fs.rm(weekFile(x.p, W));
    await fs.rm(path.join(x.dir, "wiki", "days", `${FRI}.json`)); // Sunday night: only Wednesday's page
    calls.length = 0;
    assert.equal((await runWeek(x.p, W, { today: "2026-12-13", call: fakeD })).outcome, "empty");
    assert.equal((await sum(x, "2026-12-14")).state, "empty");
    // Monday: Friday's page is written late (a caught-up night) — the settled week is not run again
    await x.wiki.saveDay(page(FRI, [{ id: "i_d", kind: "did", text: "又来了临时需求", sources: [chatId("c2", FRI)] }]));
    assert.equal((await runWeek(x.p, W, { today: TODAY, call: fakeD })).outcome, "skipped");
    assert.equal(calls.length, 0, "the fake model was never called");
    const s = await sum(x);
    assert.deepEqual([s.state, s.lines.length], ["empty", 0]);
    assert.equal(model(s).result.say, "上周没有找到跨天的规律。");
  } finally { await clean(x); }
});

test("the week shown: the last one that ended — Monday, Sunday, across a month, across a year (ISO W53 and W01)", async () => {
  const x = await world();
  try {
    const at = async (today: string) => { const s = await weekSummary(x.p, today, { now: NOW }); return [s.week, s.from, s.to]; };
    assert.deepEqual(await at("2026-12-14"), ["2026-W50", "2026-12-07", "2026-12-13"]); // Monday
    assert.deepEqual(await at("2026-12-20"), ["2026-W50", "2026-12-07", "2026-12-13"]); // the Sunday after: still that week
    assert.deepEqual(await at("2026-12-13"), ["2026-W49", "2026-11-30", "2026-12-06"]); // Sunday: across a month
    assert.deepEqual(await at("2027-01-04"), ["2026-W53", "2026-12-28", "2027-01-03"]); // across a year (2026 has 53 weeks)
    assert.deepEqual(await at("2026-01-05"), ["2026-W01", "2025-12-29", "2026-01-04"]);
  } finally { await clean(x); }
});

test("author 12-14 (1a): no quote mark of any kind reaches the model; the words themselves stay; quoteCheck sees no quote", () => {
  const raw = "你说「好累」『很累』“太赶了”‘嗯’\"ok\"＂行＂｢好｣〝对〞〟，'yes' 也写了⟦q1⟧；don't 和 it's 不动。";
  const out = withoutQuoteMarks(raw);
  assert.equal(out, "你说好累很累太赶了嗯ok行好对，yes 也写了q1；don't 和 it's 不动。");
  assert.equal(holdsQuote(out), false);
  const reply = `你这周两次在面试后都觉得很累：${withoutQuoteMarks(TEXT_A)}`;
  const checked = checkQuotes(reply, new Map(), []);
  assert.deepEqual([checked.text, checked.changed, checked.used.length], [reply, false, 0], "said as given — never replaced with 「那天的原话我没核对上」");
  const s: WeekSummary = { week: W, from: "2026-12-07", to: "2026-12-13", state: "ready", projects: [], lines: [{ pid: "pt_q", kind: "other", status: "open", text: raw, days: [WED, FRI] }] };
  assert.ok(!/[「」『』“”‘’"＂｢｣〝〞〟⟦⟧]/.test(JSON.parse(JSON.stringify(model(s).result.lines))[0].text));
});

test("weekForModel: a ready summary whose lines are all rejected says hidden; projects only when a line is given", () => {
  const s: WeekSummary = { week: W, from: "2026-12-07", to: "2026-12-13", state: "ready", projects: ["proj:/x"], lines: [{ pid: "pt_r", kind: "other", status: "rejected", text: "", days: [], undoable: true }] };
  assert.deepEqual(weekForModel(s), { result: { state: "hidden", from: "2026-12-07", to: "2026-12-13", say: weekStateLine("hidden"), lines: [] }, projects: [] });
});
