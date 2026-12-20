import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import { weekFile, weekForModel, weekStateLine, weekSummary, weeklyView } from "../src/core/weeklyRun";
import { MAX_WEEKLY_ATTEMPTS, type WeekPatterns } from "../src/core/weeklyPatterns";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import { SYSTEM, TOOLS, WEEK_TOOL } from "../src/core/assistant";

// docs/gohan/61-ink-step7-brief §6 (B3, after the post-review): the state sentences of the 「上周」 block and week_summary.
// Fictional data in temp folders; no model, no network, no paid call.
// PROVES:
//   · §6.2 「没整理到」: only on the Monday right after the week 「…今晚整理时会补上」; Wednesday / Sunday promise nothing
//     (「上周的小结还没整理出来。」) — on weekSummary's `say` (the home) AND weekForModel's `say` (the tool);
//   · §6.3 off: the weekly switch 「每周找规律关着（设置 · 记忆）。」, the whole nightly 「每晚整理关着，所以也没有每周小结。」;
//   · §6.4 failed: 「…试了两次都没成功，不会再自动试。」; §6.8 hidden: no reason (no parentheses);
//   · §6.6 the earlier week's card says 「那一周」; §6.7 the page hand-copies no state sentence (wiki.js holds only the one
//     fallback for an unreachable /api/wiki/week, equal to weekStateLine("unreadable") word for word), and shows no link
//     in the state line (§6.4);
//   · §6.1 / §6.10 SYSTEM's week examples say 上周, never 这周; the tool's description says 上周 and to call again every time.
// DOES NOT PROVE: the browser (tests/e2e/ink7_week_ui.py), a real model following SYSTEM, the tool turn
// (tests/inkStep7Tool.test.ts checks the tool's `say` is weekSummary's).

const W = "2026-W50"; // 2026-12-07 … 2026-12-13
const WED_DAY = "2026-12-09";
const MON = "2026-12-14", WED = "2026-12-16", SUN = "2026-12-20", NEXT_MON = "2026-12-21";
const page = (date: string): DayReview => ({ date, summary: "", summarySources: [], items: [], observed: [], questions: [], answers: [], status: "done", created_at: `${date}T23:05:00` } as DayReview);

