import { BrowserTtsProvider, CloudTtsProvider, BrowserSttProvider, AudioRecorder, MicMeter } from "/voice.js";
import { createTurnDetector, createBargeInDetector, endsMidClause, TURN_DEFAULTS, NO_DRAFT_BASE_SILENCE_MS } from "/turnDetector.js";
import { startSpeechVad } from "/speechVad.js";

// Cockpit orchestration. DEFAULT TURN-TAKING IS MANUAL: the user clicks to start, speaks
// and pauses freely, and clicks "Send my answer" to end+submit. Cloud STT (server) is
// authoritative. 实时字幕 (off until the user turns it on): browser Web Speech gives an approximate
// LIVE DRAFT while recording; in Chrome that can send the sound to Google (67, author 12-17 1a).
// CONVERSATION MODE (M3.2b, opt-in toggle): the mic arms itself after the coach speaks,
// an adaptive turn detector ends the turn, and talking over the coach interrupts it.
// "I'm done" stays as the manual fallback.

const $ = (id) => document.getElementById(id);
const tts = new CloudTtsProvider(new BrowserTtsProvider()); // real voice, browser fallback
const draftStt = new BrowserSttProvider(); // interim "live draft" only, and only while 实时字幕 is on
const CAPTION_KEY = "sp_live_caption"; // kept in this browser
let liveCaption = (() => { try { return localStorage.getItem(CAPTION_KEY) === "1"; } catch { return false; } })();
const captionOn = () => liveCaption && draftStt.supported;
let captionFails = 0; // recognizer errors in a row
let draftRun = 0; // the recognizer run that may still write or restart: an older one ending late must do neither
const meter = new MicMeter($("viz"));
let recorder = null;
let sessionId = null;
let done = false;
let recording = false;
let nudgeTimer = null;
let warnTimer = null;
let lastDraft = ""; // browser live-draft text — cross-checked against cloud STT
let draftAccum = ""; // finalized draft text accumulated ACROSS Web Speech restarts
let currentPhase = ""; // legend phase of the step on screen (set by applyView)
// W3: shadow-step "read-to-here" highlight. Forward-only and FORGIVING — a word
// lights once the live draft fuzzily reaches it, never un-lights, never marks wrong
// (a mis-hear just delays a light). Decoupled from STT correctness on purpose: the
// browser draft mangles accent/tech terms, so a strict karaoke would punish exactly
// the speaker it should support. Only active on the Repeat (listen_shadow) step.
let shadowWords = []; // <span.w> elements for the current Repeat line; [] otherwise
let shadowLit = 0; // count of leading words lit so far (monotonic within a take)
const VAD_MIN = 0.06; // min mic peak level that counts as "the user actually spoke"
const CONV_KEY = "sp_conversation"; // persisted conversation-mode toggle
let conversation = readConvPref();
let turnDet = null; // end-of-turn detector for the current listening turn (conversation mode)
let bargeDet = null; // barge-in detector while the coach speaks (conversation mode)
let roomFloor = null; // the room's learned noise floor, carried across turns
// ECHO GUARD (found by the acoustic test: real MacBook speakers → real mic): on
// speakers the coach's own voice reaches the mic and IS a human voice to the speech model, so
// it "barged in" on itself. For the first ECHO_PROBE_MS after each coach line actually starts
// sounding we only listen: if the mic keeps hearing a voice, there's echo → barge-in is switched
// off for this session ("I'm done" / auto end-of-turn still work). Headphones have no echo →
// barge-in stays on.
const ECHO_PROBE_MS = 1500;
const ECHO_NOTE = "检测到外放 —— 已关闭「插话打断」，戴耳机可以打断教练";
let coachAudioT = null; // when the current coach line's sound started (null = not sounding yet)
let echoSum = 0, echoN = 0;
let echoDetected = false;
tts.onStart = tts.fallback.onStart = () => { coachAudioT = performance.now(); echoSum = 0; echoN = 0; };
let userPauseMs = 0; // the user's longest recent mid-answer pause (decays slowly), carried across turns
// The detectors' input: "ml" = Silero speech probability (conversation mode, once loaded);
// "energy" = the MicMeter's voice-band loudness (fallback if the model can't load).
let signal = "energy";
let speechVad = null;
async function ensureSpeechVad() {
  if (!conversation || speechVad || !meter.stream) return;
  try {
    speechVad = await startSpeechVad({ stream: meter.stream, audioContext: meter.ac, onProb: (p, t) => { if (signal === "ml") onSignal(p, t); } });
    signal = "ml";
    // a turn already in progress switches input mid-way → give it a detector tuned for it
    if (recording) turnDet = createTurnDetector(turnOpts());
    if (bargeDet) bargeDet = createBargeInDetector(bargeOpts());
  } catch (e) {
    console.warn("speech VAD unavailable — falling back to mic energy:", e);
    signal = "energy";
  }
}
// Detector tuning per signal: a probability needs a fixed bar (0.5 onset / 0.3 hold), not a
// learned room floor.
// Without a live draft nothing can tell "…because" from a finished answer, so every turn waits 1 s longer (67, author 2a).
const turnOpts = () => ({
  ...(signal === "ml" ? { minLevel: 0.5, margin: 0 } : { initialFloor: roomFloor }), learnedPauseMs: userPauseMs,
  baseSilenceMs: captionOn() ? TURN_DEFAULTS.baseSilenceMs : NO_DRAFT_BASE_SILENCE_MS });
