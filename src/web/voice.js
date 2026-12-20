// Browser voice providers (M1). Behind small interfaces so WhisperSttProvider /
// DeepgramSttProvider / ElevenLabsTtsProvider can replace them later without
// touching the session UI or the engine.
//
// TtsProvider:  speak(text) -> Promise (resolves when finished) ; cancel()
// SttProvider:  supported ; start({onInterim,onFinal,onError,onEnd}) ; stop()
import { PcmPlayer, PCM_RATE } from "./pcmPlayer.js";
const STREAM_STALL_MS = 6000; // audio stopped arriving: end with what we have rather than leave a silent page
const timingEvent = (observe, event) => { try { observe?.(event); } catch { /* diagnostics must never break speech */ } };

export class BrowserTtsProvider {
  constructor() {
    this.supported = "speechSynthesis" in window;
    this.lang = ""; // docs/gohan/59 §5.1: "en-US" when the reply language is 英文; otherwise unset, as before
  }
  speak(text, observe) {
    return new Promise((resolve) => {
      if (!this.supported) { timingEvent(observe, "tts_unavailable"); return resolve(); }
      this._observe = observe;
      const u = new SpeechSynthesisUtterance(text.replace(/“|”/g, '"'));
      u.rate = 1.0;
      u.pitch = 1.0;
      if (this.lang) u.lang = this.lang;
      // Chrome's speechSynthesis sometimes never fires onend (long lines, headless), which
      // would freeze the session — so cancel() and a length-based timer also release it.
      // Length estimate must work for Chinese too (no spaces → "1 word" → a 170-char reply was
      // cut at ~4.6s). Use whichever is longer: words × 600ms or CJK characters × 280ms.
      const words = text.split(/\s+/).length;
      const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
      const timer = setTimeout(() => finish("browser_timeout"), 4000 + Math.max(words * 600, cjk * 280));
      let ended = false;
      const finish = (event = "browser_end") => { if (ended) return; ended = true; clearTimeout(timer); if (this._release === finish) this._release = null; if (this._observe === observe) this._observe = null; if (event !== "tts_cancelled") timingEvent(observe, event); resolve(); };
      this._release = finish;
      u.onstart = () => { if (ended) return; timingEvent(observe, "browser_start"); this.onStart && this.onStart(); this.onAudio && this.onAudio(null); }; // sound began (echo probe; caption clock → estimate)
      u.onend = () => finish();
      u.onerror = () => finish("browser_error");
      window.speechSynthesis.speak(u);
    });
  }
  async speakAll(lines, observe) {
    this._cancelled = false;
    for (const l of lines) {
      if (this._cancelled) break; // cancel() must stop the WHOLE queue, not just the current line
      await this.speak(l, observe);
    }
  }
  cancel() {
    timingEvent(this._observe, "tts_cancelled");
    this._observe = null;
    this._cancelled = true; // break any in-flight speakAll loop (else onend queues the next line)
    if (this.supported) window.speechSynthesis.cancel();
    if (this._release) this._release("tts_cancelled");
  }
}

// docs/gohan/16 A4: tell the page when speech failed for a reason the person can fix (or has stopped failing).
function reportTtsSetup(fix) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("gohan:setup", { detail: { stage: "tts", fix } }));
}
async function ttsFailure(r) {
  try { return (await r.json()).setup ?? null; } catch { return null; }
}

