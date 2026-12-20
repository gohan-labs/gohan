import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnDetector, createBargeInDetector, endsMidClause, silenceWindowMs, isStopOnly, TURN_DEFAULTS, NO_DRAFT_BASE_SILENCE_MS } from "../src/web/turnDetector.js";

// Synthetic energy traces at ~60fps. A segment is [ms, level, draftSoFar?].
type Seg = [number, number, string?];
const FRAME = 16;
function run(segs: Seg[], det = createTurnDetector()): number | null {
  let t = 0;
  let draft = "";
  for (const [ms, level, d] of segs) {
    if (d !== undefined) draft = d;
    for (let e = 0; e < ms; e += FRAME) {
      t += FRAME;
      // a little jitter so it isn't a constant tone
      const jitter = level > 0.05 ? Math.sin(t / 37) * 0.03 : Math.abs(Math.sin(t / 53)) * 0.008;
      if (det.push(level + jitter, t, draft) === "end") return t;
    }
  }
  return null;
}
const SPEECH = 0.22;
const ROOM = 0.015;

test("a finished answer ends after the quiet window — not before", () => {
  const end = run([
    [400, ROOM],
    [4000, SPEECH, "the gateway keeps one session per user."],
    [5000, ROOM],
  ]);
  assert.ok(end !== null, "turn ends");
  const quiet = end! - 4400;
  assert.ok(quiet >= 2000 && quiet <= 2600, `ended ${quiet}ms into the silence`);
});

test("non-native mid-thought pauses (1.2s, 1.5s) never cut the speaker off", () => {
  const end = run([
    [3500, SPEECH, "so the retry logic is"],
    [1200, ROOM], // thinking…
    [2500, SPEECH, "is basically a queue, and"],
    [1500, ROOM], // searching for the word
    [3000, SPEECH, "and it backs off exponentially."],
    [5000, ROOM],
  ]);
  assert.ok(end !== null);
  assert.ok(end! > 3500 + 1200 + 2500 + 1500 + 3000, "only ends after the LAST phrase");
});

test("a draft ending mid-clause ('…because the') waits noticeably longer", () => {
  const finished = run([[500, ROOM], [4000, SPEECH, "it caches the brief."], [6000, ROOM]])! - 4500;
  const dangling = run([[500, ROOM], [4000, SPEECH, "it caches the brief because the"], [6000, ROOM]])! - 4500;
  assert.ok(dangling - finished >= 1400, `mid-clause waited ${dangling - finished}ms longer`);
  // …and a 2.5s search for the next word after "because the" is still not a turn end.
  const kept = run([[4000, SPEECH, "because the"], [2500, ROOM], [2000, SPEECH, "because the cache is stale."], [5000, ROOM]]);
  assert.ok(kept! > 8500);
});

test("thinking-silence before speaking is never a turn (no speech → no end)", () => {
  assert.equal(run([[15000, ROOM]]), null);
});

test("a cough / click is not an answer", () => {
  assert.equal(run([[1000, ROOM], [200, SPEECH], [6000, ROOM]]), null);
});

test("a noisy room (fan) raises the floor: the hum alone never ends or starts a turn", () => {
  const det = createTurnDetector();
  assert.equal(run([[8000, 0.05]], det), null);
  assert.ok(det.state.threshold > 0.1, `threshold adapted to ${det.state.threshold.toFixed(3)}`);
  assert.equal(det.state.spoke, false);
});

test("short answers get a longer window than long ones", () => {
  assert.ok(silenceWindowMs(1500, "yes it is.") > silenceWindowMs(6000, "yes it is."));
  assert.ok(silenceWindowMs(1000, "because the") <= 4500, "capped");
});

test("endsMidClause: connectives, fillers and trailing commas", () => {
  for (const s of ["and", "it uses the", "um", "so basically,", "which is —"]) assert.ok(endsMidClause(s), s);
  for (const s of ["", "it uses Postgres.", "that's the whole flow", "done!"]) assert.ok(!endsMidClause(s), s);
});

test("end fires exactly once", () => {
  const det = createTurnDetector();
  run([[3000, SPEECH, "done."], [3000, ROOM]], det);
  assert.equal(det.push(0.01, 1e9, "done."), null);
});

// ---- barge-in ----
function runBarge(segs: Seg[]): number | null {
  const det = createBargeInDetector();
  let t = 0;
  for (const [ms, level] of segs) for (let e = 0; e < ms; e += FRAME) { t += FRAME; if (det.push(level, t) === "barge") return t; }
  return null;
}

test("barge-in: talking over the coach for ~0.35s interrupts it", () => {
  const at = runBarge([[1000, 0.02], [1000, 0.3]]);
  assert.ok(at !== null && at - 1000 <= 450, `barged after ${at! - 1000}ms`);
});

test("barge-in: a cough, a click, or quiet speaker bleed does not", () => {
  assert.equal(runBarge([[1000, 0.02], [150, 0.4], [2000, 0.02], [150, 0.4], [1000, 0.02]]), null);
  assert.equal(runBarge([[5000, 0.08]]), null, "low steady bleed stays under the barge bar");
});

// Found by the E2E conversation simulation: the mic level is
// dB-scaled, so a quiet room reads ~0.25 — far above minLevel. A floor learned only from
// "quiet" frames never learned it, and the turn NEVER ended.
const HISS = 0.25;
const LOUD = 0.65;

