import { test } from "node:test";
import { speedSummary } from "../src/core/wp1cVoiceChain";
import { SCENARIOS, SPEED_SCENARIOS, fakeMailbox } from "../src/core/wp1cBenchmark";
import assert from "node:assert/strict";
import { VoiceChainBudget, VoiceChainSequence } from "../src/core/wp1cVoiceChain";

test("voice chain shares unmetered speech holds and full model output reservation under one cap", () => {
  const b = new VoiceChainBudget(2);
  for (let i = 0; i < 10; i++) b.reserveSpeech("tts");
  const stt = b.reserveSpeech("stt"); stt.settle(.002);
  const model = b.reserve("claude-opus-5-5", 1000, 16000);
  model.settle({ input_tokens: 1000, output_tokens: 100 });
  assert.ok(Math.abs(b.committedUsd - .008) < 1e-9);
  assert.ok(Math.abs(b.uncertainUsd - 1) < 1e-9);
  assert.throws(() => b.reserve("claude-opus-5-5", 100000, 16000), /cap/);
  assert.throws(() => b.reserveSpeech("stt"), /exhausted/);
});
test("voice chain rejects request replay, stage skipping, concurrency and excess samples", () => {
  const sequence = new VoiceChainSequence();
  assert.throws(() => sequence.claim(0, "tts"));
  for (let i = 0; i < 10; i++) for (const stage of ["stt", "turn", "tts", "result"] as const) {
    sequence.claim(i, stage);
    assert.throws(() => sequence.claim(i, stage));
    sequence.complete(stage);
  }
  assert.equal(sequence.stage, "done");
  assert.throws(() => sequence.claim(10, "stt"));
});

const speedRow = (routeMs: number, first: number, passed = true, overheadMs = 100) => ({
  client: { timing: { outcome: "ok", replyToFirstSoundMs: first } }, overheadMs, accuracy: { cer: 0 },
  assistant: { quality: { passed }, usage: { timing: { routeMs } } } });

test("speed summary: wrong answers stay visible but out of latency, and experiment overhead is removed", () => {
  const rows = [...Array.from({ length: 10 }, (_, i) => speedRow(3000 + i, 1000)), speedRow(90000, 1000, false)];
  const s = speedSummary(rows);
  assert.equal(s.finished, 11); assert.equal(s.correct, 10);
  assert.equal(s.routeNet.max, 2909, "net of overhead, and without the wrong sample");
  assert.equal(s.routeRaw.max, 3009);
  assert.deepEqual(s.targets, { routeMedianUnder4s: true, routeP90Under6s: true, firstSoundUnder1500ms: true });
});

test("speed summary: fewer than ten correct samples never claim a target, slow ones fail it", () => {
  assert.deepEqual(speedSummary([speedRow(100, 100)]).targets, { routeMedianUnder4s: null, routeP90Under6s: null, firstSoundUnder1500ms: null });
  const slow = speedSummary(Array.from({ length: 10 }, () => speedRow(7000, 2000)));
  assert.deepEqual(slow.targets, { routeMedianUnder4s: false, routeP90Under6s: false, firstSoundUnder1500ms: false });
  assert.equal(speedSummary([{ client: null }]).finished, 0, "an unfinished sample is no success");
});

test("speed fixtures keep the task shapes and ids, without the proper names that stopped earlier runs", async () => {
  assert.deepEqual(SPEED_SCENARIOS.map((s) => [s.id, s.kind, s.tool, s.fact]), SCENARIOS.map((s) => [s.id, s.kind, s.tool, s.fact]));
  assert.equal(SPEED_SCENARIOS.some((s) => /青松|白鹭|银杏|海风|晨星/.test(s.prompt)), false);
  const listed = await fakeMailbox(SPEED_SCENARIOS).call("GET", "/gmail/v1/users/me/messages", { query: { q: "Microsoft" } } as any);
  assert.equal((listed.json as any).messages.length, 1);
});