// Cloud TTS (M3.2): a real voice via POST /api/tts, played as an <audio> element so it
// can be cancelled (barge-in). Falls back to the browser's speechSynthesis on any failure
// (no key, offline). Same interface as BrowserTtsProvider: speak / speakAll / cancel.
export class CloudTtsProvider {
  constructor(fallback) {
    this.fallback = fallback;
    this.supported = true;
    this._cancelled = false;
    this._gen = 0;
    this.audio = null;
    this.extra = () => ({}); // more fields for /api/tts (59 §7: the conversation page adds its session)
  }
  async speak(text, gen = this._gen, observe) {
    if (this._cancelled || !text || gen !== this._gen) return;
    try {
      timingEvent(observe, "cloud_fetch_start");
      const abort = new AbortController();
      this._abort = abort;
      const timeout = setTimeout(() => abort.abort(), 9000); // the server gives up at 6 s (then the browser voice speaks); never a long silence
      const canStream = typeof AudioContext !== "undefined";
      if (canStream) this._ctx ??= new AudioContext(); // now, not on the first byte: its slow start overlaps the network wait
      const r = await fetch("/api/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(canStream ? { text, stream: true, ...this.extra() } : { text, ...this.extra() }),
        signal: abort.signal,
      });
      if (!r.ok) {
        clearTimeout(timeout);
        reportTtsSetup(await ttsFailure(r));
        throw new Error("tts " + r.status);
      }
      reportTtsSetup(null);
      if (canStream && r.body && (r.headers?.get("content-type") ?? "").startsWith("audio/pcm")) {
        return await this._stream(r, gen, observe, abort, timeout);
      }
      const blob = await r.blob();
      clearTimeout(timeout);
      timingEvent(observe, "cloud_fetch_end");
      // a stale clip: cancelled, or a NEWER speakAll began while this one was still fetching
      // (a typed interruption reset _cancelled, and the old reply used to play over the new turn)
      if (this._cancelled || gen !== this._gen) return;
      await this._play(blob, observe);
    } catch {
      timingEvent(observe, "cloud_fetch_error");
      if (!this._cancelled && gen === this._gen) { timingEvent(observe, "fallback"); await this.fallback.speak(text, observe); } // offline / no key → browser voice
    }
  }
  /** Plays as it downloads. Failing before any sound throws, so the browser voice speaks instead; failing after sound has
   * begun ends with what arrived, since falling back would say the whole reply a second time. */
  async _stream(response, gen, observe, abort, firstByteTimeout) {
    const reader = response.body.getReader();
    // A read that never settles must not hold the page: Stop has to get back to listening regardless of the network
    const aborted = new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("tts aborted")), { once: true }));
    aborted.catch(() => {});
    const live = () => !this._cancelled && gen === this._gen;
    if (this._ctx.state === "suspended") await Promise.race([this._ctx.resume(), new Promise((r) => setTimeout(r, 1000))]);
    if (this._ctx.state === "suspended") { clearTimeout(firstByteTimeout); abort.abort(); throw new Error("audio blocked"); }
    const rate = Number(/rate=(\d+)/.exec(response.headers.get("content-type"))?.[1]) || PCM_RATE;
    const player = new PcmPlayer(this._ctx, { rate });
    let ended = false, resolve;
    const finished = new Promise((r) => { resolve = r; });
    const done = (event = "cloud_end") => {
      if (ended) return;
      ended = true;
      clearTimeout(firstByteTimeout); clearTimeout(stall);
      player.pause();
      if (this.audio === player) this.audio = null;
      if (this._release === done) this._release = null;
      if (event !== "tts_cancelled") timingEvent(observe, event);
      abort.abort(); // Stop or a barge-in: no more paid audio for nobody
      resolve();
    };
    let stall;
    player.onplaying = () => { if (ended) return; timingEvent(observe, "cloud_start"); this.onStart && this.onStart(); this.onAudio && this.onAudio(player); };
    player.onended = () => done();
    this.audio = player;
    this._release = done;
    let streamFailed = false;
    try {
      for (;;) {
        clearTimeout(stall);
        stall = setTimeout(() => abort.abort(), STREAM_STALL_MS);
        const { value, done: over } = await Promise.race([reader.read(), aborted]);
        clearTimeout(firstByteTimeout);
        if (over) break;
        if (!live()) { done("tts_cancelled"); break; }
        player.write(value);
      }
    } catch (error) {
      reader.cancel().catch(() => {});
      if (ended) return finished;
      if (!player.started) { // nothing was heard yet
        ended = true;
        clearTimeout(firstByteTimeout); clearTimeout(stall);
        if (this.audio === player) this.audio = null;
        if (this._release === done) this._release = null;
        throw error;
      }
      streamFailed = true;
    }
    clearTimeout(stall);
    reader.cancel().catch(() => {});
    if (ended) return finished;
    if (!player.pendingSamples && !player.started) { // an empty stream
      ended = true;
      if (this.audio === player) this.audio = null;
      if (this._release === done) this._release = null;
      throw new Error("tts stream empty");
    }
    timingEvent(observe, streamFailed ? "cloud_error" : "cloud_fetch_end");
    player.end();
    return finished;
  }
  _play(blob, observe) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      this.audio = a;
      let ended = false;
      const done = (event = "cloud_end") => { if (ended) return; ended = true; URL.revokeObjectURL(url); if (this.audio === a) this.audio = null; if (this._release === done) this._release = null; if (event !== "tts_cancelled") timingEvent(observe, event); resolve(); };
      this._release = done; // pause() fires neither ended nor error — cancel() must release the waiter
      // sound actually began: the echo probe (onStart) and the caption clock (onAudio, V2a)
      a.onplaying = () => { if (ended) return; timingEvent(observe, "cloud_start"); this.onStart && this.onStart(); this.onAudio && this.onAudio(a); };
      a.onended = () => done();
      a.onerror = () => done("cloud_error");
      a.play().catch(() => done("cloud_error"));
    });
  }
  async speakAll(lines, observe) {
    const gen = ++this._gen; // each call is one generation; only the newest may make a sound
    this._cancelled = false;
    this._observe = observe;
    try { for (const l of lines) { if (this._cancelled || gen !== this._gen) break; await this.speak(l, gen, observe); } }
    finally { if (gen === this._gen) this._observe = null; }
  }
  cancel() {
    timingEvent(this._observe, "tts_cancelled");
    this._observe = null;
    this._gen++;
    this._cancelled = true; // stop the WHOLE queue, not just the current line
    this._abort?.abort(); // a request still arriving costs money and can't be heard
    if (this.audio) { try { this.audio.pause(); } catch {} }
    if (this._release) this._release("tts_cancelled"); // resolve the in-flight _play (barge-in would hang otherwise)
    this.fallback.cancel();
  }
}

