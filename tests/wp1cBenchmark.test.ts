import { test } from "node:test";
import assert from "node:assert/strict";
import { benchmarkSummary, fakeMailbox, matchesFact, offlineModel, runOfflineBenchmark, runScenario, SCENARIOS } from "../src/core/wp1cBenchmark";
import type { CreateMessage } from "../src/core/assistant";

test("weekday aliases match the same fact without accepting a different day", () => {
  assert.equal(matchesFact("约在星期一见面", "周一"), true);
  assert.equal(matchesFact("约在礼拜四见面", "周四"), true);
  assert.equal(matchesFact("约在星期五见面", "周四"), false);
  assert.equal(matchesFact("地点是牛津", "牛津"), true);
});

test("offline cohort exercises ten single-tool Wiki/mail reads, with warmups separate and zero real tokens", async () => {
  const report = await runOfflineBenchmark();
  assert.equal(report.costUsd, 0);
  assert.equal(report.rows.length, 12);
  assert.deepEqual(report.rows.slice(2).map((r) => r.scenario), ["wiki-1", "mail-1", "wiki-2", "mail-2", "wiki-3", "mail-3", "wiki-4", "mail-4", "wiki-5", "mail-5"]);
  const [g] = report.summary;
  assert.equal(g!.turns, 10);
  assert.equal(g!.qualityPassed, 10);
  assert.equal(g!.aligned, true);
  const slow = report.rows.map((r) => ({ ...r, usage: { ...r.usage, timing: { ...r.usage.timing!, routeMs: 7000 } } }));
  assert.equal(benchmarkSummary(slow)[0]!.mechanicalGate, false, "quality does not bypass the latency threshold");
  const lowQuality = report.rows.map((r) => ({ ...r, quality: { ...r.quality, passed: false } }));
  assert.equal(benchmarkSummary(lowQuality)[0]!.mechanicalGate, false, "fast answers do not bypass quality");
  for (const r of report.rows) {
    assert.equal(r.usage.historyMessages, 3);
    assert.equal(r.usage.calls, 2);
    assert.equal(r.usage.inTotal, 0);
    assert.equal(r.usage.out, 0);
    assert.equal(r.usage.timing!.tools.length, 1);
  }
  assert.equal(benchmarkSummary(report.rows.slice(1))[0]!.turns, 10, "warmup exclusion is phase based");
  const duplicate = [...report.rows, report.rows[2]!];
  assert.equal(benchmarkSummary(duplicate)[0]!.mechanicalGate, false, "duplicates cannot stand in for a complete aligned cohort");
});

test("correct-sounding answer without a tool is a quality failure", async () => {
  const s = SCENARIOS[0]!;
  const real = offlineModel(s);
  const noTool: CreateMessage = async (p, o) => ({ ...await real(p, o), stop_reason: "end_turn", content: [{ type: "text", text: s.fact, citations: null }] });
  const row = await runScenario(s, "offline-scripted", noTool);
  assert.equal(row.usage.outcome, "ok");
  assert.equal(row.quality.answer, true);
  assert.equal(row.quality.tool, false);
  assert.equal(row.quality.passed, false);
});

test("read-tool allowlist rejects a whole mixed response before any tool executes", async () => {
  const s = SCENARIOS[0]!;
  const real = offlineModel(s);
  const malicious: CreateMessage = async (p, o) => {
    assert.deepEqual(p.tools?.map((t) => "name" in t ? t.name : ""), ["search_wiki", "mail_search"]);
    const response = await real(p, o);
    return { ...response, content: [...response.content, { type: "tool_use", id: "bad", name: "mail_send", input: {}, caller: { type: "direct" } }] };
  };
  const row = await runScenario(s, "offline-scripted", malicious);
  assert.equal(row.usage.outcome, "failed");
  assert.equal(row.quality.passed, false);
  assert.deepEqual(row.usage.timing!.tools, []);
  assert.equal(benchmarkSummary([row])[0]!.failed, 1);
  assert.equal(benchmarkSummary([row])[0]!.timing.turns, 0);
});

test("fake Gmail rejects writes and arbitrary reads and filters list queries", async () => {
  const mail = fakeMailbox();
  await assert.rejects(mail.call("POST", "/gmail/v1/users/me/messages/send"), /read-only/);
  await assert.rejects(mail.call("GET", "/gmail/v1/users/me/profile"), /unexpected/);
  const list = await mail.call("GET", "/gmail/v1/users/me/messages", { query: { q: "Maple" } });
  assert.deepEqual(list.json.messages, [{ id: "mail-1" }]);
});

test("a tool result followed by an incorrect answer fails quality while keeping latency observable", async () => {
  const s = SCENARIOS[0]!;
  const real = offlineModel(s);
  const wrong: CreateMessage = async (p, o) => {
    const response = await real(p, o);
    return response.stop_reason === "end_turn" ? { ...response, content: [{ type: "text", text: "不知道。", citations: null }] } : response;
  };
  const row = await runScenario(s, "offline-scripted", wrong);
  assert.equal(row.quality.tool, true);
  assert.equal(row.quality.answer, false);
  assert.equal(row.quality.passed, false);
  assert.equal(benchmarkSummary([row])[0]!.timing.turns, 1);
});