async function world(o: { config?: unknown; week?: Partial<WeekPatterns> | null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink7-b3-"));
  const p = new NightlyPaths(dir);
  await new JsonWikiStore(path.join(dir, "wiki")).saveDay(page(WED_DAY));
  if (o.config !== undefined) await writeJsonAtomic(p.config(), o.config);
  if (o.week) await writeJsonAtomic(weekFile(p, W), { week: W, status: "done", attempts: 1, runId: "wk_x_abc", model: "m", created_at: "", patterns: [], ...o.week });
  return { dir, p };
}
const at = (day: string) => new Date(`${day}T09:00:00`);

test("§6.2 not-yet: the Monday right after the week promises tonight; Wednesday and Sunday do not — home and tool alike", async () => {
  const x = await world();
  try {
    const mon = await weekSummary(x.p, MON, { now: at(MON) });
    assert.equal(mon.state, "not-yet");
    assert.equal(mon.say, "上周还没整理到，今晚整理时会补上。");
    assert.equal(weekForModel(mon).result.say, mon.say, "the tool says the home's sentence");
    for (const day of [WED, SUN]) {
      const s = await weekSummary(x.p, day, { now: at(day) });
      assert.deepEqual([s.week, s.state], [W, "not-yet"], day);
      assert.equal(s.say, "上周的小结还没整理出来。", day);
      assert.ok(!s.say!.includes("今晚"), `${day}: no promise`);
      assert.equal(weekForModel(s).result.say, s.say, `${day}: the tool says the home's sentence`);
    }
    // the next Monday is about the NEXT week (no day page there → no-diary), not this one
    const next = await weekSummary(x.p, NEXT_MON, { now: at(NEXT_MON) });
    assert.notEqual(next.week, W);
  } finally { await fs.rm(x.dir, { recursive: true, force: true }); }
});

test("§6.3 off: which switch — the weekly patterns, or the whole nightly (both off: the nightly)", async () => {
  for (const [config, say] of [
    [{ enabled: true, weeklyPatterns: false }, "每周找规律关着（设置 · 记忆）。"],
    [{ enabled: false }, "每晚整理关着，所以也没有每周小结。"],
    [{ enabled: false, weeklyPatterns: false }, "每晚整理关着，所以也没有每周小结。"],
  ] as const) {
    const x = await world({ config });
    try {
      const s = await weekSummary(x.p, MON, { now: at(MON) });
      assert.deepEqual([s.state, s.say], ["off", say], JSON.stringify(config));
      assert.equal(weekForModel(s).result.say, say);
    } finally { await fs.rm(x.dir, { recursive: true, force: true }); }
  }
});

test("§6.4 failed after two tries: says it will not try again; §6.8 hidden: no reason given", async () => {
  const x = await world({ week: { status: "failed", attempts: MAX_WEEKLY_ATTEMPTS } });
  try {
    const s = await weekSummary(x.p, MON, { now: at(MON) });
    assert.deepEqual([s.state, s.say], ["failed", "上周的整理试了两次都没成功，不会再自动试。"]);
    await writeJsonAtomic(weekFile(x.p, W), { week: W, status: "undone", attempts: 1, runId: "wk_x_abc", model: "m", created_at: "", patterns: [] });
    const h = await weekSummary(x.p, MON, { now: at(MON) });
    assert.deepEqual([h.state, h.say], ["hidden", "上周整理出的规律现在都不再显示。"]);
    assert.ok(!/[（(]/.test(h.say!), "no reason in brackets");
    assert.equal(weekForModel(h).result.say, h.say);
  } finally { await fs.rm(x.dir, { recursive: true, force: true }); }
});

test("§6.6 the earlier week's card: its sentence says 那一周 (weeklyView carries it as say)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink7-b3-"));
  try {
    const p = new NightlyPaths(dir);
    // the week before 2026-W50 (2026-W49) failed twice; viewed on Monday 12-14 it is the card's week
    await writeJsonAtomic(weekFile(p, "2026-W49"), { week: "2026-W49", status: "failed", attempts: MAX_WEEKLY_ATTEMPTS, runId: "wk_x_abc", model: "m", created_at: "", patterns: [] });
    const v = await weeklyView(p, MON, { now: at(MON) });
    const earlier = v.weeks[1]!;
    assert.deepEqual([earlier.week, earlier.state, earlier.say], ["2026-W49", "failed", "那一周的整理试了两次都没成功，不会再自动试。"]);
    assert.equal(weekStateLine("unreadable", { which: "那一周" }), "授权或整理记录读不了，那一周的小结先不显示。");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("§6.7 the page hand-copies no state sentence; its one fallback equals weekStateLine(unreadable); §6.4 no link in the state line", async () => {
  const js = await fs.readFile(path.join(import.meta.dirname, "..", "src", "web", "wiki.js"), "utf8");
  const fallback = /const WEEK_UNREACHABLE = "([^"]+)";/.exec(js);
  assert.ok(fallback, "the one fallback is there");
  assert.equal(fallback![1], weekStateLine("unreadable"));
  const states = ["not-yet", "no-diary", "running", "retry", "failed", "empty", "hidden", "off"] as const;
  const lines = [...states.map((st) => weekStateLine(st)), weekStateLine("not-yet", { mondayAfter: true }), weekStateLine("off", { off: "nightly" })];
  for (const l of lines) assert.ok(!js.includes(l.replace(/。$/, "")), `wiki.js hand-copies 「${l}」`);
  const block = js.slice(js.indexOf("function weekHtml("), js.indexOf("function renderSide("));
  assert.ok(block.length > 100, "found weekHtml");
  assert.ok(!/详情 →|到设置里看看|connections#memory/.test(block), "no link in the 「上周」 state line");
  assert.ok(block.includes("week.say"), "the line is the server's say");
});

test("§6.1 / §6.10 SYSTEM's week examples say 上周, never 这周; the tool says 上周 and to call again", () => {
  const rule = SYSTEM.split("\n").filter((l) => l.startsWith("- Their week"));
  assert.equal(rule.length, 2);
  const examples = rule.join("\n").match(/e\.g\. [^)—;]+/g) ?? [];
  assert.ok(examples.length >= 2, String(examples));
  for (const e of examples) assert.ok(!e.includes("这周"), `an example with 这周: ${e}`);
  assert.ok(rule[0]!.includes("你上周两次在面试后都觉得很累"), "the 1a example, in 上周");
  assert.ok(/first say that it is last week and which days/.test(rule[0]!), "say it is last week, and its dates, first");
  const tool = TOOLS.find((t) => t.name === WEEK_TOOL)!;
  assert.ok(tool.description!.includes("call it 上周") && tool.description!.includes("never 这周"));
  assert.ok(/Call it again every time .* never retell an earlier result from memory/.test(tool.description!));
});
