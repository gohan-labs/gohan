// Conversation-mode turn-taking (M3.2b). Pure: no DOM, no audio — fed one mic level
// (0..1, the MicMeter's smoothed energy) per animation frame, plus the live draft text.
// The browser cockpit and the unit tests (synthetic energy traces) share this file.
//
// The M1 lesson, kept: a FIXED silence timer cut non-native speakers off mid-thought.
// So end-of-turn is "sustained quiet past an ADAPTIVE window", and every adjustment
// errs toward waiting:
//   - the threshold tracks the room's noise floor (a fan/AC never counts as speech);
//   - a short answer so far gets a longer window (you're probably still warming up);
//   - a draft that ends mid-clause ("…because the", "…and um") gets a longer window;
//   - it LEARNS your pause habit: a mid-answer pause you resumed from stretches the window
//     (1.5× your longest recent pause), so a slow thinker isn't cut off twice;
//   - nothing ends before real speech has been heard (thinking-silence is never a turn).
// The manual "I'm done" button stays as the fallback.

export const TURN_DEFAULTS = {
  minLevel: 0.06, // absolute floor for "speech" (same as the cockpit's VAD_MIN)
  margin: 0.12, // speech must clear the noise floor by this much (levels are dB-like → additive)
  holdRatio: 0.45, // HYSTERESIS: once talking, staying above floor + margin×holdRatio still counts as talking
  initialFloor: null, // carry the room's floor over from the previous turn
  minSpeechMs: 500, // voiced time before a turn can end at all (a cough is not an answer)
  baseSilenceMs: 2500, // quiet needed to end a normal, finished-sounding turn
  learnedPauseMs: 0, // the user's longest recent mid-answer pause (carried across turns)
  patience: 1.5, // window ≥ learnedPauseMs × patience
  shortAnswerMs: 3000, // below this much voiced time the window is stretched…
  shortExtraMs: 900, // …by this much
  midClauseExtraMs: 1500, // draft ends on a connective/filler → wait longer
  maxSilenceMs: 4500, // cap, so a finished turn never hangs
};

// The practice page with 实时字幕 off: there is no draft, so midClauseExtraMs never applies; a longer base makes up for part
// of it (67, author 12-17 2a: +1 s a turn, same cap).
export const NO_DRAFT_BASE_SILENCE_MS = TURN_DEFAULTS.baseSilenceMs + 1000;

// Words that, as the LAST word heard, mean "I haven't finished this thought".
const CONTINUATION = new Set([
  "and", "but", "or", "so", "because", "cause", "then", "which", "that", "who", "where",
  "when", "if", "to", "of", "for", "with", "in", "on", "at", "by", "from", "the", "a", "an",
  "is", "are", "was", "it's", "its", "um", "uh", "erm", "er", "like", "mean", "basically",
  "also", "into", "than", "as", "about", "my", "our", "their", "this", "these",
]);