const bargeOpts = () => (signal === "ml"
  ? { minLevel: 0.75, margin: 0, sustainMs: 400 }
  : { initialFloor: roomFloor });

function learnFromTurn(st) {
  if (signal === "energy") roomFloor = st.floor;
  userPauseMs = Math.max(st.longestPauseMs, userPauseMs * 0.85);
}

function readConvPref() {
  const q = new URLSearchParams(location.search).get("conv"); // ?conv=1 / ?conv=0 overrides
  if (q === "1" || q === "0") return q === "1";
  try { return localStorage.getItem(CONV_KEY) === "1"; } catch { return false; }
}

// Per-turn trace (~10 samples/s) → /api/vadlog, so real-mic behaviour is diagnosable from data.
// Numbers and fixed words only: never the draft or transcript (the server keeps known fields only, core/voiceDiag.ts).
let vadTrace = [];
let vadLastSample = 0;
let vadWouldEndAt = null; // button mode: when the detector WOULD have ended the turn (shadow run)
let turnStartT = 0;
function logTurn(reason) {
  if (!vadTrace.length) return;
  const body = { sessionId, phase: currentPhase, conversation, signal, reason, wouldEndAtMs: vadWouldEndAt,
    draftChars: lastDraft.trim().length, draftMidClause: endsMidClause(lastDraft), learnedPauseMs: Math.round(userPauseMs), trace: vadTrace };
  vadTrace = [];
  fetch("/api/vadlog", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}

// Per-frame mic level → the turn detector (always — in button mode it runs as a silent
// SHADOW for the trace) and the barge-in detector. Only ever ACTS in conversation mode.
meter.onFrame = (level, t) => { if (signal === "energy") onSignal(level, t); };
function onSignal(level, t) {
  if (recording && turnDet) {
    const r = turnDet.push(level, t, lastDraft);
    if (t - vadLastSample >= 100) {
      vadLastSample = t;
      const st = turnDet.state;
      if (soundsLikeTalking(level)) resetNudge();
      vadTrace.push([Math.round(t - turnStartT), +level.toFixed(3), +st.threshold.toFixed(3), st.talking ? 1 : 0, Math.round(st.quietMs)]);
    }
    if (r === "end") {
      if (!conversation) { vadWouldEndAt = Math.round(t - turnStartT); return; } // shadow: record only
      learnFromTurn(turnDet.state);
      turnDet = null;
      $("hint").textContent = "✓ 听到了"; // instant cue so silence never feels like being ignored
      sendAnswer("auto");
      return;
    }
  }
  if (!conversation || !bargeDet || document.body.dataset.state !== "speaking" || coachAudioT == null) return;
  if (t - coachAudioT < ECHO_PROBE_MS) { echoSum += level; echoN++; return; } // probing — no decisions yet
  if (echoN) { // the probe window just closed: decide once per line
    if (signal === "ml" && echoN > 10 && echoSum / echoN > 0.35) {
      echoDetected = true;
      bargeDet = null;
      $("hint").textContent = ECHO_NOTE;
      return;
    }
    echoN = 0;
  }
  if (bargeDet.push(level, t) === "barge") {
    if (signal === "energy") roomFloor = bargeDet.floor;
    bargeDet = null;
    document.body.dataset.barged = "1";
    tts.cancel(); // coachSpeaks() resumes and arms the mic
  }
}

// ?debug exposes the live detector state (used by the browser conversation simulation).
if (new URLSearchParams(location.search).has("debug"))
  window.__sp = { meter, turn: () => turnDet && turnDet.state, conversation: () => conversation, signal: () => signal };

// The coach talks; in conversation mode the user can talk over it, and the mic arms itself
// as soon as it's done (or interrupted). In button mode: back to idle, wait for a click.
async function coachSpeaks(lines) {
  setState("speaking");
  delete document.body.dataset.barged;
  coachAudioT = null;
  if (conversation && !echoDetected) { bargeDet = createBargeInDetector(bargeOpts()); meter.monitor = true; }
  await tts.speakAll(lines);
  if (bargeDet && signal === "energy") roomFloor = bargeDet.floor ?? roomFloor;
  bargeDet = null;
  meter.monitor = false;
  if (conversation && !done) startRecording();
  else setState("idle");
}

const STEP_LABELS = ["Listen", "Repeat", "Say with help", "Explain", "To a PM", "To an engineer", "Challenge", "Recap"]; // engine phase names (keys)
const STEP_ZH = { Listen: "听", Repeat: "跟读", "Say with help": "带提示说", Explain: "自己讲", "To a PM": "讲给 PM", "To an engineer": "讲给工程师", Challenge: "接追问", Recap: "总结" };
const MIC_PREF_KEY = "sp_mic_device_id"; // persisted across sessions

function renderSteps(phase) {
  const el = $("steps");
  el.innerHTML = "";
  STEP_LABELS.forEach((label, i) => {
    if (i) el.insertAdjacentHTML("beforeend", '<span class="sep"></span>');
    const on = label === phase || (phase === "Repeat" && label === "Listen");
    el.insertAdjacentHTML("beforeend", `<span class="s ${on ? "on" : ""}"><span class="dot"></span><span>${STEP_ZH[label] || label}</span></span>`);
  });
}

function setState(s) {
  document.body.dataset.state = s;
  $("stateLabel").textContent =
    {
      idle: "轮到你",
      listening: "正在听",
      processing: "处理中…",
      speaking: "教练在说",
    }[s] || s;
  meter.setActive(s === "listening");
  const btn = $("primaryBtn");
  if (btn) {
    if (s === "listening") { btn.textContent = conversation ? "我说完了" : "说完了"; btn.disabled = false; }
    else if (s === "idle") { btn.textContent = "开始说"; btn.disabled = false; }
    else btn.disabled = true;
  }
}

const esc = (s) => String(s).replace(/[&<>]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m]));

