"""Shared silence and fake-microphone pieces for the browser tests (24 §2: tests that start a conversation stay silent).

SILENCE_JS: injected before the app loads; speechSynthesis is recorded, never spoken, and media elements are muted.
INIT_JS: SILENCE_JS + a Web Audio stream in place of the microphone (`window.__simSay(b64)` plays a clip into it) + a
timestamped log of the page state. synth / silence / utterance make clips locally (macOS `say` + ffmpeg); nothing is paid.
Split out of the maintainer-only conversation simulation so the interface tests do not depend on it.
"""

import random
import struct
import subprocess
import wave

RATE = 24000
VOICE = "Samantha"

# Injected before the app loads: getUserMedia returns OUR stream; __simSay plays a clip into it.
SILENCE_JS = r"""
(() => {
  // SILENCE (2026-11-02, PLAN_REVIEW lead L21): on macOS the browser's speechSynthesis speaks through the OS speech
  // service — Chromium's --mute-audio does NOT cover it. When the cloud TTS fails (e.g. OpenAI blocked) the page falls
  // back to it and the test spoke out loud. Every test page: speech is recorded, never spoken; media is muted.
  if (!window.__ACOUSTIC) {
    window.__spoken = [];
    const fake = { speaking: false, pending: false, paused: false, getVoices: () => [], cancel() {}, pause() {}, resume() {},
      addEventListener() {}, removeEventListener() {},
      speak(u) { window.__spoken.push(String(u && u.text || "")); setTimeout(() => { try { u.onstart && u.onstart(); } catch {} try { u.onend && u.onend(); } catch {} }, 30); } };
    try { Object.defineProperty(window, "speechSynthesis", { configurable: true, get: () => fake }); } catch {}
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { this.muted = true; this.volume = 0; return play.call(this); };
  }
})();
"""
INIT_JS = SILENCE_JS + r"""
(() => {
  if (window.__ACOUSTIC) return; // acoustic mode: keep the REAL microphone
  let ctx = null, dest = null, noise = null;
  const ensure = async () => {
    if (!ctx) {
      ctx = new AudioContext();
      dest = ctx.createMediaStreamDestination();
      // faint continuous room noise, so the detector's floor tracking has something real
      const len = ctx.sampleRate * 2, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * 0.004;
      noise = ctx.createBufferSource(); noise.buffer = buf; noise.loop = true; noise.connect(dest); noise.start();
    }
    await ctx.resume();
  };
  navigator.mediaDevices.getUserMedia = async () => { await ensure(); return new MediaStream(dest.stream.getAudioTracks().map((t) => t.clone())); }; // a clone each time: the app really stops its tracks
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: "audioinput", deviceId: "sim", label: "Simulated user", groupId: "" }];
  window.__simSay = async (b64) => {
    await ensure();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const ab = await ctx.decodeAudioData(bytes.buffer);
    const src = ctx.createBufferSource(); src.buffer = ab; src.connect(dest);
    const t0 = performance.now(); src.start();
    await new Promise((r) => (src.onended = r));
    return { start: t0, end: performance.now() };
  };
})();
(() => {
  // timestamped log of state + hint changes
  window.__simLog = [];
  let last = "";
  const snap = () => {
    const s = document.body ? document.body.dataset.state || "" : "";
    const h = (document.getElementById("hint") || {}).textContent || "";
    const key = s + "|" + h;
    if (key !== last) { last = key; window.__simLog.push({ t: performance.now(), state: s, hint: h }); }
  };
  new MutationObserver(snap).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
})();
"""


def synth(text, path):
    """text → mono 16-bit PCM at RATE (via `say` + ffmpeg)."""
    aiff = path + ".aiff"
    subprocess.run(["say", "-v", VOICE, "-r", "165", "-o", aiff, text], check=True)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", aiff, "-ac", "1", "-ar", str(RATE), "-f", "s16le", path + ".pcm"], check=True)
    with open(path + ".pcm", "rb") as f:
        return f.read()


def silence(sec):
    n = int(sec * RATE)
    return b"".join(struct.pack("<h", random.randint(-60, 60)) for _ in range(n))


def utterance(parts, path):
    """parts: list of str (speech) or float (pause seconds) → wav bytes."""
    pcm = b""
    for i, p in enumerate(parts):
        pcm += silence(p) if isinstance(p, (int, float)) else synth(p, f"{path}.{i}")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)
    with open(path, "rb") as f:
        return f.read()
