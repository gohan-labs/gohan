// Speak-while-writing, step 3 (docs/gohan/15 §3 「朗读」): one turn's sentences read as they arrive, through ONE PcmPlayer.
//  - The first sentence is synthesized on its own, at once. Sentences that arrive while a segment downloads wait, then go
//    as one request (up to MAX_CHARS), so there are few requests and the voice flows across sentences.
//  - The player only ends at end() (the turn's final): a gap between segments is bridged by the player itself.
//  - A segment that fails before any of its audio arrived is read by the browser voice, and so is everything after it.
//    One that fails after its audio began is not read again; the next segments still go to the cloud.
//  - A server that answers with a whole file instead of PCM (TTS_STREAM=0): each segment plays as a file, in order.
//  - spokenChars() is the caption clock: finished segments in full, the current one by its own playing time.
// Diagnostics go through `observe` with the same events as CloudTtsProvider (voiceTiming.js reads them).
import { PcmPlayer, PCM_RATE } from "./pcmPlayer.js";

export const MAX_CHARS = 200;
const FIRST_BYTE_MS = 9000; // as CloudTtsProvider: the server gives up at 6 s
const STALL_MS = 6000;
const DRAIN_POLL_MS = 40;
const CJK_G = /[㐀-鿿豈-﫿぀-ヿ가-힯]/g;
const timingEvent = (observe, event) => { try { observe?.(event); } catch { /* diagnostics must never break speech */ } };
/** Rough speaking time of a text in seconds (CJK ≈280 ms a character, other words ≈330 ms), for a segment whose length isn't known yet. */
export const estimateSec = (text) => Math.max(0.6, (((String(text).match(CJK_G) || []).length) * 280 + ((String(text).replace(CJK_G, " ").match(/[A-Za-z0-9][\w'.:\-/]*/g) || []).length) * 330) / 1000);

/** The next request from what is queued: at least one sentence, more while the total stays within maxChars. */
export function takeBatch(queue, maxChars = MAX_CHARS) {
  let n = 1, len = [...queue[0]].length;
  while (n < queue.length && len + [...queue[n]].length <= maxChars) len += [...queue[n++]].length;
  return [queue.slice(0, n), queue.slice(n)];
}

export class StreamSpeaker {
  /** fallback: a BrowserTtsProvider-like { speak(text, observe), cancel() }; onStart: first sound of the turn (echo probe) */
  constructor({ ctx, fetchImpl = (...a) => fetch(...a), fallback, observe, onStart, maxChars = MAX_CHARS, now = () => performance.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), extra = () => ({}) }) {
    Object.assign(this, { ctx, fetchImpl, fallback, observe, onStart, maxChars, now, wait, extra }); // extra: more /api/tts fields (59 §7)
    this.queue = []; this.segments = []; this.text = "";
    this.mode = "cloud"; // → "file" (server sends files) or "browser" (cloud failed before sound)
    this.player = null; this.busy = false; this.inputEnded = false; this.cancelled = false; this.started = false;
    this.done = new Promise((r) => { this._resolve = r; });
    this._finished = false;
  }

  /** A sentence that may be read now. `caption` keeps the text as written (spaces included) for the caption. */
  add(caption) {
    const said = String(caption ?? "").trim();
    if (this.cancelled || this.inputEnded) return;
    this.text += caption;
    if (!said) return;
    this.queue.push({ said, caption });
    void this.pump();
  }
  /** No more text: the turn is final. Resolves `done` when everything has been heard (or cancelled). */
  end() {
    if (!this.inputEnded) { this.inputEnded = true; void this.pump(); }
    return this.done;
  }
  /** Stop at once. report=false: the turn goes on with other speech (a refusal voided what was said), so the timing row stays open. */
  cancel(report = true) {
    if (this.cancelled) return;
    this.cancelled = true;
    if (report) timingEvent(this.observe, "tts_cancelled");
    this._abort?.abort();
    try { this.player?.pause(); } catch {}
    try { this._audio?.pause(); } catch {}
    this._releaseAudio?.();
    this.fallback?.cancel();
    this.finish(true);
  }

  /** Numbers only, for the step-4 measurement (15 §6): segments, requests, where it ended up, silences between segments. */
  stats() {
    return { segments: this.segments.length, via: this.segments.map((s) => s.via ?? "none"), mode: this.mode, firstSoundAt: this.firstSoundAt ?? null,
      gapsMs: (this.player?.gaps ?? []).map((g) => Math.round(g * 1000)), audioSec: this.player ? Math.round(this.player.totalSec * 1000) / 1000 : null };
  }

  /** Characters of `text` heard so far (finished segments in full; the current one by its playing time). */
  spokenChars() {
    let n = 0;
    for (const s of this.segments) {
      const len = [...s.caption].length;
      let f = 0;
      if (s.finished) f = 1;
      else if (s.via === "pcm" && this.player?.started) {
        const t = this.player.currentTime;
        if (t > s.start) f = s.dur != null ? Math.min(1, (t - s.start) / Math.max(s.dur, 1e-3)) : Math.min(0.99, (t - s.start) / Math.max(estimateSec(s.said), this.player.writtenSec - s.start));
      } else if (s.via === "file" && s.audio && Number.isFinite(s.audio.duration) && s.audio.duration > 0) f = Math.min(0.99, s.audio.currentTime / s.audio.duration);
      else if (s.via === "browser" && s.t0 != null) f = Math.min(0.99, (this.now() - s.t0) / 1000 / estimateSec(s.said));
      n += Math.floor(f * len);
      if (f < 1) break;
    }
    return n;
  }

  async pump() {
    if (this.busy || this.cancelled) return;
    this.busy = true;
    try {
      while (!this.cancelled && this.queue.length) {
        // the first sentence alone, at once; later ones merged while the previous segment was downloading
        const n = this.segments.length ? takeBatch(this.queue.map((q) => q.said), this.maxChars)[0].length : 1;
        const items = this.queue.slice(0, n);
        this.queue = this.queue.slice(n);
        await this.segment({ said: items.map((q) => q.said).join(""), caption: items.map((q) => q.caption).join("") });
      }
    } finally { this.busy = false; }
    if (this.inputEnded && !this.queue.length && !this.cancelled) await this.closeOut();
  }

  async segment(seg) {
    this.segments.push(seg);
    if (this.mode === "browser") return this.browser(seg);
    const abort = new AbortController();
    this._abort = abort;
    const firstByte = setTimeout(() => abort.abort(), FIRST_BYTE_MS);
    let r;
    try {
      timingEvent(this.observe, "cloud_fetch_start");
      r = await this.fetchImpl("/api/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: seg.said, stream: true, ...this.extra() }), signal: abort.signal });
      if (!r.ok) throw new Error("tts " + r.status);
    } catch {
      clearTimeout(firstByte);
      return this.failBeforeSound(seg);
    }
    if (this.cancelled) { clearTimeout(firstByte); return; }
    const type = r.headers?.get("content-type") ?? "";
    if (r.body && type.startsWith("audio/pcm")) return this.pcm(seg, r, abort, firstByte);
    return this.file(seg, r, firstByte);
  }

  async pcm(seg, r, abort, firstByte) {
    seg.via = "pcm";
    if (!this.player) {
      const rate = Number(/rate=(\d+)/.exec(r.headers.get("content-type"))?.[1]) || PCM_RATE;
      if (this.ctx.state === "suspended") await Promise.race([this.ctx.resume(), this.wait(1000)]);
      if (this.ctx.state === "suspended") { clearTimeout(firstByte); abort.abort(); return this.failBeforeSound(seg); }
      this.player = new PcmPlayer(this.ctx, { rate });
      this.player.onplaying = () => { if (this.cancelled || this.started) return; this.started = true; this.firstSoundAt = this.now(); timingEvent(this.observe, "cloud_start"); try { this.onStart?.(); } catch {} };
      this.player.onended = () => this.finish();
    }
    seg.start = this.player.writtenSec;
    const reader = r.body.getReader();
    const aborted = new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("tts aborted")), { once: true }));
    aborted.catch(() => {});
    let wrote = 0, stall;
    try {
      for (;;) {
        clearTimeout(stall);
        stall = setTimeout(() => abort.abort(), STALL_MS);
        const { value, done } = await Promise.race([reader.read(), aborted]);
        clearTimeout(firstByte);
        if (done) break;
        if (this.cancelled) return;
        this.player.write(value); wrote += value.length;
      }
    } catch {
      reader.cancel().catch(() => {});
      clearTimeout(stall); clearTimeout(firstByte);
      if (this.cancelled) return;
      if (!wrote) { seg.via = undefined; return this.failBeforeSound(seg); }
      timingEvent(this.observe, "cloud_error"); // heard in part: not read again; the next segment still goes to the cloud
    }
    clearTimeout(stall);
    reader.cancel().catch(() => {});
    if (this.cancelled) return;
    if (!wrote) { seg.via = undefined; return this.failBeforeSound(seg); }
    this.player.segmentEnd();
    seg.dur = this.player.writtenSec - seg.start;
    timingEvent(this.observe, "cloud_fetch_end");
  }

  async file(seg, r, firstByte) {
    this.mode = "file";
    let blob;
    try { blob = await r.blob(); } catch { clearTimeout(firstByte); return this.failBeforeSound(seg); }
    clearTimeout(firstByte);
    timingEvent(this.observe, "cloud_fetch_end");
    await this.drained();
    if (this.cancelled) return;
    seg.via = "file";
    await new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      seg.audio = a; this._audio = a;
      let over = false;
      const end = (event = "cloud_end") => { if (over) return; over = true; URL.revokeObjectURL(url); seg.finished = true; if (this._releaseAudio === end) this._releaseAudio = null; if (event !== "tts_cancelled" && event !== "cloud_end") timingEvent(this.observe, event); resolve(); };
      this._releaseAudio = end;
      a.onplaying = () => { if (over || this.started) return; this.started = true; timingEvent(this.observe, "cloud_start"); try { this.onStart?.(); } catch {} };
      a.onended = () => end();
      a.onerror = () => end("cloud_error");
      a.play().catch(() => end("cloud_error"));
    });
  }

  /** Nothing of this segment was heard: it and everything after it go to the browser voice. */
  async failBeforeSound(seg) {
    if (this.cancelled) return;
    timingEvent(this.observe, "cloud_fetch_error");
    timingEvent(this.observe, "fallback");
    this.mode = "browser";
    return this.browser(seg);
  }

  async browser(seg) {
    await this.drained();
    if (this.cancelled) return;
    seg.via = "browser";
    seg.t0 = this.now();
    if (!this.started) { this.started = true; try { this.onStart?.(); } catch {} }
    await this.fallback.speak(seg.said, this.observe);
    seg.finished = true;
  }

  /** Whatever the player already has must be heard before another voice starts. */
  async drained() {
    if (!this.player?.started) return;
    // bounded: an audio clock that stands still (a suspended context) must not hold the turn forever
    const deadline = this.now() + (this.player.totalSec - this.player.currentTime) * 1000 + 2000;
    while (!this.cancelled && this.player.currentTime < this.player.totalSec - 0.02 && this.now() < deadline) await this.wait(DRAIN_POLL_MS);
  }

  async closeOut() {
    // a player is open: its end() fires onended once the last sample is out (→ finish). Otherwise all segments were
    // awaited one by one, so the turn's speech is over.
    if (this.player && this.segments.some((s) => s.via === "pcm")) {
      this.player.end();
      if (this.mode !== "cloud") { await this.drained(); this.finish(); } // later segments were files / the browser voice
    } else this.finish();
  }

  finish(cancelled = false) {
    if (this._finished) return;
    this._finished = true;
    for (const s of this.segments) if (!cancelled) s.finished = true;
    if (!cancelled && this.started && this.mode === "cloud") timingEvent(this.observe, "cloud_end");
    this._resolve();
  }
}