// Split the coach message into (b) ONE short instruction + (a) the single quoted
// line to say. Recap/done turns are shown as-is (no split).
function parseCue(lines) {
  const text = lines.join("\n");
  const m = text.match(/“([^”]+)”/);
  const line = m ? m[1] : "";
  const instruction = text
    .replace(/“[^”]*”/g, "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/[:\-\s]+$/, "")
    .trim();
  return { instruction, line };
}

// ---- W3: shadow-step read-to-here highlight ----
// Only with 实时字幕 on; otherwise the line is shown plainly.
// Render the line to read as per-word spans we can light. Words start muted and turn
// teal ("you") as you read past them.
function renderShadowLine(line) {
  const words = String(line).split(/\s+/).filter(Boolean);
  const html = words.map((w) => `<span class="w">${esc(w)}</span>`).join(" ");
  $("sayline").classList.remove("compact"); // shadow line uses the full read-aloud size
  $("sayline").innerHTML = `“${html}”`;
  shadowWords = Array.from($("sayline").querySelectorAll(".w"));
  shadowLit = 0;
}
// Apply the (monotonic) lit count to the DOM — only ever advances, never un-lights.
function advanceShadow(n) {
  shadowLit = Math.max(shadowLit, Math.min(n, shadowWords.length));
  shadowWords.forEach((el, i) => el.classList.toggle("lit", i < shadowLit));
}
// Read-to-here, driven PURELY by how many words the live draft has heard so far. It
// tracks your reading pace and STOPS the instant the draft stops growing (you paused) —
// there is no timer, so it can never march ahead through a silence. Forgiving by design:
// a mis-hear shifts a word, it never accuses, and it's decoupled from exact correctness.
function lightShadow(draft) {
  if (!shadowWords.length) return;
  const spoken = String(draft).split(/\s+/).filter(Boolean).length;
  advanceShadow(spoken);
}
function clearShadow() {
  shadowWords = [];
  shadowLit = 0;
}

let sayLine = ""; // the quoted line on screen, so switching 实时字幕 can redraw it
function showCoach(lines, split = true) {
  if (!split) {
    $("coach").innerHTML = lines.map((l) => esc(l)).join("<br>");
    $("sayline").innerHTML = "";
    return;
  }
  const { instruction, line } = parseCue(lines);
  $("coach").textContent = instruction;
  renderSayLine(line);
}
function renderSayLine(line) {
  sayLine = line;
  // On the Repeat step the line is there to read aloud → light it word-by-word as
  // the user speaks. Elsewhere it's a static reference, shown plainly.
  if (line && currentPhase === "Repeat" && captionOn()) {
    renderShadowLine(line); // no live draft to light it → fall through to plain below
  } else {
    clearShadow();
    const sl = $("sayline");
    sl.innerHTML = line ? `“<span class="q">${esc(line)}</span>”` : "";
    // A long read-aloud REVEAL (the reframe model) floods the screen at the giant
    // single-line shadow size — drop it to a calm, compact teleprompter block instead.
    sl.classList.toggle("compact", line.split(/\s+/).filter(Boolean).length > 20);
  }
}

// Recap gets a readable, left-aligned layout with clear sections — not a centered
// wall of muted text. Each "• Label: value" line becomes a labelled row; "– " lines
// become sub-items; everything else is a heading/paragraph.
function showRecap(lines) {
  sayLine = "";
  $("sayline").innerHTML = "";
  $("interim").textContent = "";
  const out = [];
  lines.forEach((block) => {
    String(block).split("\n").forEach((raw) => {
      // Sanitize STT/render noise: strip tabs, collapse runs of spaces (keeps recap clean).
      const t = raw.replace(/\t+/g, " ").replace(/ {2,}/g, " ").trim();
      if (!t) return;
      if (t.startsWith("•")) {
        const body = t.replace(/^•\s*/, "");
        const ci = body.indexOf(":");
        if (ci > 0 && ci < 30) {
          out.push(`<div class="rrow"><span class="rlabel">${esc(body.slice(0, ci))}</span><span class="rval">${esc(body.slice(ci + 1).trim())}</span></div>`);
        } else {
          out.push(`<div class="rrow"><span class="rval">${esc(body)}</span></div>`);
        }
      } else if (t.startsWith("–")) {
        const body = t.replace(/^–\s*/, "");
        const arrow = body.indexOf(" → ");
        if (arrow > 0) {
          // "you said …" → sharpened: show the user's words muted, the better version in ink.
          out.push(`<div class="rsub rpair"><span class="rsaid">${esc(body.slice(0, arrow))}</span><span class="rarrow"> → </span><span class="rbetter">${esc(body.slice(arrow + 3))}</span></div>`);
        } else {
          out.push(`<div class="rsub">${esc(body)}</div>`);
        }
      } else {
        out.push(`<div class="rhead">${esc(t)}</div>`);
      }
    });
  });
  $("coach").innerHTML = `<div class="recap">${out.join("")}</div>`;
}

function applyView(view) {
  if (!view) return;
  currentPhase = view.phase; // set before showCoach so the Repeat line can light up
  renderSteps(view.phase);
  $("progressBar").style.width = `${Math.round((view.progress.index / (view.progress.total - 1)) * 100)}%`;
  // Scaffold stays visible (incl. while recording) — own-words is never blank.
  const sc = view.scaffold || { starter: "", keywords: [], original: "" };
  const frames = view.frames || [];
  let html = "";
  if (sc.starter) html += `<div class="starter">Start with: <b>“${esc(sc.starter)}”</b></div>`;
  if (sc.keywords?.length) html += `<div class="chips">${sc.keywords.map((k) => `<span class="chip">${esc(k)}</span>`).join("")}</div>`;
  if (frames.length) html += `<div class="frames">try: ${frames.map(esc).join("  ·  ")}</div>`;
  // Reframe steps: an always-on audience lens (structure, not a line to read).
  if (view.audienceHint) html += `<div class="audhint">For this listener: <b>${esc(view.audienceHint)}</b></div>`;
  if (sc.original) html += `<details class="orig"><summary>show example</summary>“${esc(sc.original)}”</details>`;
  $("scaffold").innerHTML = html;
}

// ---- Mic device picker (in-app) ----
// The "silent mic" ordeal was a Chrome PER-SITE device binding the app couldn't
// override. This makes "mic: <device>" a clickable selector so the user re-acquires
// the mic on a chosen device from inside the app, and remembers the choice.
const CAPTION_NOTE = "会用浏览器自带的语音识别，Chrome 里声音可能发给 Google";
function renderMicInfo() {
  const label = meter.deviceLabel || "没有检测到麦克风";
  $("micinfo").innerHTML =
    `<button class="micbtn" id="micbtn" title="点击切换麦克风">麦克风：${esc(label)} ▾</button>` +
    `<select class="micsel" id="micsel" hidden></select>` +
    `<button class="micbtn convbtn" id="convbtn" title="免按键：说完自动结束，也可以插话打断教练">对话模式：${conversation ? "开" : "关"}</button>` +
    // a browser without speech recognition has nothing to switch on
    (draftStt.supported ? `<button class="micbtn" id="capbtn" title="${CAPTION_NOTE}"${liveCaption ? "" : ' aria-expanded="false" aria-controls="capnote"'}>实时字幕：${liveCaption ? "开" : "关"}</button>` +
    `<div class="capnote" id="capnote" hidden>${CAPTION_NOTE}。<button class="micbtn" id="capyes">打开</button><button class="micbtn" id="capno">不用</button></div>` : "");
  $("micbtn").onclick = openMicPicker;
  $("convbtn").onclick = toggleConversation;
  if (draftStt.supported) {
    const ask = (open) => { $("capnote").hidden = !open; $("capbtn").setAttribute("aria-expanded", String(open)); };
    $("capbtn").onclick = () => { if (liveCaption) setCaption(false); else { ask($("capnote").hidden); if (!$("capnote").hidden) $("capyes").focus(); } };
    $("capyes").onclick = () => setCaption(true);
    $("capno").onclick = () => { ask(false); $("capbtn").focus(); };
  }
  const sel = $("micsel");
  sel.onchange = onMicChange;
  sel.onblur = closeMicPicker;
}
function toggleConversation() {
  conversation = !conversation;
  try { localStorage.setItem(CONV_KEY, conversation ? "1" : "0"); } catch {}
  if (recording) {
    setState("listening"); // the turn detector keeps running; it only ACTS when conversation is on // relabel the button (I'm done / Send my answer)
  } else if (conversation && sessionId && !done && document.body.dataset.state === "idle") {
    startRecording(); // switching on at "your turn" → just start listening
  }
  renderMicInfo();
  ensureSpeechVad();
}
// Turned on only after the note was on screen; off stops it at once. A turn under way keeps its waiting time.
// `byUser` false: another tab turned it off, or the recognizer keeps failing; nothing is stored and focus stays where it is.
function setCaption(on, byUser = true) {
  liveCaption = on;
  captionFails = 0;
  if (byUser) try { localStorage.setItem(CAPTION_KEY, on ? "1" : "0"); } catch {}
  if (!on) { stopDraft(); lastDraft = draftAccum = ""; if (recording) $("interim").textContent = ""; }
  if (sayLine && currentPhase === "Repeat") renderSayLine(sayLine);
  if (on && recording) startDraft();
  renderMicInfo();
  if (byUser) $("capbtn").focus();
}
// Off in one tab is off in every open one. On isn't followed: each page that was off stays off until asked or reloaded.
addEventListener("storage", (e) => { if ((e.key === CAPTION_KEY || e.key === null) && e.newValue !== "1" && liveCaption) setCaption(false, false); });
function closeMicPicker() {
  const sel = $("micsel");
  if (sel) sel.hidden = true;
  const btn = $("micbtn");
  if (btn) btn.hidden = false;
}
async function openMicPicker() {
  const sel = $("micsel");
  const devs = await meter.listDevices();
  if (!devs.length) return;
  sel.innerHTML = "";
  devs.forEach((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId;
    o.textContent = d.label || `Microphone ${i + 1}`;
    if (d.deviceId === meter.deviceId) o.selected = true;
    sel.appendChild(o);
  });
  $("micbtn").hidden = true;
  sel.hidden = false;
  sel.focus();
}
async function onMicChange() {
  const id = $("micsel").value;
  try {
    await meter.switchDevice(id);
    localStorage.setItem(MIC_PREF_KEY, id);
    if (speechVad) { try { await speechVad.destroy(); } catch {} speechVad = null; signal = "energy"; ensureSpeechVad(); } // follow the new mic
    $("hint").textContent = "";
  } catch (e) {
    $("hint").innerHTML = `<span class="err">切换麦克风失败 —— ${esc(e.message)}，换一个设备试试。</span>`;
  }
  renderMicInfo();
}

// ---- Live draft (browser Web Speech), approximate, display-only ----
function stopDraft() { draftRun++; draftStt.stop(); }
function startDraft() {
  if (!captionOn()) return;
  const run = ++draftRun;
  draftStt.start({
    onInterim: (t) => {
      if (!recording || run !== draftRun) return;
      captionFails = 0;
      // Show everything heard so far this turn: finalized text from prior restarts
      // + the current recognizer's running text. (Web Speech resets finalText on each
      // restart, so without this the caption collapses to just the latest fragment.)
      lastDraft = (draftAccum ? draftAccum + " " : "") + t;
      resetNudge();
      if (currentPhase === "Repeat") {
        // On the shadow step the read-to-here HIGHLIGHT is the "I hear you" signal —
        // don't also show the accent-mangled draft underneath (it's noisy and reads
        // like the user got it wrong when they didn't). Draft still drives the lighting.
        lightShadow(lastDraft);
      } else {
        $("interim").textContent = lastDraft.trim(); // producing steps: show your words back
      }
    },
    onFinal: (f) => { if (f && run === draftRun) draftAccum = (draftAccum ? draftAccum + " " : "") + f; },
    onEnd: () => { // keep the draft flowing across pauses; after an error wait a little, after three in a row give up and say so
      if (!recording || run !== draftRun) return;
      if (!captionFails) return startDraft();
      if (captionFails < 3) { setTimeout(() => { if (recording && run === draftRun) startDraft(); }, 500 * captionFails); return; }
      setCaption(false, false);
      $("hint").textContent = "实时字幕现在用不了，已先关掉。录音和转写不受影响。";
    },
    onError: (e) => { if (run === draftRun && e !== "no-speech" && e !== "aborted") captionFails++; },
  });
}

// ---- Manual turn capture ----
function startRecording() {
  if (!meter.stream || recording) return;
  recording = true;
  lastDraft = "";
  draftAccum = "";
  // Fresh take: un-light the Repeat line so it lights again as they speak.
  if (shadowWords.length) { shadowLit = 0; shadowWords.forEach((el) => el.classList.remove("lit")); }
  meter.resetPeak();
  setState("listening");
  $("hint").textContent = echoDetected && conversation ? ECHO_NOTE : "";
  $("interim").textContent = "";
  recorder = new AudioRecorder(meter.stream);
  recorder.start();
  turnDet = createTurnDetector(turnOpts()); // shadow-only in button mode
  vadTrace = [];
  vadWouldEndAt = null;
  levelLow = null;
  turnStartT = performance.now();
  startDraft();
  resetNudge();
  // Live mic-check: if no audio energy after a few seconds, warn (don't wait for Send).
  const start = Date.now();
  clearInterval(warnTimer);
  warnTimer = setInterval(() => {
    if (!recording) return;
    if (Date.now() - start > 3000 && meter.peak < VAD_MIN)
      $("hint").innerHTML = `<span class="err">听不到你的麦克风 —— 检查一下输入设备（${esc(meter.deviceLabel)}）。</span>`;
  }, 500);
}

// Is someone talking right now? Only for 「还在吗」. Not the turn detector: in button mode it stops at its first "end".
// The speech model answers directly; without it (button mode) talking shows as loudness well above the last seconds' low,
// while a steady hum, however loud, soon becomes the low itself. Called ~10 times a second.
let levelLow = null;
function soundsLikeTalking(level) {
  if (signal === "ml") return level >= 0.5;
  levelLow = levelLow == null || level < levelLow ? level : levelLow + (level - levelLow) * 0.03;
  return level - levelLow >= TURN_DEFAULTS.margin;
}
function resetNudge() {
  clearTimeout(nudgeTimer);
  // Long inactivity only — a gentle nudge, NEVER an auto-submit.
  nudgeTimer = setTimeout(() => {
    if (recording) $("hint").textContent = conversation
      ? "还在吗？慢慢来 —— 我在听。"
      : "还在吗？慢慢来 —— 准备好了点「说完了」。";
  }, 20000);
}

async function sendAnswer(reason = "manual") {
  if (!recording) return;
  recording = false;
  if (turnDet) learnFromTurn(turnDet.state); // manual "I'm done" still teaches the pause habit
  turnDet = null;
  logTurn(reason);
  clearTimeout(nudgeTimer);
  clearInterval(warnTimer);
  stopDraft();
  const heardEnergy = meter.peak; // captured before we reset
  setState("processing");
  const blob = recorder ? await recorder.stop() : null;
  recorder = null;

  // VOICE-ACTIVITY GATE: if the mic never picked up real speech energy, DO NOT send
  // to STT (it would hallucinate from the bias prompt and we'd store it as the user).
  if (heardEnergy < VAD_MIN || !blob || blob.size < 1200) {
    $("interim").textContent = "";
    $("hint").innerHTML = `<span class="err">没听到你的声音 —— 检查一下输入设备（${esc(meter.deviceLabel)}），然后点「开始说」再试一次。</span>`;
    setState("idle");
    return;
  }
  try {
    const r = await fetch(`/api/stt?session=${encodeURIComponent(sessionId)}`, {
      method: "POST",
      signal: AbortSignal.timeout(40000),
      headers: { "content-type": blob.type || "audio/webm" },
      body: blob,
    });
    const j = await r.json();
    if (j.error) {
      $("hint").innerHTML = `<span class="err">${j.fallback ? "语音识别暂时不可用 —— 可以用「打字」。" : esc(j.error)}</span>`;
      $("typing").classList.add("show");
      setState("idle");
      return;
    }
    const text = j.raw_transcript || "";
    // ANTI-HALLUCINATION: the VOICE-ACTIVITY GATE above already proved the mic captured
    // real speech energy (near-silence — where cloud STT would parrot the bias prompt —
    // is < VAD_MIN and never reaches here). Browser Web Speech is unreliable and often
    // yields NO draft even for clear speech, so an empty draft must NOT veto a valid
    // cloud transcript (Codex F1: that silently ate real answers). Draft is display-only.
    $("interim").textContent = text; // same area settles into the final text — no label
    await submitTurn(text, "voice");
  } catch (e) {
    $("hint").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    setState("idle");
  }
}

async function submitTurn(raw, modality, selfFlag = false) {
  setState("processing");
  try {
    const r = await fetch("/api/session/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, raw, modality, selfFlag }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    done = j.done;
    // Optional reference panel — plain English, only the rows that actually carry info.
    // Purpose: catch a mishear, see any term fix, and where the topic lives in your code.
    const corr = (j.corrections || []).map((c) => `${c.raw} → ${c.normalized}`).join(", ");
    const lines = [`What you said:  ${j.raw}`];
    if (j.normalized && j.normalized !== j.raw) lines.push(`Cleaned up to:  ${j.normalized}`);
    if (corr) lines.push(`Term fixes:     ${corr}`);
    if ((j.view?.source_refs || []).length) lines.push(`From your code:  ${j.view.source_refs.join(", ")}`);
    $("detailsBody").textContent = lines.join("\n");
    $("details").hidden = false; // reveal the reference panel only once there's content
    // Clear the previous turn's transcript so it never bleeds into the next step.
    $("interim").textContent = "";
    applyView(j.view);
    $("textInput").value = "";
    if (done) { showRecap(j.agent); endSession(j.agent); return; } // recap is READ-optional
    showCoach(j.agent);
    await coachSpeaks(j.agent); // button mode: wait for the user to START the next turn
  } catch (e) {
    $("hint").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    setState("idle");
  }
}

// The recap is for READING, not for sitting through a long linear TTS — scanning the
// best-take / said→better pairs / gaps beats listening. So show it complete and SILENT;
// reading aloud is OPT-IN (a play button), and it never starts on its own.
let recapLines = [];
function endSession(lines) {
  clearInterval(warnTimer);
  clearTimeout(nudgeTimer);
  $("interim").textContent = "";
  recapLines = lines;
  if (EMBED && parent !== window) parent.postMessage({ type: "practice:done", topic: currentTopic, recap: lines.join("\n") }, location.origin);
  document.body.dataset.state = "idle"; // calm idle line — not "the coach is talking at you"
  meter.setActive(false);
  $("stateLabel").textContent = "总结好了";
  // Back to the Speaking Map (reload re-reads /api/map so this topic's dot is updated).
  $("hint").innerHTML = '总结在屏幕上，慢慢看。  <button class="help" id="again">练另一个话题 →</button>';
  $("again") && ($("again").onclick = () => location.reload());
  $("type") && ($("type").style.display = "none");
  $("help") && ($("help").style.display = "none");
  const btn = $("primaryBtn");
  if (btn) { btn.style.display = ""; btn.disabled = false; btn.textContent = "▶ 朗读总结"; btn.onclick = startReading; }
}

function startReading() {
  document.body.dataset.state = "speaking";
  $("stateLabel").textContent = "朗读中…";
  const btn = $("primaryBtn");
  if (btn) { btn.textContent = "■ 停止朗读"; btn.onclick = stopReading; }
  tts.speakAll(recapLines).then(() => { if (document.body.dataset.state === "speaking") stopReading(); });
}

function stopReading() {
  tts.cancel();
  document.body.dataset.state = "idle";
  meter.setActive(false);
  $("stateLabel").textContent = "总结好了";
  const btn = $("primaryBtn");
  if (btn) { btn.textContent = "▶ 朗读总结"; btn.onclick = startReading; } // can replay
}

// ---- Speaking Map (pick a topic — orientation, then fall into speaking) ----
let suggestedTopic = "product-overview";
// Embedded in the assistant scene (?embed=1&topic=…): no app chrome; the result goes back to the assistant.
const EMBED = new URLSearchParams(location.search).has("embed");
const WANT_TOPIC = new URLSearchParams(location.search).get("topic") || "";
if (EMBED) document.body.dataset.embed = "1";
const groundedTopics = new Set();
const TOPIC_STATE = {
  "can-say-unassisted": { cls: "s-can", word: "能自己讲" },
  "practiced-with-help": { cls: "s-help", word: "需要提示" },
  "not-started": { cls: "s-new", word: "还没练" },
};
const prettyTopic = (t) => String(t).replace(/-/g, " ");
async function loadMap() {
  try {
    const [mr, jr, fr] = await Promise.all([fetch("/api/map"), fetch("/api/journal"), fetch("/api/freshness")]);
    const j = await mr.json();
    if (!j.topics || !j.topics.length) { document.body.dataset.view = "session"; return; }
    const journal = await jr.json().catch(() => ({ topics: [], weaknesses: [], revisit: [] }));
    const fresh = await fr.json().catch(() => ({ stale: false }));
    const trendBy = Object.fromEntries((journal.topics || []).map((t) => [t.topic, t.trend]));
    // The Journal's spaced-repetition pick (most-due) wins over the Map's dumb suggestNext.
    suggestedTopic = (WANT_TOPIC && j.topics.some((t) => t.topic === WANT_TOPIC) && WANT_TOPIC) || journal.revisit?.[0]?.topic || j.suggested || j.topics[0].topic;
    const todayNudge = journal.revisit?.[0]?.topic === suggestedTopic ? journal.revisit?.[0]?.nudge || "" : "";
    j.topics.forEach((t) => t.grounded && groundedTopics.add(t.topic));
    renderMap(j.topics, suggestedTopic, trendBy, todayNudge);
    renderJournalNote(journal);
    renderFreshness(fresh);
    $("begin").textContent = `开始 —— ${prettyTopic(suggestedTopic)}`;
  } catch {
    document.body.dataset.view = "session"; // map/journal unavailable → fall back to the cockpit
  }
}
// One calm line: what RECURS (precise milestone weaknesses) or, failing that, a win.
function renderJournalNote(journal) {
  const el = $("journalNote");
  if (!el) return;
  const weak = (journal.weaknesses || []).slice(0, 2).map((w) => prettyTopic(w.label));
  const improving = (journal.topics || []).filter((t) => t.trend === "improving").map((t) => prettyTopic(t.topic));
  if (weak.length) el.innerHTML = `反复卡住的：<b>${weak.map(esc).join("</b>、<b>")}</b> —— 今天把它们解决。`;
  else if (improving.length) el.innerHTML = `你在 <b>${esc(improving[0])}</b> 上有进步 —— 继续。`;
  else el.innerHTML = "";
}
// M3.3: when the code has moved since we indexed it, offer a one-tap refresh (re-grounds
// changed topics, surfaces new ones, preserves your confirmations). Quiet when up to date.
function renderFreshness(fresh) {
  const el = $("freshness");
  if (!el) return;
  if (!fresh || !fresh.stale) { el.innerHTML = ""; return; }
  el.innerHTML = `<button id="refreshBtn">↻ 你的代码有更新 —— 刷新话题</button>`;
  $("refreshBtn").onclick = async () => {
    $("refreshBtn").textContent = "↻ 正在重新读取你的代码…";
    $("refreshBtn").disabled = true;
    try { await fetch("/api/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); } catch {}
    location.reload(); // re-read map/journal/freshness with the fresh grounding
  };
}
function renderMap(topics, suggested, trendBy = {}, todayNudge = "") {
  const el = $("map");
  el.hidden = false;
  el.innerHTML = "";
  for (const t of topics) {
    const meta = TOPIC_STATE[t.state] || TOPIC_STATE["not-started"];
    const isToday = t.topic === suggested;
    const trend = trendBy[t.topic] === "improving" ? `<span class="mtrend">↑ 有进步</span>` : "";
    // On today's pick, the ambient nudge ("why now") replaces the bare state word.
    const stateText = isToday ? `今天 · ${todayNudge || meta.word}` : meta.word;
    const btn = document.createElement("button");
    btn.className = `mtopic ${meta.cls}${isToday ? " today" : ""}`;
    btn.innerHTML =
      `<span class="mdot"></span><span class="mname">${esc(prettyTopic(t.topic))}</span>` +
      `<span class="mstate">${esc(stateText)}</span>${trend}`;
    btn.onclick = () => begin(t.topic);
    el.appendChild(btn);
  }
  // The confirm/correct pass ("核对项目说法") now lives under 设置 → 高级; the wiki is in the shared nav.
}

let currentTopic = "";
async function begin(topic) {
  const pick = typeof topic === "string" && topic ? topic : suggestedTopic;
  currentTopic = pick;
  $("begin").disabled = true;
  // Flip to the cockpit IMMEDIATELY so a pick gives instant feedback (the map no longer
  // lingers looking unresponsive); show a clear preparing state while the server works.
  document.body.dataset.view = "session";
  document.body.dataset.state = "processing";
  $("stateLabel").textContent = "准备中…";
  $("coach").textContent = groundedTopics.has(pick)
    ? "正在准备…"
    : "第一次练这个话题 —— 正在读你的代码来准备（大约一分钟）…";
  $("onboarding").style.display = "none";
  $("hint").textContent = "";
  // Use the remembered device if any; if it's gone (exact constraint fails), fall back.
  const savedMic = localStorage.getItem(MIC_PREF_KEY) || undefined;
  let ok = await meter.init(savedMic); // unlocks mic + audio (user gesture)
  if (!ok && savedMic) ok = await meter.init(); // saved device unavailable → default
  renderMicInfo();
  ensureSpeechVad(); // conversation mode: load the speech model while the session is prepared
  try {
    const r = await fetch("/api/session/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: pick }) });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    sessionId = j.sessionId;
    done = j.done;
    // Primary mic action, then two balanced text links on one row, then a single
    // centered hint below (keeps the row symmetrical — the hint no longer lopsides it).
    $("controls").innerHTML =
      '<button class="primary" id="primaryBtn">开始说</button>' +
      '<div class="secondary"><button id="type">打字</button>' +
      '<div class="helpwrap"><button class="help" id="help">帮我说这句</button></div></div>' +
      '<div class="helplabel">不知道怎么说？点「帮我说这句」。</div>';
    $("primaryBtn").onclick = () => (recording ? sendAnswer() : startRecording());
    $("type").onclick = () => $("typing").classList.toggle("show");
    $("help").onclick = () => { if (recording) { recording = false; clearTimeout(nudgeTimer); clearInterval(warnTimer); stopDraft(); recorder && recorder.stop(); } submitTurn("", "text", true); };
    $("hint").textContent = "";
    applyView(j.view);
    // Onboarding already explained how this works — on screen show ONLY the actionable
    // step (the line to read), not the spoken welcome intro. TTS still speaks both.
    showCoach([j.agent[j.agent.length - 1]]);
    await coachSpeaks(j.agent);
  } catch (e) {
    $("hint").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    const b = $("begin"); if (b) b.disabled = false; // #begin may already be replaced by the session controls
    $("onboarding").style.display = "";
    document.body.dataset.view = "map"; // back to the map to pick again
    document.body.dataset.state = "idle";
  }
}

$("begin").onclick = () => begin(suggestedTopic);
$("sendText").onclick = () => {
  const v = $("textInput").value.trim();
  if (v) { if (recording) { recording = false; clearTimeout(nudgeTimer); stopDraft(); } submitTurn(v, "text"); }
};
$("textInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) $("sendText").click(); });
renderSteps("Listen");
loadMap(); // show the Speaking Map so the user picks a topic before starting