export function endsMidClause(draft) {
  const t = String(draft || "").trim().toLowerCase();
  if (!t) return false;
  if (/[,;:\-–—]$/.test(t)) return true; // trailing comma/dash = more coming
  if (/[.!?]$/.test(t)) return false;
  const last = t.split(/\s+/).pop().replace(/[^a-z']/g, "");
  return CONTINUATION.has(last);
}

// The adaptive quiet window for the turn so far.
export function silenceWindowMs(voicedMs, draft, o = TURN_DEFAULTS) {
  let w = Math.max(o.baseSilenceMs, (o.learnedPauseMs || 0) * o.patience);
  if (voicedMs < o.shortAnswerMs) w += o.shortExtraMs;
  if (endsMidClause(draft)) w += o.midClauseExtraMs;
  return Math.min(w, o.maxSilenceMs);
}

// Running noise floor: drops fast to quiet (every frame — so a floor seeded too high always
// recovers), but only creeps UP on non-speech frames. (Found on the author's real mic: letting
// it creep during speech dragged the floor toward the voice over a long answer, until soft
// syllables read as "quiet" and the turn was cut mid-sentence.)
function trackFloor(floor, level, isSpeech) {
  if (floor == null) return level;
  if (level < floor) return floor + (level - floor) * 0.2;
  return isSpeech ? floor : floor + (level - floor) * 0.002;
}

// End-of-turn detector for ONE listening turn. push() returns "end" exactly once.
export function createTurnDetector(opts = {}) {
  const o = { ...TURN_DEFAULTS, ...opts };
  let floor = o.initialFloor; // running noise-floor estimate
  let lastT = null;
  let voicedMs = 0;
  let quietMs = 0;
  let longestPauseMs = 0; // longest pause this turn that the user RESUMED from
  let lastVoicedT = null; // tMs of the last frame counted as speech: where the author stopped talking (docs/gohan/15 §9)
  let spoke = false;
  let ended = false;
  // Until speech is confirmed, keep the turn's levels: if the floor was seeded high (you
  // started talking on the very first frame), re-score them once the real floor is known.
  let history = [];
  let talking = false; // hysteresis state: inside a stretch of speech
  const threshold = () => Math.max(o.minLevel, (floor ?? 0) + o.margin);
  const holdThreshold = () => Math.max(o.minLevel * 0.6, (floor ?? 0) + o.margin * o.holdRatio);
  return {
    push(level, tMs, draft = "") {
      if (ended) return null;
      const dt = lastT == null ? 0 : Math.max(0, Math.min(tMs - lastT, 250)); // clamp tab-sleep gaps
      lastT = tMs;
      // Soft syllables / trailing consonants dip below the onset bar; while already talking
      // they still count as speech (classic VAD hysteresis), so they never accumulate "quiet".
      const voiced = level >= (talking ? holdThreshold() : threshold());
      talking = voiced;
      floor = trackFloor(floor, level, voiced);
      if (!spoke) {
        history.push(level, dt);
        let v = 0;
        const thr = threshold();
        let q = 0; // trailing below-threshold run, re-scored too
        for (let i = 0; i < history.length; i += 2) {
          if (history[i] >= thr) { v += history[i + 1]; q = 0; } else q += history[i + 1];
        }
        voicedMs = v;
        if (voicedMs >= o.minSpeechMs) { spoke = true; quietMs = q - (voiced ? 0 : dt); history = []; }
      }
      if (voiced) {
        lastVoicedT = tMs;
        if (spoke) voicedMs += dt;
        if (spoke && quietMs > 300) longestPauseMs = Math.max(longestPauseMs, quietMs);
        quietMs = 0;
      } else {
        quietMs += dt;
        if (spoke && quietMs >= silenceWindowMs(voicedMs, draft, o)) {
          ended = true;
          return "end";
        }
      }
      return null;
    },
    get state() {
      return { spoke, voicedMs, quietMs, longestPauseMs, floor, threshold: threshold(), talking, ended, lastVoicedT };
    },
  };
}

// Barge-in detector while the COACH is speaking: the user must sustain clearly-above-floor
// energy (higher bar than end-of-turn, so speaker bleed / a cough doesn't cut the coach).
export const BARGE_DEFAULTS = { minLevel: 0.12, margin: 0.2, sustainMs: 350, initialFloor: null };

export function createBargeInDetector(opts = {}) {
  const o = { ...BARGE_DEFAULTS, ...opts };
  let floor = o.initialFloor;
  let lastT = null;
  let loudMs = 0;
  let fired = false;
  return {
    push(level, tMs) {
      if (fired) return null;
      const dt = lastT == null ? 0 : Math.max(0, Math.min(tMs - lastT, 250));
      lastT = tMs;
      const bar = Math.max(o.minLevel, (floor ?? 0) + o.margin);
      floor = trackFloor(floor, level);
      if (level >= bar) {
        loudMs += dt;
        if (loudMs >= o.sustainMs) { fired = true; return "barge"; }
      } else {
        loudMs = Math.max(0, loudMs - dt * 2); // brief blips decay quickly
      }
      return null;
    },
    get floor() {
      return floor;
    },
  };
}

// After an interruption: how long a quiet ends the turn, and which words mean nothing more than "stop". The voice has
// already stopped by then, so these need no model call. Anything else ("等一下，听一下继续") still goes to the model.
export const BARGE_END_QUIET_MS = 1200;
const STOP_ONLY = /^(?:嗯|啊|哎|诶|喂|先|你)*(?:(?:等一下|等一等|等等|停一下|停一停|停下来|停下|停止|暂停|停|别说了|不要说了|不用说了|别讲了|不要讲了|不用讲了|够了|好了|可以了)(?:吧|啊|呀|哦)?(?:嗯|啊|哎|诶|喂|先|你)*)+$/;
export function isStopOnly(text) {
  return STOP_ONLY.test(String(text ?? "").replace(/[\s，。,.!！?？、…~～]/g, ""));
}