test("dB-scaled room hiss (~0.25) is learned as the floor — the turn still ends", () => {
  const end = run([[1000, HISS], [4000, LOUD, "it keeps one session per user."], [6000, HISS]]);
  assert.ok(end !== null, "turn ends over a hissy floor");
  const quiet = end! - 5000;
  assert.ok(quiet >= 2000 && quiet <= 2600, `ended ${quiet}ms into the silence`);
});

test("speaking from the very first frame (no quiet lead-in) still ends after the pause", () => {
  const end = run([[1500, LOUD, "so the"], [1200, HISS], [3000, LOUD, "so the gateway handles it."], [6000, HISS]]);
  assert.ok(end !== null && end > 5700, "ends only after the last phrase");
});

test("the floor carries across turns (initialFloor) — the next turn starts calibrated", () => {
  const det = createTurnDetector({ initialFloor: HISS });
  assert.ok(det.state.threshold > HISS, "threshold sits above the known room floor at once");
});

// Found by the E2E simulation: without a live draft (headless; and Web Speech is often
// silent in real Chrome too), a fixed window cut 1.8s/2.4s thinking pauses.
test("a 2.0s thinking pause survives the base window even with NO draft text", () => {
  const end = run([[3000, LOUD], [2000, HISS], [3000, LOUD], [6000, HISS]]);
  assert.ok(end !== null && end > 8000, "only ends after the second phrase");
});

// 67 (author 12-17, 2a): the practice page with 实时字幕 off has no draft, so it waits 1 s longer on every turn.
test("with no draft the practice page waits 1 s longer: a 3 s pause survives, the cap stays 4.5 s", () => {
  const noDraft = { baseSilenceMs: NO_DRAFT_BASE_SILENCE_MS };
  const quiet = (opts: object) => run([[500, HISS], [6000, LOUD], [8000, HISS]], createTurnDetector(opts))! - 6500;
  assert.ok(Math.abs(quiet(noDraft) - quiet({}) - 1000) <= 2 * FRAME, `${quiet({})} → ${quiet(noDraft)}ms`);
  const pause: Seg[] = [[500, HISS], [6000, LOUD], [3000, HISS], [3000, LOUD], [8000, HISS]];
  assert.ok(run(pause, createTurnDetector(noDraft))! > 12500, "kept whole");
  assert.ok(run(pause)! < 9500, "the usual wait cuts it (so the extra second is what kept it)");
  const o = { ...TURN_DEFAULTS, ...noDraft };
  assert.equal(silenceWindowMs(6000, "", o), 3500);
  assert.equal(silenceWindowMs(1000, "", { ...o, learnedPauseMs: 4000 }), 4500, "same cap");
});

test("it learns the user's pause habit: a slow thinker's longer pause is kept on the next turn", () => {
  const det1 = createTurnDetector();
  run([[4000, LOUD], [2100, HISS], [3000, LOUD], [6000, HISS]], det1);
  const learned = det1.state.longestPauseMs;
  assert.ok(learned >= 2000, `learned a ${learned}ms pause`);
  // next turn (past the short-answer stretch), a 2.6s pause beats the 2.5s base window —
  // but the learned habit (1.5 × ~2.1s) holds it
  const turn2: Seg[] = [[500, HISS], [4000, LOUD], [2600, HISS], [3000, LOUD], [6000, HISS]];
  const end = run(turn2, createTurnDetector({ learnedPauseMs: learned }));
  assert.ok(end !== null && end > 10100, "the 2.6s pause did not end the turn");
  // …and the untrained detector WOULD have cut it (shows the learning is what saved it)
  const naive = run(turn2);
  assert.ok(naive !== null && naive < 7200, "untrained detector ends in the pause");
});

// Found on the author's REAL mic: cut mid-sentence on Repeat/Say-with-help.
// Real speech is not a flat block: soft syllables dip toward the floor between loud ones.
function softSpeech(ms: number, loud: number, soft: number): Seg[] {
  const out: Seg[] = [];
  for (let t = 0; t < ms; t += 400) out.push([250, loud], [150, soft]);
  return out;
}

test("soft syllables (just above the floor) never accumulate 'quiet' once talking", () => {
  // floor ~0.15, onset bar ~0.27; soft dips to 0.22 — below onset, above the hold bar
  const end = run([[500, 0.15], ...softSpeech(12000, 0.4, 0.22), [6000, 0.15]]);
  assert.ok(end !== null && end > 12500, `did not end mid-speech (ended at ${end})`);
});

test("a long continuous answer does not drag the floor up into the voice", () => {
  const det = createTurnDetector();
  run([[500, 0.15], ...softSpeech(20000, 0.45, 0.3)], det);
  assert.ok(det.state.floor! < 0.2, `floor stayed near the room (${det.state.floor!.toFixed(3)})`);
  assert.equal(det.state.ended, false);
});

test("only words that mean nothing more than stop count as a stop", () => {
  for (const t of ["停一下", "停一下。", "等一下等一下", "等一下，停。", "等一下停。", "嗯，停一下吧", "别说了", "好了，够了", "暂停"]) assert.equal(isStopOnly(t), true, t);
  // anything that asks for something goes to the model, including the transcript that once meant the opposite
  for (const t of ["", "。", "嗯", "听一下。继续。", "等一下等一下，我们先不讲这个了", "等一下，帮我查邮件", "停一下音乐", "好了吗", "继续"]) assert.equal(isStopOnly(t), false, t);
});
