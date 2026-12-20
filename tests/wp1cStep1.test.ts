import { test } from "node:test";
import assert from "node:assert/strict";
import { replayFirstCall, replayInputs, splitRequest } from "../src/core/wp1cStep1";

// WP1c step 1 (docs/gohan/63-wp1c-step1-brief.md): the request split reads the cache marks from the body; the replay uses the real early reader.
// Proves: the plumbing works and the numbers are not empty. Does NOT prove any real speed or real token count.


test("splitRequest: a part is cached only up to the LAST cache mark in tools → system → messages order", () => {
  const body = (marks: { sys0?: boolean; ctx?: boolean; msg?: boolean }) => ({
    model: "m", max_tokens: 1, tools: [{ name: "t", description: "d", input_schema: { type: "object" as const } }],
    system: [{ type: "text" as const, text: "S", ...(marks.sys0 ? { cache_control: { type: "ephemeral" as const } } : {}) }, { type: "text" as const, text: "ctx", ...(marks.ctx ? { cache_control: { type: "ephemeral" as const } } : {}) }],
    messages: [{ role: "user" as const, content: "a" }, { role: "assistant" as const, content: [{ type: "text" as const, text: "b", ...(marks.msg ? { cache_control: { type: "ephemeral" as const } } : {}) }] }, { role: "user" as const, content: "c" }],
  });
  const none = splitRequest(1, body({}) as any);
  assert.ok(!none.parts.tools.cached && !none.parts.context.cached && none.cachedEstTokens === 0);
  const sys = splitRequest(1, body({ sys0: true }) as any);
  assert.ok(sys.parts.tools.cached && !sys.parts.context.cached && !sys.parts.history.cached);
  const hist = splitRequest(1, body({ sys0: true, msg: true }) as any); // a mark on the last history message (approach B) caches the history and the context before it
  assert.ok(hist.parts.context.cached && hist.parts.history.cached && !hist.parts.current.cached);
});

test("replay: two sentences before a tool → the first is released; one sentence → nothing; end_turn → all", () => {
  const two = replayFirstCall({ source: "x", id: "a", firstText: "Let me check the wiki. Then answer.", firstStop: "tool_use" });
  assert.equal(two.released, "Let me check the wiki.");
  assert.ok(two.english && two.sentencesBeforeTool === 2);
  const one = replayFirstCall({ source: "x", id: "b", firstText: "Today is 2026-12-10.", firstStop: "tool_use" });
  assert.equal(one.released, "");
  assert.ok(!one.english);
  const zh = replayFirstCall({ source: "x", id: "c", firstText: "我查一下。马上就好。", firstStop: "tool_use" });
  assert.ok(zh.released === "我查一下。" && !zh.english);
  assert.equal(replayFirstCall({ source: "x", id: "d", firstText: "好的。没问题。", firstStop: "end_turn" }).released, "好的。没问题。");
});

test("replayInputs: only real-model runs; per-call text from rawTexts, preSearch or a one-call row; a reply-only run is named as skipped", () => {
  const files = [
    { name: "dry", json: { mode: "dry-fake-model", rows: [{ rawTexts: ["A. B."], stopReasons: ["tool_use"] }] } },
    { name: "raw", json: { mode: "paid", rows: [{ kind: "k", rawTexts: ["A. B.", "C"], stopReasons: ["tool_use", "end_turn"] }] } },
    { name: "pre", json: { mode: "paid", rows: [{ case: "c", preSearch: [{ call: 2, text: "late" }], stopReasons: ["tool_use", "tool_use"], reply: "r" }] } },
    { name: "one", json: { mode: "paid-synthetic-in-process", rows: [{ id: "i", text: "T. U.", stopReasons: ["tool_use"] }, { id: "j", text: "x", stopReasons: ["tool_use", "end_turn"] }] } },
    { name: "reply-only", json: { mode: "paid", rows: [{ case: "c", reply: "r", stopReasons: ["tool_use", "end_turn"] }] } },
  ];
  const { inputs, skipped } = replayInputs(files);
  assert.deepEqual(inputs.map((i) => [i.source, i.firstText, i.firstStop]), [["raw", "A. B.", "tool_use"], ["pre", "", "tool_use"], ["one", "T. U.", "tool_use"]]);
  assert.deepEqual(skipped.map((s) => s.source), ["dry", "reply-only"]);
});
