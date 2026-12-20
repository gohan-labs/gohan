import { test } from "node:test";
import assert from "node:assert/strict";
import { SttPromptBudget, sttPromptScore, STT_ARMS, validateSttForm } from "../src/core/wp1cSttPrompts";

test("STT comparison inherits spend and bounds twelve uncertain requests", () => {
  const prior = .035017; // the predecessor run's recorded spend
  const b = new SttPromptBudget(2, prior);
  for (let i = 0; i < 12; i++) b.reserveStt();
  assert.ok(Math.abs(b.committedUsd + b.uncertainUsd - 1.235017) < 1e-9);
  assert.throws(() => b.reserveStt());
  const c = new SttPromptBudget(2, prior), r = c.reserveStt();
  assert.throws(() => r.settle(NaN)); assert.equal(c.halted, true); assert.equal(c.uncertainUsd, .1);
});
test("STT proper-name and silence scores retain homophone errors and prompt-induced words", () => {
  assert.equal(sttPromptScore("搜索青松", "搜索轻松", "青松").properNamePresent, false);
  assert.equal(sttPromptScore("", "青松", null).silenceEmpty, false);
  assert.equal(sttPromptScore("", "", null).silenceEmpty, true);
  assert.equal(STT_ARMS.glossary, "Spelling reference for technical terms: 青松, 白鹭, 银杏, 海风, 晨星.");
});

test("actual production STT multipart is checked for prompt/model/audio before forwarding", async () => {
  const { OpenAiSttProvider } = await import("../src/core/sttProvider");
  const { createHash } = await import("node:crypto");
  const audio = Buffer.from("synthetic-audio-bytes");
  const hash = createHash("sha256").update(audio).digest("hex");
  let requests = 0;
  const provider = new OpenAiSttProvider({ apiKey: "disabled-for-test", model: "gpt-4o-transcribe", fetchImpl: async (url, opts) => {
    assert.equal(url, "https://api.openai.com/v1/audio/transcriptions");
    await validateSttForm(opts.body, hash, STT_ARMS.glossary); requests++;
    await assert.rejects(validateSttForm(opts.body, hash, STT_ARMS.baseline));
    await assert.rejects(validateSttForm(opts.body, "wrong-hash", STT_ARMS.glossary));
    opts.body.set("model", "unexpected-model");
    await assert.rejects(validateSttForm(opts.body, hash, STT_ARMS.glossary));
    return { ok: true, status: 200, text: async () => "", json: async () => ({ text: "青松" }) };
  } });
  assert.equal((await provider.transcribe(audio, { mimeType: "audio/webm", language: "zh", prompt: STT_ARMS.glossary })).text, "青松");
  assert.equal(requests, 1);
});