export class BrowserSttProvider {
  constructor(lang = "en-US") {
    this.lang = lang; // practice is English; the assistant listens in Chinese
    this.SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.supported = !!this.SR;
    this.rec = null;
  }
  start({ onInterim, onFinal, onError, onEnd }) {
    if (!this.supported) {
      onError && onError("not-supported");
      return;
    }
    const r = new this.SR();
    r.lang = this.lang;
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;
    let finalText = "";
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t + " ";
        else interim += t;
      }
      onInterim && onInterim((finalText + interim).trim());
    };
    r.onerror = (e) => onError && onError(e.error || "error");
    r.onend = () => {
      onFinal && onFinal(finalText.trim());
      onEnd && onEnd();
    };
    this.rec = r;
    try {
      r.start();
    } catch {
      /* already started */
    }
  }
  stop() {
    if (this.rec) this.rec.stop();
  }
}

// Records one turn's audio for CLOUD STT (default). Turn-based: start → stop → blob.
export class AudioRecorder {
  constructor(stream) {
    this.stream = stream;
  }
  start() {
    this.chunks = [];
    const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];
    const type = types.find((t) => !t || (window.MediaRecorder && MediaRecorder.isTypeSupported(t)));
    this.mr = new MediaRecorder(this.stream, type ? { mimeType: type } : undefined);
    this.mr.ondataavailable = (e) => e.data && e.data.size && this.chunks.push(e.data);
    this.mr.start();
  }
  // pause while the assistant itself speaks (silence check-in), so its own voice isn't in the recording
  pause() { if (this.mr && this.mr.state === "recording") this.mr.pause(); }
  resume() { if (this.mr && this.mr.state === "paused") this.mr.resume(); }
  stop() {
    return new Promise((resolve) => {
      if (!this.mr || this.mr.state === "inactive") return resolve(null);
      this.mr.onstop = () => resolve(new Blob(this.chunks, { type: this.mr.mimeType || "audio/webm" }));
      this.mr.stop();
    });
  }
}

/** Records while a reply plays, so interrupting keeps the words said before the interruption was noticed. MediaRecorder's
 * output can't be trimmed, so new recorders start in turn and the older of the last two is used: it began 1–2 steps ago. */
