// Human-like handling of a long silence while the assistant listens (author, 2026-10-30).
// Like a friend sitting with you while you think: say nothing for a while, then a quiet on-screen
// nudge, then one soft spoken check-in (recording paused while it speaks, so its own voice isn't
// recorded), then a short closing line and the mic goes off. Never sends, never discards.
// Pure timing logic here (unit-tested in Node); the page plays the lines and owns the mic.
//
// Research behind the numbers: everyday turn gaps are ~0.2s and ~1s of silence is already noticed
// (Stivers 2009; Jefferson 1989) — but someone thinking aloud needs far more; macOS Dictation stops
// after 30s; Alexa's follow-up window is ~5s. Total ≈ 2 min balances thinking time and an open mic.

export const SILENCE = { remindMs: 30_000, checkinMs: 90_000, closeMs: 120_000 };

/** What to do now, given the quiet time and what was already done this silence.
 * phase: 0 = nothing yet, 1 = reminded on screen, 2 = checked in aloud. Speech resets to 0. */
export function silenceStep(quietMs, phase, t = SILENCE) {
  if (quietMs >= t.closeMs && phase >= 2) return "close";
  if (quietMs >= t.checkinMs && phase < 2) return "checkin";
  if (quietMs >= t.remindMs && phase < 1) return "remind";
  return null;
}

/** The fixed lines (pre-generated clips in /voice-lines/, see lines.json). */
export async function loadLines() {
  try {
    const r = await fetch("/voice-lines/lines.json");
    return await r.json();
  } catch {
    return null;
  }
}
export function pickLine(lines, kind, rnd = Math.random) {
  const xs = lines?.[kind];
  return xs?.length ? xs[Math.floor(rnd() * xs.length)] : null;
}
/** Play one line; resolves when it ends (or fails). The check-in is a little quieter. */
export function playLine(line, { volume = 1 } = {}) {
  return new Promise((resolve) => {
    if (!line) return resolve(false);
    const a = new Audio(`/voice-lines/${line.file}`);
    a.volume = volume;
    a.onended = () => resolve(true);
    a.onerror = () => resolve(false);
    a.play().catch(() => resolve(false));
  });
}
