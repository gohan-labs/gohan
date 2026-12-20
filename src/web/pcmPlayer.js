// Plays 16-bit mono PCM as it arrives, so the first word doesn't wait for the whole reply to download (WP1c: first sound
// took as long as the download). It looks like an Audio element to its callers: currentTime, duration, pause(), onplaying,
// onended. PCM is also what the Realtime API produces, so moving off the Speech API changes only the server.
export const PCM_RATE = 24_000;
const START_SEC = 0.12; // enough buffered to ride out network jitter, short enough not to be heard as a delay
const MIN_CHUNK_SEC = 0.05; // coalesce tiny network chunks, so there aren't hundreds of audio nodes
const CLOCK_POLL_MS = 10;
const END_GRACE_MS = 250; // if a source's onended never fires, the end still comes

export class PcmPlayer {
  constructor(ctx, { rate = PCM_RATE, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
    Object.assign(this, { ctx, rate, setTimer, clearTimer });
    this.paused = false;
    this.pending = []; this.pendingSamples = 0; this.leftover = null;
    this.sources = new Set(); this.timers = new Set();
    this.startAt = null; this.nextAt = 0; this.totalSec = 0;
    this.scheduled = []; // { at: context time it starts, from: audio seconds before it, dur } — for a gap-free currentTime
    this.gaps = []; // seconds of silence where the audio ran dry after it had started (15 §6 step 4 reads them)
    this.inputEnded = false; this.endedFired = false; this.playingFired = false;
  }
  /** Seconds of audio actually played. A gap after the network ran dry does not count (15 §3: going by startAt alone ran
   * ahead of the voice after a gap, and so did the caption). */
  get currentTime() {
    if (this.startAt == null) return 0;
    const now = this.ctx.currentTime;
    let t = 0;
    for (const b of this.scheduled) { if (b.at > now) break; t = b.from + Math.min(b.dur, now - b.at); }
    return Math.min(this.totalSec, Math.max(0, t));
  }
  /** Seconds of audio received so far, played or not (where the next segment will start on the currentTime scale). */
  get writtenSec() { return this.totalSec + this.pendingSamples / this.rate; }
  /** One segment's audio is complete (a speak-while-writing turn plays several through this player): play what is
   * buffered, and never pair its last odd byte with the next segment's first. */
  segmentEnd() {
    if (this.paused || this.inputEnded) return;
    this.leftover = null;
    this.flush();
  }
  /** Unknown until the stream ends: the caption clock estimates until then, as it does for any audio without a duration. */
  get duration() { return this.inputEnded ? this.totalSec : Infinity; }
  get started() { return this.startAt != null; }

  write(bytes) {
    if (this.paused || this.inputEnded || !bytes.length) return;
    let data = bytes;
    if (this.leftover != null) { // a network chunk can split a sample in two
      data = new Uint8Array(bytes.length + 1);
      data[0] = this.leftover; data.set(bytes, 1);
      this.leftover = null;
    }
    const usable = data.length - (data.length % 2);
    if (usable !== data.length) this.leftover = data[data.length - 1];
    if (!usable) return;
    const view = new DataView(data.buffer, data.byteOffset, usable);
    const samples = new Float32Array(usable / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    this.pending.push(samples); this.pendingSamples += samples.length;
    const need = (this.startAt == null ? START_SEC : MIN_CHUNK_SEC) * this.rate;
    if (this.pendingSamples >= need) this.flush();
  }
  /** No more input: play what's left, then fire onended. */
  end() {
    if (this.paused || this.inputEnded) return;
    this.flush();
    this.inputEnded = true;
    this.maybeEnd();
  }
  pause() {
    this.paused = true;
    for (const s of this.sources) { try { s.onended = null; s.stop(); } catch {} }
    this.sources.clear();
    for (const t of this.timers) this.clearTimer(t);
    this.timers.clear();
  }
  flush() {
    if (!this.pendingSamples) return;
    const all = new Float32Array(this.pendingSamples);
    let at = 0;
    for (const p of this.pending) { all.set(p, at); at += p.length; }
    this.pending = []; this.pendingSamples = 0;
    const buffer = this.ctx.createBuffer(1, all.length, this.rate);
    buffer.copyToChannel(all, 0);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    const now = this.ctx.currentTime;
    const when = Math.max(now + 0.01, this.nextAt); // after an underrun: a brief gap, never overlapping audio
    if (this.startAt != null && when > this.nextAt + 0.005) this.gaps.push(when - this.nextAt);
    if (this.startAt == null) this.startAt = when;
    this.nextAt = when + buffer.duration;
    this.scheduled.push({ at: when, from: this.totalSec, dur: buffer.duration });
    this.totalSec += buffer.duration;
    this.sources.add(source);
    source.onended = () => { this.sources.delete(source); this.maybeEnd(); };
    source.start(when);
    if (!this.playingFired) {
      this.playingFired = true;
      this.watchClock();
    }
  }
  /** A new AudioContext's clock can stand still for half a second, and sound starts only when it reaches startAt. Go by
   * that clock rather than a timer, or first sound gets reported before anything is audible. */
  watchClock() {
    if (this.endedFired) return;
    if (this.ctx.currentTime >= this.startAt) return this.onplaying?.();
    this.later(CLOCK_POLL_MS, () => this.watchClock());
  }
  maybeEnd() {
    if (this.endedFired || !this.inputEnded) return;
    if (!this.sources.size) return this.fireEnded();
    this.later(Math.max(0, this.nextAt - this.ctx.currentTime) * 1000 + END_GRACE_MS, () => this.fireEnded());
  }
  fireEnded() {
    if (this.endedFired || this.paused) return;
    this.endedFired = true;
    this.onended?.();
  }
  later(ms, fn) {
    const t = this.setTimer(() => { this.timers.delete(t); if (!this.paused) fn(); }, ms);
    this.timers.add(t);
  }
}
