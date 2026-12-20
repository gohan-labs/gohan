import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicCreate } from "../src/core/assistant";
import { PROMPTS, fakeReply, fakeStreamingFetch, runFirstSentenceBench } from "../src/core/wp1cFirstSentence";

// WP1c offline speed baseline (docs/gohan/28, 29 §B), zero cost. The production streaming client (anthropicCreate) talks to
// a fake SSE Messages API; the real Assistant.turn and the production tool list run in process.
// PROVES: the benchmark's plumbing — every no-tool turn gets the production first-sentence time, measured while the reply
// is still streaming (not at its end); a turn that asks for a tool is stopped before the tool runs and counted apart.
// DOES NOT PROVE: any model latency, speech, TTS, page or real-use number. The fake's times are made up.

const run = () => runFirstSentenceBench({ create: anthropicCreate("fake-key", fakeStreamingFetch(fakeReply, { chunkMs: 8, firstMs: 10 }), 60_000), model: "claude-opus-5-5" });

test("first-sentence benchmark: 30 counted turns, every no-tool turn has a first-sentence time, written mid-stream for long replies, tool turns stopped unrun", async () => {
  const { rows, summary } = await run();
  assert.equal(rows.length, PROMPTS.length);
  assert.equal(rows.length, 32);
  assert.equal(summary.samples, 30);
  assert.equal(summary.toolTurns, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.ok, 28);
  // the production timing table found a first sentence for every no-tool turn
  assert.equal(summary.firstSentence.n, 28, "firstSentence recorded for every no-tool turn");
  assert.equal(summary.longReplies, 10);
  // long replies: the first sentence is timed while the rest is still streaming, well before the turn ends
  for (const r of rows.filter((x) => x.kind === "long")) {
    const route = r.usage!.timing!.routeMs;
    assert.ok(r.firstSentenceMs != null && r.firstSentenceMs < route - 150, `${r.id}: first sentence ${r.firstSentenceMs} ms should come well before the end ${route} ms`);
  }
  // tool turns: stopped at the first call, nothing ran, nothing proposed
  const tools = rows.filter((r) => r.outcome === "tool");
  assert.deepEqual(tools.map((r) => [r.id, r.toolNames]), [["explain-3", ["search_wiki"]], ["chat-4", ["about_remember"]]]);
  for (const r of tools) {
    assert.equal(r.stopReasons.length, 1, `${r.id}: one model call only`);
    assert.deepEqual(r.usage!.timing!.tools, [], `${r.id}: no tool ran`);
    assert.equal(r.firstSentenceMs, null);
  }
  assert.equal(tools.find((r) => r.id === "explain-3")!.preToolSentences, 2);
});
