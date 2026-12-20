import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechBudget, speechAccuracy, speechStats } from "../src/core/wp1cSpeech";
test("speech budget retains unmetered allocations, bounds each kind and refuses invalid settlement", () => {
  const b = new SpeechBudget();
  for (let i = 0; i < 10; i++) b.reserve("tts");
  assert.throws(() => b.reserve("tts"), /cap/);
  assert.ok(b.heldUsd > .99);
  const r = b.reserve("stt"); r.settle(.002);
  assert.equal(b.knownUsd, .002);
  assert.throws(() => r.settle(.002));
  assert.equal(b.halted, true);
});
test("speech accuracy keeps negation failures visible and normalizes harmless punctuation/weekdays", () => {
  assert.equal(speechAccuracy("周四下午三点开会。", "星期四下午3点开会").exact, true);
  const wrong = speechAccuracy("先不要发送这封邮件。", "先发送这封邮件。");
  assert.equal(wrong.negationPreserved, false); assert.ok(wrong.cer > 0);
  assert.deepEqual(speechStats([]), { n: 0, median: null, p90: null, max: null });
});
