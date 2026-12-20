// V2a — captions that follow the voice (PLAN_DESIGN_v2 §7.2 + review §7.7). Pure scheduling,
// unit-tested in Node; the DOM side (spans, rAF) lives in the page that uses it.
//   splitPhrases(text) → short phrases (keeps the punctuation; never breaks "v1.0", "10:30", URLs)
//   phraseWeights(phrases) → how long each takes to say (CJK char 1, Latin word ≈1.5, a pause per mark)
//   revealCount(progress, weights) → how many phrases are visible at this point of the voice
//   createClock(...) → progress 0..1 from the audio clock, else an estimate; never goes backwards

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_G = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const CLOSERS = "”’」』）)】]》\"'";
const MAX_CJK = 28;
const MAX_LATIN = 60;

/** Where a phrase may end at index i (the mark itself stays with the phrase). */
function endsAt(text, i) {
  const c = text[i];
  if ("，。；：！？…—".includes(c)) {
    if ((c === "…" || c === "—") && text[i + 1] === c) return false; // ……/—— end on their second char
    return true;
  }
  // Latin marks only before whitespace or the end: "v1.0", "10:30", "a.b.com" stay whole
  if (",.;:!?".includes(c)) return i + 1 >= text.length || /\s/.test(text[i + 1]) || CLOSERS.includes(text[i + 1]) && (i + 2 >= text.length || /\s/.test(text[i + 2]));
  return false;
}

const lenOf = (s) => {
  const cjk = (s.match(CJK_G) || []).length;
  return { cjk, latin: s.replace(CJK_G, "").length };
};
const tooLong = (s) => { const l = lenOf(s); return l.cjk > MAX_CJK || l.cjk + l.latin > MAX_LATIN; };

/** Cut an over-long phrase: prefer 、 or a space near the middle; never inside a Latin word/number. */
function cutLong(p) {
  if (!tooLong(p)) return [p];
  const chars = [...p];
  const mid = Math.floor(chars.length / 2);
  let best = -1;
  for (let d = 0; d < mid; d++) {
    for (const k of [mid - d, mid + d]) {
      if (k <= 2 || k >= chars.length - 2) continue;
      if (chars[k - 1] === "、" || chars[k - 1] === " ") { best = k; break; }
    }
    if (best > 0) break;
  }
  if (best < 0) {
    // between two CJK chars (or a CJK/Latin boundary), never between two Latin letters/digits
    for (let d = 0; d < mid && best < 0; d++) for (const k of [mid - d, mid + d]) {
      if (k <= 2 || k >= chars.length - 2) continue;
      if (!(/[A-Za-z0-9]/.test(chars[k - 1]) && /[A-Za-z0-9]/.test(chars[k]))) { best = k; break; }
    }
  }
  if (best < 0) return [p];
  return [...cutLong(chars.slice(0, best).join("")), ...cutLong(chars.slice(best).join(""))];
}

export function splitPhrases(text) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return [];
  const raw = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    cur += t[i];
    if (endsAt(t, i)) {
      while (i + 1 < t.length && CLOSERS.includes(t[i + 1])) cur += t[++i]; // keep closing quotes/brackets
      raw.push(cur);
      cur = "";
    }
  }
  if (cur.trim()) raw.push(cur);
  // merge tiny fragments (< 4 visible chars) into the next phrase
  const merged = [];
  for (const p of raw) {
    const prev = merged[merged.length - 1];
    if (prev != null && prev.replace(/[\s\p{P}]/gu, "").length < 4) merged[merged.length - 1] = prev + p;
    else merged.push(p);
  }
  // a trailing tiny fragment joins the previous phrase
  if (merged.length > 1 && merged[merged.length - 1].replace(/[\s\p{P}]/gu, "").length < 4) merged.splice(-2, 2, merged[merged.length - 2] + merged[merged.length - 1]);
  return merged.flatMap(cutLong).map((p, i) => (i ? p : p.trimStart()));
}

/** Speaking weight: CJK char 1, Latin word ≈1.5, each pause mark ≈1. */
export function phraseWeights(phrases) {
  return phrases.map((p) => {
    const cjk = (p.match(CJK_G) || []).length;
    const words = (p.replace(CJK_G, " ").match(/[A-Za-z0-9][\w'.:\-/]*/g) || []).length;
    const marks = (p.match(/[，。；：！？…,.;:!?—]/g) || []).length;
    return Math.max(0.5, cjk + words * 1.5 + marks);
  });
}

/** Phrase i shows once progress ≥ (weight before i) / total. progress 1 → all. */
export function revealCount(progress, weights) {
  if (!weights.length) return 0;
  if (progress >= 1) return weights.length;
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = 0, n = 0;
  for (const w of weights) {
    if (progress + 1e-9 >= acc / total) n++;
    else break;
    acc += w;
  }
  return n;
}

/** Estimated speaking time (ms) of a text: CJK ≈280ms/char, Latin ≈330ms/word, ×1/rate. */
export function estimateMs(text, rate = 1) {
  const cjk = (String(text).match(CJK_G) || []).length;
  const words = (String(text).replace(CJK_G, " ").match(/[A-Za-z0-9][\w'.:\-/]*/g) || []).length;
  return Math.max(600, (cjk * 280 + words * 330) / rate);
}

/** A clock that never goes backwards: the audio's currentTime/duration when it is real (finite,
 * > 0), else the estimate since start; when audio arrives, the estimate is rebased on it. */
export function createClock({ estimate, now = () => performance.now() }) {
  let t0 = null;
  let last = 0;
  let audio = null; // { currentTime, duration }
  let done = false;
  return {
    start() { if (t0 == null) t0 = now(); },
    attachAudio(a) { audio = a; if (t0 == null) t0 = now(); },
    finish() { done = true; },
    get started() { return t0 != null; },
    progress() {
      if (done) return (last = 1);
      if (t0 == null) return 0;
      let p;
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) p = audio.currentTime / audio.duration;
      else p = (now() - t0) / estimate;
      // never backwards; never 1 before the voice says so (unless no audio at all — the estimate ends it)
      last = Math.max(last, Math.min(audio ? 0.999 : 1, p));
      return last;
    },
  };
}

/** True if a character is CJK (exported for tests/pages that size captions). */
export const isCJK = (c) => CJK.test(c);