export class RollingRecorder {
  constructor(stream, stepMs = 800) { this.stream = stream; this.stepMs = stepMs; }
  start() {
    this.newest = this.begin();
    this.timer = setInterval(() => { this.discard(this.older); this.older = this.newest; this.newest = this.begin(); }, this.stepMs);
  }
  begin() { const r = new AudioRecorder(this.stream); r.start(); return r; }
  discard(r) { r?.stop().catch?.(() => {}); }
  /** The recording to carry on with. It keeps running; the caller stops it when the turn ends. */
  take() {
    clearInterval(this.timer);
    const keep = this.older ?? this.newest;
    if (keep !== this.newest) this.discard(this.newest);
    this.older = this.newest = null;
    return keep;
  }
  stop() { clearInterval(this.timer); this.discard(this.older); this.discard(this.newest); this.older = this.newest = null; }
}

// The two-colour bar waveform — the cockpit's only "cool", and it's functional.
// Colour is read from body[data-state] (the existing state mechanism), so the bars
// say whose turn it is without a label: teal & reactive while you speak, violet &
// gently pulsing while the coach speaks, dim/low when idle or processing. Flat
// colour only — no glow, gradient, or shadow (per DESIGN_SPEC.md).
export class MicMeter {
  constructor(canvas) {
    this.canvas = canvas;
    this.active = false;
    this.level = 0;
    this.peak = 0; // max level observed since the last resetPeak() — drives the VAD gate
    this.deviceLabel = "";
    this.deviceId = ""; // the active audioinput deviceId (for the in-app picker)
    this.monitor = false; // read mic energy while NOT recording (conversation-mode barge-in)
    this.onFrame = null; // (voiceLevel, tMs) per frame — feeds the conversation turn detector
    this.voiceLevel = 0; // smoothed energy in the VOICE band only (~100–4000 Hz) — the VAD signal
  }
  // Exact-deviceId constraint when a device is chosen; otherwise the browser default.
  _constraint(deviceId) {
    return deviceId ? { deviceId: { exact: deviceId } } : true;
  }
  // Wire the current stream into the analyser graph (used by init + switchDevice).
  _wire() {
    const track = this.stream.getAudioTracks()[0];
    this.deviceLabel = (track && track.label) || "default microphone";
    const settings = track && track.getSettings ? track.getSettings() : {};
    this.deviceId = settings.deviceId || "";
    const src = this.ac.createMediaStreamSource(this.stream);
    this.an = this.ac.createAnalyser();
    this.an.fftSize = 256;
    src.connect(this.an);
    this.data = new Uint8Array(this.an.frequencyBinCount);
  }
  async init(deviceId) {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: this._constraint(deviceId) });
      this.ac = new (window.AudioContext || window.webkitAudioContext)();
      this._wire();
      this.loop();
      return true;
    } catch {
      return false;
    }
  }
  // Give the device back: the system's microphone indicator goes out. reacquire() opens it again.
  release() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }
  async reacquire(deviceId) {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: this._constraint(deviceId) });
      this._wire();
      if (this.ac && this.ac.state === "suspended") await this.ac.resume();
      return true;
    } catch {
      return false;
    }
  }
  // Enumerate available microphones. Labels are only populated AFTER a getUserMedia
  // grant (which init() does), so call this once the session has started.
  async listDevices() {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      return devs.filter((d) => d.kind === "audioinput");
    } catch {
      return [];
    }
  }
  // Re-acquire the mic on a user-chosen device — the in-app fix for Chrome's silent
  // per-site device binding (you can switch mic WITHOUT touching Chrome settings).
  async switchDevice(deviceId) {
    const next = await navigator.mediaDevices.getUserMedia({ audio: this._constraint(deviceId) });
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop()); // free the old device
    this.stream = next;
    this._wire();
    if (this.ac && this.ac.state === "suspended") this.ac.resume();
    return this.deviceLabel;
  }
  resetPeak() {
    this.peak = 0;
  }
  setActive(b) {
    this.active = b;
    if (this.ac && this.ac.state === "suspended") this.ac.resume();
  }
  loop() {
    const c = this.canvas;
    const ctx = c.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const W = 320, H = 84;
    c.width = W * dpr;
    c.height = H * dpr;
    c.style.width = W + "px";
    c.style.height = H + "px";
    ctx.scale(dpr, dpr);

    const N = 34, gap = 3;
    const bw = (W - gap * (N - 1)) / N;
    const mid = H / 2;
    const bars = new Array(N).fill(0.05); // smoothed per-bar heights (0..1)
    // Scheme C (DESIGN_SPEC.md): orange for working states, dim while processing; the state pill says which in words.
    const COLOR = { listening: "#e8734a", speaking: "#e8734a", processing: "#5d6478", idle: "#e8734a" };
    const ALPHA = { listening: 1, speaking: 0.95, processing: 0.7, idle: 0.5 };
    let t = 0;

    const draw = () => {
      t++;
      const state = (document.body && document.body.dataset.state) || "idle";

      // Mic energy matters while listening (also feeds the VAD peak gate) and, in
      // conversation mode, while the coach speaks (barge-in).
      let energy = 0;
      let voice = 0;
      if (this.an && (this.active || this.monitor)) {
        this.an.getByteFrequencyData(this.data);
        let s = 0;
        for (const v of this.data) s += v;
        energy = s / this.data.length / 255;
        // Whole-spectrum energy is dominated by broadband room hiss (the byte data is
        // dB-scaled), so turn-taking listens to the speech band only.
        const hz = this.ac.sampleRate / this.an.fftSize;
        const lo = Math.max(1, Math.round(100 / hz)), hi = Math.min(this.data.length - 1, Math.round(4000 / hz));
        let vs = 0;
        for (let i = lo; i <= hi; i++) vs += this.data[i];
        voice = vs / (hi - lo + 1) / 255;
      }
      this.level += (energy - this.level) * 0.25;
      this.voiceLevel += (voice - this.voiceLevel) * 0.25;
      if (this.active) this.peak = Math.max(this.peak, this.level);
      if (this.onFrame) this.onFrame(this.voiceLevel, performance.now());

      for (let i = 0; i < N; i++) {
        let target;
        if (state === "listening") {
          if (this.an && this.data) {
            // Reactive: each bar tracks a real frequency bin (low-mid range).
            const bin = Math.floor((i / N) * this.data.length * 0.55) + 1;
            target = 0.07 + ((this.data[bin] || 0) / 255) * 0.95;
          } else {
            // No analyser yet (mic not granted) — gentle teal motion still reads "listening".
            target = 0.1 + (Math.sin(t * 0.13 + i * 0.5) * 0.5 + 0.5) * 0.25;
          }
        } else if (state === "speaking") {
          // Gentle travelling pulse while the coach talks (no mic input).
          const wave = Math.sin(t * 0.13 + i * 0.45) * 0.5 + 0.5;
          target = 0.12 + wave * 0.4;
        } else if (state === "processing") {
          // Dim, low shimmer.
          const wave = Math.sin(t * 0.2 + i * 0.55) * 0.5 + 0.5;
          target = 0.07 + wave * 0.12;
        } else {
          // idle — a slow teal breathing line.
          const breathe = Math.sin(t * 0.035) * 0.5 + 0.5;
          target = 0.04 + breathe * 0.05;
        }
        bars[i] += (target - bars[i]) * 0.3;
      }

      ctx.clearRect(0, 0, W, H);
      ctx.globalAlpha = ALPHA[state] ?? 1;
      ctx.fillStyle = COLOR[state] || COLOR.processing;
      const rounded = typeof ctx.roundRect === "function";
      for (let i = 0; i < N; i++) {
        const h = Math.max(2, Math.min(1, bars[i]) * (H - 8));
        const x = i * (bw + gap);
        const y = mid - h / 2;
        ctx.beginPath();
        if (rounded) ctx.roundRect(x, y, bw, h, Math.min(bw / 2, 2));
        else ctx.rect(x, y, bw, h);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      requestAnimationFrame(draw);
    };
    draw();
  }
}
