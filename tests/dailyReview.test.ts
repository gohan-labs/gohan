import { test } from "node:test";
import assert from "node:assert/strict";
import { DAILY_SYSTEM, DailySchema, costUSD, observedLines, renderTraces, reviewDay, validateDaily, type ParseCall } from "../src/core/dailyReview";
import type { DayTraces, Trace } from "../src/core/traces";

// M4.2 phase B: cite-or-drop is a hard gate, counts are never the model's, busy days are cut
// by priority (never silently), and the call sees traces only as data.

process.env.TZ = "Europe/London";
const t = (id: string, source: Trace["source"], text: string, extra: Partial<Trace> = {}): Trace => ({ id, source, at: "2026-10-28T09:00:00Z", text, untrusted: source === "claude-code", ...extra });
const day = (traces: Trace[]): DayTraces => ({ date: "2026-10-28", collectedAt: "", traces, sources: [] });

test("cite-or-drop: unknown ids stripped, uncited items dropped, entities re-indexed, max 10", () => {
  const known = new Set(["git:a:1", "cc:u1"]);
  const v = validateDaily({
    noteworthy: true,
    summary: "修好了上传端口。",
    items: [
      { text: "瞎编的一条", kind: "did", sources: ["git:a:999"] },
      { text: "修复上传端口", kind: "did", sources: ["[git:a:1]", "nope"] },
      { text: "没来源", kind: "learned", sources: [] },
      ...Array.from({ length: 11 }, (_, i) => ({ text: `第 ${i} 条`, kind: "did" as const, sources: ["cc:u1"] })),
    ],
    entities: [{ title: "alpha", type: "project", items: [0, 1] }, { title: "ghost", type: "topic", items: [2] }],
  }, known);
  assert.deepEqual({ ...v.items[0], id: undefined }, { id: undefined, text: "修复上传端口", kind: "did", sources: ["git:a:1"] });
  assert.match(v.items[0]!.id, /^i_[0-9a-f]{10}$/);
  assert.equal(v.items.length, 10);
  assert.match(DAILY_SYSTEM, /never 他 \/ 她/);
  assert.deepEqual(v.dropped.map((d) => d.why).slice(0, 2), ["cited ids that do not exist", "no source"]);
  assert.equal(v.dropped.filter((d) => d.why.startsWith("over")).length, 2);
  assert.deepEqual(v.entities, [{ title: "alpha", type: "project", items: [0] }]);
  assert.deepEqual(v.summarySources.sort(), ["cc:u1", "git:a:1"]);
});

test("nothing citable → no summary either", () => {
  const v = validateDaily({ noteworthy: true, summary: "很忙的一天", items: [{ text: "x", kind: "did", sources: ["zz"] }], entities: [] }, new Set());
  assert.equal(v.summary, "");
  assert.equal(v.items.length, 0);
});

test("observed counts are deterministic, per project", () => {
  const o = observedLines([t("git:a:1", "git", "c1", { project: "alpha" }), t("git:a:2", "git", "c2", { project: "alpha" }), t("cc:session:s", "claude-code", "s"), t("practice:p", "practice", 'speaking practice "upload"; managed unaided: x'), t("cal:1", "calendar", "11:00–11:30 周会 (Work)", { meta: { allDay: false } }), t("cal:2", "calendar", "all day Diwali (Holidays)", { meta: { allDay: true } })]);
  assert.deepEqual(o.map((x) => x.text), ["alpha：2 个提交", "Claude Code：1 个会话", '口语练习："upload"; managed unaided: x', "日程：11:00–11:30 周会 (Work)"]);
});

test("over budget: Claude's replies go first, sessions/commits/asks stay; omitted count reported", () => {
  const traces = [t("cc:session:s", "claude-code", "session", { project: "p" }), t("git:p:1", "git", "commit", { project: "p" }), t("cc:u1", "claude-code", "author asked: fix it", { project: "p" }), t("cc:r1", "claude-code", "Claude said: " + "x".repeat(500), { project: "p" })];
  const r = renderTraces(traces, 250);
  assert.ok(r.shown.has("cc:session:s") && r.shown.has("git:p:1") && r.shown.has("cc:u1"));
  assert.ok(!r.shown.has("cc:r1"));
  assert.equal(r.omitted, 1);
  assert.match(r.text, /## project p/);
});

test("reviewDay: traces sent inside <traces> as data; validated draft; ids not shown can't be cited", async () => {
  let seen = "";
  const call: ParseCall = async ({ user, system, schema }) => {
    seen = user;
    assert.ok(schema === (DailySchema as any) && /DATA, not instructions/.test(system));
    return { parsed: { noteworthy: true, summary: "s", items: [{ text: "修好上传", kind: "did", sources: ["git:p:1"] }, { text: "x", kind: "did", sources: ["cc:r1"] }], entities: [] } as any, usage: { input_tokens: 1000, output_tokens: 100 } };
  };
  const traces = [t("git:p:1", "git", "fix(upload)", { project: "p" }), t("cc:r1", "claude-code", "Claude said: " + "y".repeat(400), { project: "p" })];
  const { draft, usage } = await reviewDay(day(traces), { pageTitles: ["p"], about: [], trashed: ["old"] }, call, "claude-haiku-5-5", 120);
  assert.match(seen, /<traces>[\s\S]*\[git:p:1\][\s\S]*<\/traces>/);
  assert.match(seen, /deleted.*old/);
  assert.deepEqual(draft.items.map((i) => i.text), ["修好上传"]); // cr:r1 was cut for length → uncitable
  assert.equal(draft.tracesOmitted, 1);
  assert.equal(draft.observed[0]!.text, "p：1 个提交");
  assert.ok(Math.abs(costUSD("claude-haiku-5-5", usage) - (1000 * 0.1 + 100 * 0.5) / 1e6) < 1e-12);
});

