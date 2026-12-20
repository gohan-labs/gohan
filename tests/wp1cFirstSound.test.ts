import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnDetector } from "../src/web/turnDetector.js";
import { cleanVoiceRow, firstSoundTable } from "../src/core/voiceDiag";
const { VoiceTiming }: any = await import("../src/web/" + "voiceTiming.js");

// docs/gohan/15 §9: author stopped talking → first sound. PROVES: the detector reports the last voiced frame; a voice row
// turns it into endWaitMs and speechEndToFirstSoundMs on the page's clock; storage keeps exactly these numbers; the
// usage table times only successful voice turns. DOES NOT PROVE the page wiring (tests/e2e/wp1c_first_sound.py) or any
// real microphone, room or speaker delay.

test("turn detector: lastVoicedT is the last frame counted as speech, not the frame that ended the turn", () => {
  const d = createTurnDetector({ initialFloor: 0.01 });
  let t = 0, end: string | null = null;
  for (; t <= 1000; t += 20) d.push(0.6, t); // a second of speech
  const lastVoiced = t - 20;
  for (; !end && t < 10_000; t += 20) end = d.push(0.01, t);
  assert.equal(end, "end");
  assert.equal(d.state.lastVoicedT, lastVoiced);
  assert.ok(t - 20 - lastVoiced >= 2500, "the turn ended a silence window after the last voiced frame");
});

test("voice row: speech end → submission wait and speech end → first sound; manual send counts from the key press", () => {
  let now = 0; const meter = new VoiceTiming({ clock: () => now });
  now = 5000; const t = meter.begin("voice"); t.speechEnd(1600, "auto");
  now = 5020; t.mark("captureReady"); now = 6000; t.mark("replyReady"); t.mark("ttsStart");
  now = 6700; t.onTtsEvent("cloud_start"); now = 7000; t.onTtsEvent("cloud_end"); t.finish();
  const [r] = meter.snapshot();
  assert.equal(r.endBy, "auto"); assert.equal(r.endWaitMs, 3400); assert.equal(r.speechEndToFirstSoundMs, 5100);
  assert.equal(r.sendToFirstSoundMs, 1700);
  assert.equal(meter.summary().speechEndToFirstSound.median, 5100);
  // a later or absurd time, a second call, an unknown way of ending, a text turn: never a number
  now = 8000; const k = meter.begin("voice"); k.speechEnd(9000, "auto"); k.speechEnd(8000, "typed"); k.speechEnd(8000, "key"); k.speechEnd(7000, "auto");
  k.mark("replyReady"); k.mark("ttsStart"); now = 9000; k.onTtsEvent("cloud_start"); k.finish();
  const r2 = meter.snapshot()[1];
  assert.equal(r2.endBy, "key"); assert.equal(r2.endWaitMs, 0); assert.equal(r2.speechEndToFirstSoundMs, 1000);
  const x = meter.begin("text"); x.speechEnd(8000, "key"); x.mark("replyReady"); x.mark("ttsStart"); x.onTtsEvent("cloud_start"); x.finish();
  assert.equal(meter.snapshot()[2].speechEndToFirstSoundMs, null);
  const old = meter.begin("voice"); old.speechEnd(now - 61_000, "auto"); old.finish();
  assert.equal(meter.snapshot()[3].endWaitMs, null, "more than a minute back is not this turn");
});

test("a failed or silent voice turn has no first-sound time; storage keeps the two numbers and the end word only", () => {
  let now = 0; const meter = new VoiceTiming({ clock: () => now });
  now = 3000; const t = meter.begin("voice"); t.speechEnd(500, "auto"); t.mark("replyReady"); t.mark("ttsStart"); t.onTtsEvent("cloud_error"); t.finish();
  const [r] = meter.snapshot();
  assert.equal(r.outcome, "tts_error"); assert.equal(r.speechEndToFirstSoundMs, null); assert.equal(r.endWaitMs, 2500);
  const clean = cleanVoiceRow({ source: "voice", outcome: "ok", endBy: "auto", endWaitMs: 2600, speechEndToFirstSoundMs: 6400, speechEnd: 123.4 });
  assert.deepEqual(clean, { source: "voice", outcome: "ok", endBy: "auto", endWaitMs: 2600, speechEndToFirstSoundMs: 6400 });
  assert.equal(cleanVoiceRow({ source: "voice", endBy: "说完了" })?.endBy, undefined);
});

test("usage table: timed by how the turn ended; failures and old rows are counted, never timed", () => {
  const rows = [
    { source: "voice", outcome: "ok", endBy: "auto", endWaitMs: 2600, speechEndToFirstSoundMs: 6000 },
    { source: "voice", outcome: "ok", endBy: "auto", endWaitMs: 3400, speechEndToFirstSoundMs: 7000 },
    { source: "voice", outcome: "ok", endBy: "key", endWaitMs: 0, speechEndToFirstSoundMs: 4000 },
    { source: "voice", outcome: "ok" }, // before the field existed
    { source: "voice", outcome: "tts_error", endBy: "auto", endWaitMs: 2500, speechEndToFirstSoundMs: 1 },
    { source: "text", outcome: "ok", speechEndToFirstSoundMs: 1 },
  ];
  const v = firstSoundTable(rows);
  assert.equal(v.voiceTurns, 5); assert.equal(v.timed, 3); assert.equal(v.untimedOk, 1); assert.equal(v.notOk, 1);
  assert.deepEqual(v.auto, { n: 2, median: 7000, p90: 7000, max: 7000 });
  assert.equal(v.key.median, 4000); assert.equal(v.all.n, 3); assert.equal(v.endWaitAuto.n, 2);
});
