// Speech-probability source for conversation mode: Silero VAD (a small ML voice detector,
// ~2MB, runs locally in the browser via onnxruntime-web — audio never leaves the machine).
// Loaded lazily, only once used — from OUR server (/vendor/, pinned npm packages), never a CDN: the
// app-wide CSP allows only our own scripts (H1, 2026-10-30).
//
// Why not mic ENERGY: measured on a real MacBook mic, Chrome's auto-gain + noise
// suppression make loudness a poor speech signal (voice band: quiet 0.29 → speech 0.53 →
// quiet AFTER speech 0.43, drifting). On the author's AirPods (24kHz call mode) it cut turns
// mid-sentence. Silero answers "is this a human voice?" per 32ms frame, independent of gain.
// The turn logic (adaptive window, pause learning, barge-in) stays in turnDetector.js; this
// only swaps its input from loudness to speech probability.

const ORT_BASE = "/vendor/ort/";
const VAD_BASE = "/vendor/vad/";

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("failed to load " + src));
    document.head.appendChild(s);
  });
}

let loading = null;

// Runs Silero on `stream` and calls onProb(probability 0..1, tMs) for every frame.
// Returns the MicVAD instance (call .destroy() when the stream changes).
export async function startSpeechVad({ stream, audioContext, onProb }) {
  loading ||= (async () => {
    if (!window.ort) await loadScript(ORT_BASE + "ort.wasm.min.js");
    if (!window.vad) await loadScript(VAD_BASE + "bundle.min.js");
  })();
  await loading;
  const noop = () => {};
  return window.vad.MicVAD.new({
    model: "v5",
    baseAssetPath: VAD_BASE,
    onnxWASMBasePath: ORT_BASE,
    audioContext,
    // Share the cockpit's mic stream; never let the VAD stop/restart its tracks (the
    // recorder and the waveform use the same stream).
    getStream: async () => stream,
    pauseStream: async () => {},
    resumeStream: async (s) => s,
    startOnLoad: true,
    onFrameProcessed: (p) => onProb(p.isSpeech, performance.now()),
    onSpeechStart: noop,
    onSpeechRealStart: noop,
    onSpeechEnd: noop,
    onVADMisfire: noop,
  });
}
