// WP1c: bounded, page-memory diagnostics only. No words, audio, identifiers, device names or network writes.
const OUTCOMES = new Set(["ok", "stopped", "barge_stop", "local_phrase", "superseded", "no_speech", "empty", "capture_error", "stt_error", "turn_error", "turn_timeout", "tts_error", "unavailable", "no_sound"]);
// docs/gohan/15 §9: how a voice turn ended — the detector heard silence, the author pressed send, or the short quiet after a barge-in
const END_BY = new Set(["auto", "key", "barge"]);
const MAX_END_WAIT_MS = 60_000;
const MARKS = new Set(["captureReady", "sttStart", "sttEnd", "turnStart", "responseEnd", "replyReady", "ttsStart"]);
const elapsed = (a, b) => a == null || b == null ? null : Math.max(0, Math.round(b - a));
const stat = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + .5))] : null;
  return { n: s.length, median: q(.5), p90: q(.9) };
};
export class VoiceTiming {
  constructor({ clock = () => performance.now(), limit = 50, onRow } = {}) {
    this.onRow = onRow;
    this.clock = clock;
    this.limit = Math.max(1, Math.min(100, Number(limit) || 50));
    this.rows = [];
    this.active = null;
  }
  begin(source = "text") {
    this.active?.finish("superseded");
    source = ["voice", "text", "synthetic"].includes(source) ? source : "text";
    const start = this.clock(), marks = {}, fetches = [];
    let closed = false, soundStart = null, audioEnd = null, provider = null, fallback = false, flag = null, speechEnd = null, endBy = null;
    const handle = {
      mark: (name) => { if (!closed && MARKS.has(name)) marks[name] ??= this.clock(); },
      /** when the author stopped talking (same clock, at or before this row began) and how the turn was ended */
      speechEnd: (t, by) => {
        if (closed || speechEnd != null || !END_BY.has(by) || typeof t !== "number" || !Number.isFinite(t) || t > start || start - t > MAX_END_WAIT_MS) return;
        speechEnd = t; endBy = by;
      },
      flag: (outcome) => { if (!closed && OUTCOMES.has(outcome) && outcome !== "ok") flag = outcome; },
      onTtsEvent: (event) => {
        if (closed || marks.ttsStart == null) return;
        const now = this.clock();
        if (event === "cloud_fetch_start") fetches.push({ start: now, end: null, outcome: "pending" });
        if (["cloud_fetch_end", "cloud_fetch_error"].includes(event)) {
          const fetch = fetches.findLast((f) => f.end == null);
          if (fetch) { fetch.end = now; fetch.outcome = event === "cloud_fetch_end" ? "ok" : "failed"; }
        }
        if (event === "fallback") fallback = true;
        if (["cloud_start", "browser_start"].includes(event) && soundStart == null) { soundStart = now; provider = event === "cloud_start" ? "cloud" : "browser"; }
        if (["cloud_end", "browser_end"].includes(event)) audioEnd = now;
        if (["cloud_error", "browser_error", "browser_timeout"].includes(event)) flag ??= "tts_error";
        if (event === "tts_unavailable") flag ??= "unavailable";
        if (event === "tts_cancelled") handle.finish("stopped");
      },
      finish: (outcome = "ok") => {
        if (closed) return;
        closed = true;
        outcome = OUTCOMES.has(outcome) ? outcome : "turn_error";
        if (outcome === "ok") outcome = flag ?? (soundStart == null ? "no_sound" : "ok");
        const delay = elapsed(marks.replyReady, soundStart);
        this.rows.push({ source, outcome, firstSoundProvider: provider, fallback,
          captureMs: source === "voice" ? elapsed(start, marks.captureReady) : null,
          sttMs: elapsed(marks.sttStart, marks.sttEnd), turnMs: elapsed(marks.turnStart, marks.responseEnd),
          replyToTtsMs: elapsed(marks.replyReady, marks.ttsStart), replyToFirstSoundMs: delay,
          sendToFirstSoundMs: source === "voice" ? elapsed(start, soundStart) : null,
          endBy: source === "voice" ? endBy : null,
          endWaitMs: source === "voice" ? elapsed(speechEnd, start) : null,
          speechEndToFirstSoundMs: source === "voice" && outcome === "ok" ? elapsed(speechEnd, soundStart) : null,
          playbackMs: elapsed(soundStart, audioEnd), totalMs: elapsed(start, this.clock()),
          fetches: fetches.map((f) => ({ ms: elapsed(f.start, f.end), outcome: f.outcome })),
          firstSoundTargetMet: outcome === "ok" && delay != null ? delay <= 1500 : null });
        this.rows.splice(0, Math.max(0, this.rows.length - this.limit));
        try { this.onRow?.(this.rows.at(-1)); } catch { /* diagnostics must never break speech */ }
        if (this.active === handle) this.active = null;
      },
    };
    this.active = handle;
    return handle;
  }
  snapshot() { return this.rows.map((r) => ({ ...r, fetches: r.fetches.map((f) => ({ ...f })) })); }
  summary() {
    const rows = this.rows.filter((r) => r.source !== "synthetic");
    const ok = rows.filter((r) => r.outcome === "ok" && r.replyToFirstSoundMs != null);
    return { turns: rows.length, successfulTimed: ok.length, syntheticExcluded: this.rows.length - rows.length,
      outcomes: Object.fromEntries([...OUTCOMES].map((s) => [s, rows.filter((r) => r.outcome === s).length])),
      firstSound: stat(ok.map((r) => r.replyToFirstSoundMs)),
      speechEndToFirstSound: stat(ok.flatMap((r) => (r.speechEndToFirstSoundMs != null ? [r.speechEndToFirstSoundMs] : []))),
      cloud: stat(ok.filter((r) => r.firstSoundProvider === "cloud").map((r) => r.replyToFirstSoundMs)),
      browser: stat(ok.filter((r) => r.firstSoundProvider === "browser").map((r) => r.replyToFirstSoundMs)) };
  }
  clear() { this.active?.finish("stopped"); this.rows = []; }
}
