import { BrowserTtsProvider, CloudTtsProvider, AudioRecorder, RollingRecorder, MicMeter } from "/voice.js";
import { createTurnDetector, createBargeInDetector, isStopOnly, BARGE_END_QUIET_MS } from "/turnDetector.js";
import { SILENCE, silenceStep, loadLines, pickLine, playLine } from "/silence.js";
import { startSpeechVad } from "/speechVad.js";
import { createClock, estimateMs } from "/caption.js";
import { safeHref, renderMarkdown } from "/md.js";
import { VoiceTiming } from "/voiceTiming.js";
import { StreamSpeaker } from "/wp1cStreamSpeech.js";
import { noteUse } from "/presence.js";
import { publishTalkState, startTalkBeacon, TALK_KEEPS } from "/nav.js";
import { taskNeedsYou, relayNeedsYou, billingConfirm, takeoverPost } from "/agentViews.js";
import { CARD_KINDS, cardSummary, dayZh, localPhrase, weekday, weekRangeZh } from "/toolCards.js";

// The assistant cockpit (M4, design A · 精密仪器). A hands-free conversation loop:
//   listen (speech model ends the turn) → cloud STT → /api/assistant/turn → maybe bring a
//   wiki page on screen (the core docks) → speak the reply (talk over it to interrupt) → listen.
// "我说完了" and the text box are always-available fallbacks.

const $ = (id) => document.getElementById(id);
const tts = new CloudTtsProvider(new BrowserTtsProvider());
let lastStream = null; // debug only (?debug): the numbers of the last speak-while-writing turn (15 §6 step 4)
let streamNow = null; // 15 §3: the speak-while-writing turn being read now (its own player; tts.cancel() doesn't reach it)
function cancelSpeech() { tts.cancel(); streamNow?.spk?.cancel(); }
// Numbers only, so a real headset's behaviour can be read afterwards (core/voiceDiag.ts); a failed send changes nothing.
let bargeDiag = {};
const micSettings = () => { try { const s = meter.stream?.getAudioTracks()[0]?.getSettings() ?? {}; return { micSampleRate: s.sampleRate, micEchoCancellation: s.echoCancellation, micNoiseSuppression: s.noiseSuppression, micAutoGain: s.autoGainControl }; } catch { return {}; } };
const voiceTiming = new VoiceTiming({ onRow: (row) => {
  const { fetches, ...rest } = row;
  fetch("/api/voice-diag", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...rest, ...micSettings(), ...bargeDiag }) }).catch(() => {});
  bargeDiag = {};
} });
// No browser speech recognition on this page (67, author 12-17 1a): it would hand the sound to the browser's vendor.
// 59 §6.3 (author 12-08, option a): cloud STT hears Chinese AND English in every reply mode, with no Chinese hint
// (zh + the hint translated an English sentence into Chinese — experiment 2026-12-08-say-2b-stt)
const STT_URL = "/api/stt?lang=zh,en";
// docs/gohan/59 §5.1 (2a): the reply language — a small label bottom left, and the system voice's language when it is 英文.
// Changed only by the author's words (the model's set_reply_language); speech recognition stays Chinese (2b decides).
const REPLY_LANG_LABEL = { follow: "跟着我", zh: "中文", en: "英文" };
function showReplyLang(mode) {
  if (!Object.hasOwn(REPLY_LANG_LABEL, mode)) return;
  $("replyLang").textContent = `回复：${REPLY_LANG_LABEL[mode]}`;
  $("replyLang").dataset.mode = mode;
  tts.fallback.lang = mode === "en" ? "en-US" : "";
}
// 59 §7 (2c): 「英文陪练中」 next to the label while English chat practice is on (per conversation, from the server)
// Its replies are English, so (as in 英文) the system voice is en-US while it is on; the cloud voice
// learns it from the session sent with every /api/tts request (the server looks practice up; the page never names a language).
function showChatPractice(on) {
  $("chatPractice").hidden = !on;
  const en = on || $("replyLang").dataset.mode === "en";
  tts.fallback.lang = en ? "en-US" : "";
}
const meter = new MicMeter($("meterCanvas"));
// the SERVER issues the session (M5-P0); kept per tab (sessionStorage), so two tabs are two sessions
let sessionId = (() => { try { return sessionStorage.getItem("sp_session") || ""; } catch { return ""; } })();
const ttsExtra = () => (sessionId ? { session: sessionId } : {}); // 59 §7 (2c)
tts.extra = ttsExtra;
const loadReplyLang = () => fetch(`/api/reply-language${sessionId ? `?session=${encodeURIComponent(sessionId)}` : ""}`).then((r) => (r.ok ? r.json() : null)).then((j) => { if (!j) return; showReplyLang(j.mode); showChatPractice(j.chatPractice === true); }).catch(() => {});
loadReplyLang();
let turnCtrl = null; // the in-flight /api/assistant/turn request (Esc / Stop abort it)
const VAD_MIN = 0.06;
const MIC_PREF_KEY = "sp_mic_device_id";

let state = "idle";
let recording = false;
let recorder = null;
let turnDet = null;
let bargeDet = null;
let signal = "energy"; // "ml" once the Silero speech model is running
let speechVad = null; // bound to one stream, so it goes when the microphone is released
let micOff = false; // the device was given back; 继续说 opens it again
let roomFloor = null;
let userPauseMs = 0;
let lastAsk = "";
let micTried = false; // 0.6(a): only after 开始对话 asked for the microphone can it be "missing"
let practiceMode = false; // practice runs its own voice loop in the scene — the assistant stops listening
let practiceTopic = "";
let turnSeq = 0; // a newer turn (e.g. typed while the assistant talks) supersedes an older one

// ---- the core: static ticks + a live voice-driven waveform ----
const NS = "http://www.w3.org/2000/svg";
for (let i = 0; i < 60; i++) {
  const a = (i / 60) * Math.PI * 2, long = i % 5 === 0, r1 = long ? 78 : 84;
  const l = document.createElementNS(NS, "line");
  l.setAttribute("x1", 100 + Math.cos(a) * r1); l.setAttribute("y1", 100 + Math.sin(a) * r1);
  l.setAttribute("x2", 100 + Math.cos(a) * 90); l.setAttribute("y2", 100 + Math.sin(a) * 90);
  l.setAttribute("stroke", "var(--work)"); l.setAttribute("stroke-opacity", long ? ".75" : ".28");
  $("ticks").appendChild(l);
}
const BARS = 20;
const SHAPE = [.3, .45, .6, .8, .55, .9, 1, .7, .5, .65, .95, 1, .75, .5, .4, .7, .85, .55, .4, .3];
const bars = [];
for (let i = 0; i < BARS; i++) {
  const r = document.createElementNS(NS, "rect");
  r.setAttribute("x", (75.5 + i * 2.6).toFixed(1)); r.setAttribute("width", "2.4"); r.setAttribute("rx", "1.2"); r.setAttribute("fill", "var(--work)");
  $("wave").appendChild(r);
  bars.push({ el: r, h: 4 });
}
let wavePhase = 0;
function drawWave(level) {
  // listening: the bars ARE your voice; speaking: a gentle synthetic motion
  wavePhase += 0.12;
  bars.forEach((b, i) => {
    const target = state === "listening"
      ? 4 + Math.min(1, level * 1.4) * 40 * SHAPE[i]
      : state === "speaking" ? 6 + (Math.sin(wavePhase + i * 0.6) * 0.5 + 0.5) * 22 * SHAPE[i] : 4;
    b.h += (target - b.h) * 0.35;
    b.el.setAttribute("height", b.h.toFixed(1));
    b.el.setAttribute("y", (100 - b.h / 2).toFixed(1));
  });
}
(function animate() { drawWave(meter.voiceLevel || 0); requestAnimationFrame(animate); })();

// ---- state + captions ----
const LABEL = { idle: "● 待命", listening: "● LISTENING · 正在听", thinking: "● THINKING · 正在想", speaking: "● SPEAKING · 正在说" };
function setState(s) {
  state = s;
  publishTalkState(s);
  if (s === "thinking" || s === "speaking") noteUse();
  document.body.dataset.state = s;
  $("stateLabel").textContent = LABEL[s];
  meter.setActive(s === "listening");
  $("doneBtn").hidden = s !== "listening";
  $("stopBtn").hidden = !(s === "thinking" || s === "speaking");
  requestAnimationFrame(placeHint);
}
const esc = (s) => String(s).replace(/[&<>]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m]));
const sizeClass = (t) => (t.length > 140 ? "l" : t.length > 60 ? "m" : "");
let lastReply = "";
let replyTo = ""; // what the author just said, kept above the reply so the two can be compared
/** The largest size at which the words fit the space left (a line cut in half looked broken, 2026-11-09); the smallest fades and scrolls. */
function fitCaption(text, extra = "") {
  const el = $("cText"), sizes = ["", "m", "l"];
  el.textContent = text;
  for (const size of sizes.slice(sizes.indexOf(sizeClass(text)))) {
    el.className = [extra, size].filter(Boolean).join(" ");
    if (el.scrollHeight <= el.clientHeight + 1) break;
  }
  return el.className;
}
function center(label, text, { dim = false, caret = false } = {}) {
  $("cLabel").textContent = label;
  // while you talk, the assistant's last line stays readable above (it used to vanish instantly)
  const prev = $("cPrev");
  prev.textContent = label.startsWith("你") && lastReply ? `助理：${lastReply}` : "";
  prev.classList.toggle("long", prev.textContent.length > 60);
  prev.scrollTop = prev.scrollHeight; // the end is where the voice stopped; the rest scrolls back
  fitCaption(text, dim ? "dim" : ""); // after the line above is set: it decides the room left
  $("cText").innerHTML = esc(text) + (caret ? '<span class="caret"></span>' : "");
}
function hint(html) { $("hint").innerHTML = html; placeHint(); }
// PLAN_IMPROVE 0.6(c) — ONE stacking rule for what needs the author. Bottom-up above the controls (whose height changes:
// the phone row wraps): hint → permission card → action cards. With content docked on a wider screen (> 600 px) the cards
// are the panel's bounded, scrollable footer instead (the content scrolls above them — the panel's last line can be
// scrolled into view). On a phone they are a sheet ABOVE the controls and below the header: 停止, the text field, the
// held send's 撤回 (it sorts first) and the undo toast stay reachable.
function placeHint() { layoutStack(); }
function layoutStack() {
  const cards = $("cards"), permit = $("permit"), panel = $("panel"), hintEl = $("hint");
  const ctl = $("controls").getBoundingClientRect();
  if (!ctl.height) return;
  const H = innerHeight, W = innerWidth;
  const top = Math.round((document.querySelector("header")?.getBoundingClientRect().bottom ?? 56) + 8);
  let base = Math.round(H - ctl.top + 10);
  hintEl.style.bottom = `${base}px`;
  const hintTop = hintEl.textContent.trim() ? H - Math.round(hintEl.getBoundingClientRect().top) : 0; // from the bottom
  if (hintTop) base = hintTop + 6;
  const permitOpen = permit.classList.contains("open");
  const footer = document.body.dataset.docked === "1" && W > 600 && !panel.classList.contains("practice") && cards.children.length > 0;
  if (footer) {
    const cs = getComputedStyle(panel);
    const L = parseFloat(cs.left), R = parseFloat(cs.right), B = parseFloat(cs.bottom), T = parseFloat(cs.top);
    cards.classList.add("infooter");
    const fb = Math.max(B + 1, hintTop ? hintTop + 6 : 0); // the hint line (an error's 「去连接」) is never under the cards
    Object.assign(cards.style, { left: `${L + 1}px`, right: `${R + 1}px`, width: "auto", transform: "none", bottom: `${fb}px`, maxHeight: `${Math.round((H - T - B) * 0.55)}px` });
    const ch = Math.round(cards.getBoundingClientRect().height);
    panel.style.paddingBottom = `${fb - B + ch + 28}px`;
    Object.assign(permit.style, { bottom: `${fb + ch + 10}px`, maxHeight: `${Math.max(120, Math.round((H - T - B) * 0.4))}px`, overflowY: "auto" });
  } else {
    cards.classList.remove("infooter");
    panel.style.paddingBottom = "";
    // short screens (a phone with the keyboard open): the permission card and the cards SHARE the space, each scrolls
    const avail = H - base - top;
    if (permitOpen) {
      Object.assign(permit.style, { bottom: `${base}px`, maxHeight: `${Math.max(120, Math.round(cards.children.length ? avail * 0.55 : avail))}px`, overflowY: "auto" });
      base += Math.round(permit.getBoundingClientRect().height) + 8;
    } else Object.assign(permit.style, { bottom: "", maxHeight: "", overflowY: "" });
    Object.assign(cards.style, { left: "", right: "", width: "", transform: "", bottom: `${base}px`, maxHeight: `${Math.max(90, H - base - top)}px` });
  }
}
addEventListener("resize", layoutStack);
window.visualViewport?.addEventListener("resize", layoutStack); // the phone keyboard
try {
  new ResizeObserver(layoutStack).observe(document.getElementById("cards"));
  new MutationObserver(layoutStack).observe(document.getElementById("cards"), { childList: true });
  new MutationObserver(layoutStack).observe(document.body, { attributes: true, attributeFilter: ["data-docked"] });
  new MutationObserver(layoutStack).observe(document.getElementById("permit"), { attributes: true, attributeFilter: ["class"] });
  new MutationObserver(layoutStack).observe(document.getElementById("panel"), { attributes: true, attributeFilter: ["class"] });
} catch {}

// V2a (PLAN_DESIGN_v2 §7, author 2026-10-30: 「逐字 · 跟着声音」): the reply appears character by
// character, PACED BY THE VOICE — nothing before the sound starts, then as far as the voice has got
// (audio currentTime/duration; the browser voice or no audio after 2 s → an estimate). Barge-in,
// Esc, Stop, talking over it or a typed turn → the caption stays where the voice stopped (the author, 2026-11-06: the rest
// appearing at once reads as a sudden wall of text nobody heard); a newer reply stops the old one (a token).
let cap = null;
const capDebug = { fast: false };
function typeOut(text, where, voidedHtml = "") {
  cap?.stop();
  lastReply = text;
  const chars = [...text];
  const clock = createClock({ estimate: estimateMs(text) });
  const t0 = performance.now();
  const my = { stopped: false, n: -1, clock };
  const asked = replyTo ? `你：${replyTo}` : "";
  replyTo = "";
  let fitted = null;
  const showAsked = () => { const p = $("cPrev"); if (p.textContent !== asked) { p.textContent = asked; p.classList.toggle("long", asked.length > 60); } };
  // paint into whichever caption is visible NOW (Esc/Back may undock mid-reply — review #4)
  const target = () => (where === "side" && (document.body.dataset.docked === "1" || performance.now() - t0 < 400) ? "side" : "center");
  const paint = (n, done, cut = false) => {
    const html = voidedHtml + esc(chars.slice(0, n).join("")) + (cut ? "…" : done ? "" : '<span class="caret"></span>');
    if (target() === "side") { const el = $("sText"); el.className = text.length > 90 ? "l" : ""; el.innerHTML = html; el.dataset.caption = done ? "done" : "revealing"; el.scrollTop = el.scrollHeight; }
    else { $("cLabel").textContent = "助理"; showAsked(); fitted ??= fitCaption(text); $("cText").className = fitted; $("cText").innerHTML = html; $("cText").dataset.caption = done ? "done" : "revealing"; }
  };
  const loop = () => {
    if (my.stopped) return;
    if (capDebug.fast && !clock.started) clock.start();
    if (clock.started) {
      const n = Math.min(chars.length, Math.floor(clock.progress() * chars.length) + 1);
      if (n !== my.n) { my.n = n; paint(n, false); }
      if (n >= chars.length && !my.audio) return my.finish(); // estimate-only (no sound): done when it reaches the end
    }
    my.raf = requestAnimationFrame(loop);
  };
  my.onAudio = (a) => { if (my.stopped) return; if (a) { my.audio = a; clock.attachAudio(a); } else clock.start(); };
  my.fallback = setTimeout(() => clock.start(), 2000); // slow/failed TTS: text never waits on audio forever
  my.stop = () => { my.stopped = true; cancelAnimationFrame(my.raf); clearTimeout(my.fallback); };
  my.finish = () => { if (my.stopped && my.done) return; my.stop(); my.done = true; paint(chars.length, true); $("srReply").textContent = text; };
  my.freeze = () => {
    if (my.stopped && my.done) return;
    if (my.n <= 0) return my.finish(); // nothing heard yet: show it rather than lose it
    my.stop(); my.done = true;
    lastReply = chars.slice(0, my.n).join("") + "…"; // everything said so far stays readable above the next turn, up to where the voice stopped
    paint(my.n, true, true);
    $("srReply").textContent = text;
  };
  if (target() === "side") { $("sText").innerHTML = ""; $("sText").dataset.caption = "revealing"; }
  else { $("cLabel").textContent = "助理"; showAsked(); $("cText").innerHTML = ""; $("cText").dataset.caption = "revealing"; }
  cap = my;
  my.raf = requestAnimationFrame(loop);
  return my;
}
tts.onAudio = tts.fallback.onAudio = (a) => cap?.onAudio(a);

// 15 §3 「字幕」: a caption that grows with the sentences of a speak-while-writing turn. Progress comes from the speaker,
// segment by segment (finished segments in full, the current one by its own playing time), never from one total estimate.
function typeStream(spk, where) {
  cap?.stop();
  const t0 = performance.now();
  const my = { stopped: false, n: -1, stream: true, askedText: replyTo };
  const asked = replyTo ? `你：${replyTo}` : "";
  replyTo = "";
  const showAsked = () => { const p = $("cPrev"); if (p.textContent !== asked) { p.textContent = asked; p.classList.toggle("long", asked.length > 60); } };
  const target = () => (where === "side" && (document.body.dataset.docked === "1" || performance.now() - t0 < 400) ? "side" : "center");
  const paint = (n, done, cut = false) => {
    const text = spk.text, chars = [...text];
    const html = esc(chars.slice(0, n).join("")) + (cut ? "…" : done ? "" : '<span class="caret"></span>');
    if (target() === "side") { const el = $("sText"); el.className = text.length > 90 ? "l" : ""; el.innerHTML = html; el.dataset.caption = done ? "done" : "revealing"; el.scrollTop = el.scrollHeight; }
    else { $("cLabel").textContent = "助理"; showAsked(); $("cText").className = fitCaption(text); $("cText").innerHTML = html; $("cText").dataset.caption = done ? "done" : "revealing"; }
  };
  const loop = () => {
    if (my.stopped) return;
    const n = Math.min([...spk.text].length, spk.spokenChars());
    if (n !== my.n) { my.n = n; paint(n, false); }
    my.raf = requestAnimationFrame(loop);
  };
  my.onAudio = () => {};
  my.stop = () => { my.stopped = true; cancelAnimationFrame(my.raf); };
  my.finish = () => { if (my.stopped && my.done) return; my.stop(); my.done = true; lastReply = spk.text; paint([...spk.text].length, true); $("srReply").textContent = spk.text; };
  my.freeze = () => {
    if (my.stopped && my.done) return;
    if (my.n <= 0) return my.finish();
    my.stop(); my.done = true;
    lastReply = [...spk.text].slice(0, my.n).join("") + "…";
    paint(my.n, true, true);
    $("srReply").textContent = spk.text;
  };
  /** 15 §8 item 5: what was said is void (a refusal came after it) — shown struck through, before the reply that replaces it */
  my.voidedHtml = () => `<del class="voided">${esc(spk.text.trim())}</del> `; // all of it went to be read: some may have been heard
  if (target() === "side") { $("sText").innerHTML = ""; $("sText").dataset.caption = "revealing"; }
  else { $("cLabel").textContent = "助理"; showAsked(); $("cText").innerHTML = ""; $("cText").dataset.caption = "revealing"; }
  cap = my;
  my.raf = requestAnimationFrame(loop);
  return my;
}

// ---- content on screen: dock the core, bring the page in ----
const fmtDate = (d) => String(d).replace(/-/g, ".");
function showPage(pg) {
  $("panel").className = ""; practiceMode = false;
  const about = pg.slug === "about"; // PLAN_IMPROVE 0.5: the synthetic 「关于我」 page (confirmed items only)
  const entries = (pg.timeline || []).filter((e) => !e.deleted).slice(0, about ? 20 : 6);
  const sources = new Set(entries.flatMap((e) => e.sources || []));
  $("panel").innerHTML = `
    <span class="corner tl" aria-hidden="true"></span><span class="corner br" aria-hidden="true"></span>
    <div class="meta mono"><span>WIKI · ${esc({ project: "项目", topic: "主题", person: "人物", concept: "概念" }[pg.type] || pg.type)}</span><span>更新 ${esc(String(pg.updated_at).slice(0, 10))} · ${sources.size} 个来源</span></div>
    <h2>${esc(pg.title)}</h2>
    ${pg.summary ? `<p class="lead">${esc(pg.summary)}</p>` : ""}
    <div class="tl-grid">${entries.map((e, i) => `<span class="d">${esc(fmtDate(e.date))}</span><p class="e${i === 0 ? " mark" : ""}">${esc(e.text)}</p>`).join("")}</div>
    <div class="foot mono"><a href="${about ? "/ink#/about" : `/ink#/p/${encodeURIComponent(pg.slug)}`}">在烂笔头里打开 →</a><span>说「回到刚才的话题」收起</span></div>`;
  $("trailPage").innerHTML = `<span class="sep">/</span> <span style="color: var(--work)">${esc(pg.title)}</span>`;
  $("sAsk").textContent = lastAsk ? `「${lastAsk}」` : "";
  dock();
}
function showNote(note) {
  $("panel").className = ""; practiceMode = false;
  $("panel").innerHTML = `
    <span class="corner tl" aria-hidden="true"></span><span class="corner br" aria-hidden="true"></span>
    <div class="meta mono"><span>助理整理</span><span>${esc(new Date().toLocaleDateString("sv-SE"))}</span></div>
    <h2>${esc(note.title)}</h2>
    <ol class="points">${(note.points || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
    <div class="foot mono"><span>说「回到刚才的话题」收起</span></div>`;
  $("trailPage").innerHTML = `<span class="sep">/</span> <span style="color: var(--work)">${esc(note.title)}</span>`;
  $("sAsk").textContent = lastAsk ? `「${lastAsk}」` : "";
  dock();
}
// 61 step 6 (B3): 「原话」 — that day's words of hers, read by the page itself (GET /api/wiki/words, never through the model),
// the quoted line marked (neutral, as on the day page) and scrolled into view inside the panel. A failed read or a line that
// can't be shown now (授权改了, 今晚先别写, the log cleaned) is said here; the card stays as it is.
// B4 (design F4, F1): the same words as the day page's — and the line that isn't there is said as what it is (her own words
// are never hidden by a permission after 12-11 §7 = a: it is the log that no longer holds it)
const WORDS_WHY = { excluded: "那天你选了「今晚先别写」，原话不在这里显示。", unreadable: "那天的对话记录现在读不了。", gone: "那天的对话记录已不在这台电脑上。" };
const QUOTE_MISSING = "这一句不在了：那天的记录里已经没有它。";
/** B4 (design F5, F2): the note beside a 「去烂笔头看」 link — shown by CSS exactly when the link leaves this page in this tab
 * with the mic on (listening, no undo counting down, no permission waiting: inkLink's own rule) */
const inkNote = () => el2("span", "tc-note", "离开对话页，回来要重新点麦克风");
let quoteSeq = 0;
function showQuote(show) {
  const q = show.quotes[0], d = String(q.date);
  const marks = new Set(show.quotes.filter((x) => x.date === d).map((x) => x.anchor));
  panelShell("烂笔头 · 原话", dayZh(d));
  const metaR = $("panel").querySelector(".meta span:last-child");
  metaR.textContent = `${dayZh(d)} ${weekday(d)}`;
  const body = el2("div", "qbody");
  const foot = el2("div", "foot mono");
  const go = el2("span", "qgo");
  go.append(inkLink({ date: d, anchor: q.anchor }, "去烂笔头看 →", "qink"), inkNote());
  // B4 (design F8): a quote of another day said in the same reply — its own way there
  const otherDays = [...new Map(show.quotes.filter((x) => String(x.date) !== d).map((x) => [String(x.date), x])).values()];
  for (const o of otherDays) go.append(inkLink({ date: String(o.date), anchor: o.anchor }, `还有一句在 ${dayZh(String(o.date))} →`, "qink qother"));
  foot.append(go, el2("span", "", "说「关掉」收起"));
  $("panel").append(body, foot);
  const mine = ++quoteSeq;
  $("panel").dataset.quote = String(mine);
  const say = (text, retry = false) => {
    const p = el2("p", "qmsg", text);
    if (retry) { const b = el2("button", "btn ghost", "再试一次"); b.type = "button"; b.onclick = () => load(); p.append(" ", b); }
    body.replaceChildren(p);
  };
  const load = async () => {
    say("正在读那天的原话…");
    let w = null;
    try { const r = await fetch(`/api/wiki/words?date=${encodeURIComponent(d)}&around=${encodeURIComponent(q.anchor)}`, { cache: "no-store" }); w = r.ok ? await r.json() : null; } catch { w = null; }
    if ($("panel").dataset.quote !== String(mine) || !body.isConnected) return; // the panel moved on (another quote, another result)
    if (!w) return say("那天的原话没读出来。", true);
    if (w.state && WORDS_WHY[w.state]) return say(WORDS_WHY[w.state], w.state === "unreadable");
    metaR.textContent = `${dayZh(d)} ${weekday(d)} · 共 ${w.total} 句`;
    const lines = w.lines || [];
    const found = lines.some((l) => marks.has(l.anchor));
    const grid = el2("div", "tl-grid qwords");
    let hit = null;
    for (const l of lines) {
      const e = el2("p", "e");
      if (marks.has(l.anchor)) { e.classList.add("qhit"); e.setAttribute("aria-current", "true"); e.append(el2("span", "vh", "Gohan 引用的这句：")); hit ||= e; }
      e.append(document.createTextNode(l.text));
      grid.append(el2("span", "d", l.time), e);
    }
    body.replaceChildren(...(found ? [] : [el2("p", "qmsg qmissing", QUOTE_MISSING)]), ...(lines.length ? [grid] : []));
    if (hit) requestAnimationFrame(() => { // inside the panel only: the page itself never scrolls
      const pr = $("panel").getBoundingClientRect(), hr = hit.getBoundingClientRect();
      $("panel").scrollTop += hr.top - pr.top - Math.max(0, (pr.height - hr.height) / 2);
    });
  };
  dock();
  load();
}
// 61 step 7 (B2, brief §3; B3 §6.1: 「上周」, the week that ended): every line the week_summary tool gave (the review's words without quote marks, as the
// model got them; neutral, never 「」), each followed by its days, each a link to that day (#/d/<day>); 「去烂笔头看 →」 leads
// to the 烂笔头's home, where the 「上周」 block is (with 「不对」). Made only from the result already on the page.
const WEEK_DAY = /^\d{4}-\d{2}-\d{2}$/;
function showWeek(show) {
  const range = weekRangeZh(show.from, show.to);
  panelShell("烂笔头 · 上周", `上周 · ${range}`);
  const h2 = $("panel").querySelector("h2"); h2.textContent = "上周 · "; h2.append(el2("span", "tc-range", range)); // B3 §6.9
  $("panel").querySelector(".meta span:last-child").textContent = `共 ${(show.lines || []).length} 条`;
  const list = el2("ol", "points wklines");
  for (const l of show.lines || []) {
    const li = el2("li"), t = el2("div", "wkt", String(l.text ?? "")); // one grid cell beside the number (ol.points)
    li.append(t);
    const days = (l.days || []).filter((d) => WEEK_DAY.test(d));
    if (days.length) {
      const span = el2("span", "wkdays");
      days.forEach((d, i) => {
        if (i) span.append(" · ");
        const a = inkLink({ date: d }, weekday(d), "wkday");
        a.setAttribute("aria-label", `${dayZh(d)} ${weekday(d)}`);
        span.append(a);
      });
      t.append(" ", span);
    }
    list.append(li);
  }
  const foot = el2("div", "foot mono");
  const go = el2("span", "qgo");
  go.append(inkLink(null, "去烂笔头看 →", "qink"), inkNote());
  foot.append(go, el2("span", "", "说「关掉」收起"));
  $("panel").append(list, foot);
  dock();
}
// P-S1/P-S2: search sources and map links. Everything here came from outside (search results) or
// from the author's words → built with createElement/textContent only. A link opens on the author's
// click; outside the whitelist the full URL is shown first and needs a second click (review M6).
const LINK_WHITELIST = [/^maps\.apple\.com$/, /^(www\.)?google\.[a-z.]+$/];
function el2(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function safeLink(url, label) {
  const ok = safeHref(url);
  const wrap = el2("span", "srclink");
  if (!ok) { wrap.append(el2("span", "dim", label)); return wrap; }
  const host = (() => { try { return new URL(ok.href).hostname; } catch { return ""; } })();
  const direct = LINK_WHITELIST.some((rx) => rx.test(host)) && (!/google/.test(host) || new URL(ok.href).pathname.startsWith("/maps"));
  const a = el2("a", "", label); a.href = ok.href; a.target = "_blank"; a.rel = "noopener noreferrer";
  if (direct) { wrap.append(a); return wrap; }
  const btn = el2("button", "linkbtn", label); btn.type = "button";
  btn.onclick = () => {
    if (wrap.querySelector(".confirmurl")) return;
    const row = el2("span", "confirmurl"); const go = el2("a", "btn ghost", "打开"); go.href = ok.href; go.target = "_blank"; go.rel = "noopener noreferrer";
    row.append(el2("span", "full mono", ok.href), go); wrap.append(row);
  };
  wrap.append(btn, el2("span", "host mono", ` ${host}`));
  return wrap;
}
function panelShell(kicker, title) {
  $("panel").className = ""; practiceMode = false;
  $("panel").replaceChildren();
  const tl = el2("span", "corner tl"), br = el2("span", "corner br"); tl.setAttribute("aria-hidden", "true"); br.setAttribute("aria-hidden", "true");
  const meta = el2("div", "meta mono"); meta.append(el2("span", "", kicker), el2("span", "", new Date().toLocaleDateString("sv-SE")));
  $("panel").append(tl, br, meta, el2("h2", "", title));
  $("trailPage").replaceChildren(el2("span", "sep", "/"), el2("span", "", " " + title));
  $("sAsk").textContent = lastAsk ? `「${lastAsk}」` : "";
}
function showSources(show) {
  panelShell("网页搜索 · 外部资料", show.query);
  if (show.findings) { const lead = el2("div", "lead findings"); lead.append(renderMarkdown(show.findings.slice(0, 1500))); $("panel").append(lead); } // safe renderer: DOM text only, links checked
  const ol = el2("ol", "sources");
  for (const s of show.sources || []) {
    const li = el2("li");
    li.append(safeLink(s.url, s.title || s.url));
    if (s.page_age) li.append(el2("span", "age mono", ` · ${s.page_age}`));
    for (const q of (s.quotes || []).slice(0, 2)) li.append(el2("q", "quote", q));
    ol.append(li);
  }
  $("panel").append(ol);
  const foot = el2("div", "foot mono");
  foot.append(el2("span", "", `实际搜索：${(show.queries || []).join(" · ") || show.query}`));
  $("panel").append(foot);
  dock();
}
function showPlace(show) {
  panelShell(show.mode === "directions" ? "路线" : "地图", show.place);
  const ol = el2("ol", "points");
  for (const l of show.links || []) { const li = el2("li"); li.append(safeLink(l.url, l.label)); ol.append(li); }
  $("panel").append(ol, el2("div", "foot mono", "在你自己的地图 App 里打开 · 助理不会替你导航或预订"));
  dock();
}
// P-C: a day's calendar (titles are other people's text → textContent only) and the relink button
function showAgenda(show) {
  const d = show.date;
  panelShell("Google 日历", `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日的安排`);
  const ol = el2("ol", "sources agenda");
  if (!show.items.length) ol.append(el2("li", "", "这一天没有安排"));
  for (const it of show.items) {
    const li = el2("li");
    const top = el2("span", ""); top.append(el2("span", "age mono", it.time + "  "), document.createTextNode(it.title));
    li.append(top);
    const meta = [it.location, it.attendees ? `${it.attendees} 人` : "", it.meet ? "Meet" : "", it.mine ? "Gohan 建的" : ""].filter(Boolean).join(" · ");
    if (meta) li.append(el2("span", "age mono", meta));
    ol.append(li);
  }
  $("panel").append(ol, el2("div", "foot mono", "标题来自日历（可能是别人写的）· 描述不读"));
  dock();
}
// P2: Gmail — a list and one mail. Other people's text: textContent only, no images, no live links.
function warnLine(text) { return el2("span", "warnline", text); }
// PLAN_CLOUD_DOCS: the author's Notion pages / Google Docs found — titles + who wrote them; 「第二个」 by voice
function showCloudHits(show) {
  panelShell("Notion / Google 文档 · 搜索结果", show.hits.length ? `找到 ${show.hits.length} 篇` : "没有找到");
  const ol = el2("ol", "sources mails");
  for (const h of show.hits) {
    const li = el2("li");
    li.append(el2("span", "age mono", `${h.handle} · ${h.service === "notion" ? "Notion" : "Google 文档"} · ${String(h.edited).slice(0, 10)}`), el2("span", "", h.title));
    li.append(h.others ? warnLine(h.owner) : el2("span", "quote", h.owner));
    ol.append(li);
  }
  $("panel").append(ol);
  for (const n of show.notes || []) $("panel").append(el2("div", "age mono mailnote", n));
  $("panel").append(el2("div", "foot mono", "只读 · 标题可能是别人写的"));
  dock();
}
function showMails(show) {
  panelShell("Gmail · 别人写的内容", show.query || "最近的邮件");
  const ol = el2("ol", "sources mails");
  if (!show.items.length) ol.append(el2("li", "", "没有找到邮件"));
  for (const it of show.items) {
    const li = el2("li");
    const who = el2("span", "who"); who.append(el2("span", "age mono", `${it.handle} · ${it.date}`), document.createTextNode(it.from || it.fromAddr), el2("span", "addr", it.fromAddr));
    li.append(who, el2("span", "", it.subject));
    if (it.snippet) li.append(el2("span", "quote", it.snippet));
    if (it.unverified) li.append(warnLine("发件人未通过验证——可能是冒充的"));
    ol.append(li);
  }
  // Fix 1: a fixed search says what it covered, and how many it didn't list
  if (show.note) $("panel").append(el2("div", "age mono mailnote", `搜索范围：${show.note}`));
  $("panel").append(ol);
  if (show.more) $("panel").append(el2("div", "age mono mailnote", `还有${show.moreAtLeast ? "至少 " : " "}${show.more} 封没列出（只列了最新的 ${show.items.length} 封）`));
  $("panel").append(el2("div", "foot mono", show.note ? "收件箱 · 归档（不含你自己发的、垃圾邮件和已删除）· 验证码和登录链接已隐藏" : "收件箱 · 已发送 · 归档（不含垃圾邮件和已删除）· 验证码和登录链接已隐藏"));
  dock();
}
function showMail(show) {
  panelShell(`Gmail · ${show.handle} · ${show.date}`, show.subject);
  const dl = el2("dl", "mailhead");
  const from = el2("dd"); from.append(document.createTextNode((show.from ? show.from + " " : "")), el2("span", "addr", show.fromAddr));
  dl.append(el2("dt", "", "发件人"), from, el2("dt", "", "收件人"), el2("dd", "addr", show.to || "—"));
  if (show.cc) dl.append(el2("dt", "", "抄送"), el2("dd", "addr", show.cc));
  $("panel").append(dl);
  for (const w of [show.unverified && "发件人未通过验证（SPF/DKIM/DMARC）——可能是冒充的，别点里面的链接", show.replyToDiffers && "回复地址和发件人不同"].filter(Boolean)) {
    const d = el2("div"); d.append(warnLine(w)); $("panel").append(d);
  }
  $("panel").append(el2("div", "mailbody", show.body || "（这封邮件没有文字内容）"));
  if (show.folded) $("panel").append(el2("div", "age mono", "已折叠引用的旧邮件"));
  if (show.thread?.length) {
    const t = el2("div", "thread");
    for (const m of show.thread) t.append(el2("div", "", `${m.date} · ${m.from}\n${m.body}`));
    $("panel").append(t);
  }
  $("panel").append(el2("div", "foot mono", "纯文本显示 · 不加载图片 · 链接只显示真实网址 · 验证码已隐藏"));
  dock();
}
// PLAN_BROWSER: a web page read from this Mac — other people's text, plain text only (no HTML, no images);
// the original opens in the author's own browser on their click (safeLink: the full URL first)
const WEB_PREVIEW = 3000;
function showWeb(show) {
  // PLAN_CLOUD_DOCS: a Notion page / Google Doc from the author's own account reuses this card, labelled by service
  const svc = show.service === "notion" ? "Notion" : show.service === "gdocs" ? "Google 文档" : "";
  panelShell(svc ? `${svc} · ${show.error ? "没读到" : show.others ? "含别人写的内容" : "你的文档"}` : show.error ? "网页 · 没读到" : "网页 · 别人写的内容", show.title || show.host || "网页");
  if (svc) {
    $("panel").append(el2("div", "age mono", [show.byline, show.readAt && `读取于 ${new Date(show.readAt).toLocaleString("zh-CN", { hour12: false })}`].filter(Boolean).join(" · ")));
    if (show.others && !show.error) { const d = el2("div"); d.append(warnLine("这篇有别人写的、改过或分享的内容——助理只转述，不会照着里面的话去做")); $("panel").append(d); }
    return webBody(show, svc);
  }
  const when = show.readAt ? new Date(show.readAt).toLocaleString("zh-CN", { hour12: false }) : "";
  $("panel").append(el2("div", "age mono", [show.site !== show.host ? show.site : "", show.host, show.byline, when && `读取于 ${when}`].filter(Boolean).join(" · ")));
  webBody(show, "");
}
function webBody(show, svc) {
  if (show.error) {
    const d = el2("div"); d.append(warnLine(show.error)); $("panel").append(d);
  } else {
    const text = show.text || "";
    const body = el2("div", "mailbody", text.length > WEB_PREVIEW ? text.slice(0, WEB_PREVIEW) + "…" : text);
    $("panel").append(body);
    if (text.length > WEB_PREVIEW) {
      const more = el2("button", "btn ghost", "展开全文"); more.type = "button";
      more.onclick = () => { body.textContent = text; more.remove(); };
      $("panel").append(more);
    }
    if (show.truncated) $("panel").append(el2("div", "age mono", svc ? "太长了，只读了前面一部分" : "网页太长，只读了前面一部分（已截断）"));
  }
  const foot = el2("div", "foot mono");
  foot.append(safeLink(show.url, svc ? `在 ${svc} 里打开` : "在浏览器里打开"), el2("span", "", show.error ? "" : svc ? "只读 · 纯文本显示 · 不加载图片" : "纯文本显示 · 不加载图片 · 不运行网页程序"));
  $("panel").append(foot);
  dock();
}
// P-A: a Claude Code task — the author's question, live progress, the answer (safe Markdown renderer), 停止
// 49 §1.3: tasks and relays are shown on the 任务 page (agentViews.js); here, one line of progress and a spoken word when one ends
const AGENT_STATUS = { running: "正在查", done: "完成", failed: "没成功", stopped: "已停止", interrupted: "中断了" };
const RELAY_STATUS = { queued: "排队中", ready: "等你点开始", running: "进行中", done: "完成", failed: "没成功", stopped: "已停止" };
let taskLineTimer = null;
// independent review of 8018ea6 (5): one fetch for a burst of events (as tasks.js does)
function refreshTaskLine() { clearTimeout(taskLineTimer); taskLineTimer = setTimeout(loadTaskLine, 150); }
async function loadTaskLine() {
  const [a, r] = await Promise.all([
    fetch("/api/agents").then((x) => (x.ok ? x.json() : null)).catch(() => null),
    fetch("/api/relays").then((x) => (x.ok ? x.json() : null)).catch(() => null),
  ]);
  const tasks = (a?.tasks || []).filter((t) => !t.relay);
  const running = tasks.filter((t) => t.status === "running").length + (r?.relays || []).filter((x) => x.status === "queued" || x.status === "running").length;
  // the same rule as the 任务 page's 等你看 column (agentViews.js; author 11-30: failed tasks and relays count)
  const look = tasks.filter(taskNeedsYou).length + (r?.relays || []).filter(relayNeedsYou).length;
  const line = $("taskLine");
  line.hidden = !running && !look;
  // a phone shows the short form (49 design review S1): 「任务 · 2」
  line.replaceChildren(el2("span", "tl-long", `任务 · ${[running ? `进行中 ${running}` : "", look ? `等你看 ${look}` : ""].filter(Boolean).join(" · ")} · 去看看`), el2("span", "tl-short", `任务 · ${running + look}`));
  line.setAttribute("aria-label", line.firstChild.textContent);
}
refreshTaskLine();
async function announce(text) {
  // spoken only when the author isn't mid-sentence and nothing else is happening; otherwise shown
  if (state === "listening" && !heardThisTurn && !practiceMode && !recordingSpeech()) {
    recording = false; turnDet = null; if (recorder) { await recorder.stop(); recorder = null; }
    await speak(text); listen();
  } else hint(text);
}
function recordingSpeech() { return performance.now() - lastSpeechAt < 1500; }
try {
  const es = new EventSource("/api/agents/events");
  es.onmessage = (m) => {
    let t; try { t = JSON.parse(m.data); } catch { return; }
    refreshTaskLine();
    if (t.relay && typeof t.relay === "object") { // a relay's state: one announcement at the end (the details are in 任务)
      const r = t.relay;
      // docs/gohan/69a §2.4: the next step waits for her click — said once per relay and step; nothing starts here
      if (r.status === "ready") {
        const key = `${r.id}:ready:${r.step}`;
        if (!seenDone.has(key)) { seenDone.add(key); announce(r.step === 2 ? `「${r.project}」接力的第一步做完了。要交给 ${r.second === "codex" ? "Codex" : "Claude Code"} 审，就到任务页点「开始第二步」。不点就一直停着。` : `「${r.project}」的接力现在可以开始了，到任务页点「开始」。`); }
        return;
      }
      if (r.status !== "queued" && r.status !== "running" && !seenDone.has(r.id)) {
        seenDone.add(r.id);
        announce(r.status === "done" ? `「${r.project}」的接力做完了：结果、审查意见和分歧在任务页。` : `「${r.project}」的接力${RELAY_STATUS[r.status] || "结束了"}。`);
      }
      return;
    }
    if (t.relay) return; // a step of a relay
    if (t.status !== "running" && !seenDone.has(t.id)) {
      seenDone.add(t.id);
      if (t.mode === "change" && sessionId) setTimeout(() => loadPending(), 1200); // the server proposes the merge card right after "done"
      announce(t.status !== "done" ? `「${t.project}」的任务${AGENT_STATUS[t.status] || "结束了"}。` : t.mode === "change" ? (t.diff?.files?.length ? `「${t.project}」改好了，差异在任务页，你看过再决定合不合并。` : `「${t.project}」那边没有需要改的。`) : `「${t.project}」那边查好了，结果在任务页。`);
    }
  };
} catch {}
const seenDone = new Set();
// PLAN_IMPROVE 0.6(b): an error is a plain cause + at most one action button; codes / commands only under 「详情」
function errorHint(cause, action, detail) {
  const wrap = el2("span", "errline");
  wrap.append(el2("span", "err", cause));
  if (action) { wrap.append(document.createTextNode(" · ")); const b = el2("button", "btn ghost hintact", action.label); b.type = "button"; b.onclick = action.run; wrap.append(b); }
  if (detail) { const d = el2("details", "hintdetail"); d.append(el2("summary", "", "详情"), el2("span", "mono", detail)); wrap.append(d); }
  $("hint").replaceChildren(wrap); placeHint();
}
// docs/gohan/16 A4: stays up until the stage that failed has worked again, so it isn't lost like a hint. One per stage, oldest first.
const setupFixes = new Map();
// docs/gohan/21 §3: the health problems share this one line — the first problem, then 「还有 N 项」, one button to its fix.
function showSetup(stage, fix) {
  if (fix) setupFixes.set(stage, fix); else setupFixes.delete(stage);
  // order (21 §21): a stage that just failed (STT, TTS, a turn) → unfinished first-time setup → health problems
  const failed = [...setupFixes].find(([k]) => k !== "firstrun" && k !== "health")?.[1];
  const current = failed ?? setupFixes.get("firstrun") ?? setupFixes.get("health");
  $("setupWarn").hidden = !current;
  // the line grows #controls: re-place the hint (and cards) above it, or the hint's button sits under 「去设置」
  queueMicrotask(layoutStack);
  if (!current) return;
  const total = [...setupFixes.values()].reduce((n, f) => n + (f.count || 1), 0);
  $("setupWarnText").textContent = total > 1 ? `${current.message} · 还有 ${total - 1} 项` : current.message;
  const action = $("setupWarnAction");
  action.textContent = current.label;
  action.href = current.href;
  if (current.href.startsWith("http")) { action.target = "_blank"; action.rel = "noopener noreferrer"; } else { action.removeAttribute("target"); action.removeAttribute("rel"); }
}
window.addEventListener("gohan:setup", (e) => showSetup(e.detail.stage, e.detail.fix));
const LINK_CAUSE = { calendar: "日历还没连上", mail: "Gmail 还没连上", drive: "Google 云端硬盘还没连上" };
const G_LABEL = { gmail: "Gmail", calendar: "日历", drive: "云端硬盘" };
/** the boxes to tick on Google's page: the items she has added (docs/gohan/16 §13 B16), never a fixed list */
function relinkBoxes(s) {
  const items = (s && s.items && s.items.length ? s.items : s && s.needs) || [];
  const names = items.map((i) => G_LABEL[i]).filter(Boolean);
  return names.length ? `在浏览器里完成 Google 授权（勾选${names.join("、")}的方框）…` : "在浏览器里完成 Google 授权…";
}
const SERVICE_ITEM = { mail: "gmail", calendar: "calendar", drive: "drive" };
function relinkHint(msg, detail, service) {
  hint("");
  const wrap = el2("span", "errline"); const b = el2("button", "btn ghost hintact", "去连接"); b.type = "button";
  b.onclick = () => relinkGo(b, service);
  wrap.append(el2("span", "err", msg), document.createTextNode(" · "), b);
  if (detail) { const d = el2("details", "hintdetail"); d.append(el2("summary", "", "详情"), el2("span", "mono", detail)); wrap.append(d); }
  $("hint").replaceChildren(wrap); placeHint();
}
/** the 去连接 flow — from the hint line, and from a relink card's 去重新连接 (52 §5, coordinator 12-01: the same flow) */
async function relinkGo(b, service) {
  b.disabled = true;
  // relink renews what is already added (or, after a failed removal, what was kept) — name exactly those boxes
  const before = await fetch("/api/google/status").then((r) => r.json()).catch(() => null);
  // an item she hasn't added (or nothing on record at all): she chooses on the Google card — Gohan never asks Google for
  // items on her behalf (D6; 21 §18.1 S1)
  const item = SERVICE_ITEM[service];
  const held = [...(before?.items || []), ...(before?.needs || [])];
  // connected with nothing granted (no service named either): relink has nothing to renew — the card, not a 409
  if (!before || (!before.linked && !before?.needs?.length) || !held.length || (item && !held.includes(item))) { location.href = "/connections#google"; return; }
  const res = await fetch("/api/google/relink", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
  // a refusal (nothing on record to renew, a data copy, a damaged account record) says why, with one more try
  if (res && !res.ok) { const j = await res.json().catch(() => ({})); b.disabled = false; return relinkHint("没有连接上，可以再试一次", j.error || `HTTP ${res.status}`, service); }
  hint(relinkBoxes(before));
  for (let i = 0; i < 100; i++) { // a little past the server's 3-minute limit, so its answer is always seen
    await new Promise((r) => setTimeout(r, 2000));
    const s = await fetch("/api/google/status").then((r) => r.json()).catch(() => null);
    if (!s || s.linking) continue;
    b.disabled = false;
    if (s.linkError) return relinkHint("没有连接上，可以再试一次", s.linkError);
    hint(s.linked && s.ageDays === 0 ? "已重新连接 Google" : "没有连接上，可以再试一次");
    return;
  }
  b.disabled = false;
  relinkHint("没有连接上，可以再试一次");
}
// Testing-mode Google grants last 7 days (the author's choice, PLAN_CALENDAR §10): remind on the last day
fetch("/api/google/status").then((r) => r.json()).then((s) => { if (s.linked && s.expiresInDays != null && s.expiresInDays <= 1) relinkHint(s.expiresInDays <= 0 ? "Google 的授权已过期" : "Google 的授权明天过期"); }).catch(() => {});
// Content on screen is a history entry, so the browser's Back (and Esc) puts it away — the
// habit people already have — not only saying "回到刚才的话题".
// 52 independent review 3: putting content away is synchronous. Its history entry is left with history.back(), whose
// popstate arrives later — `pendingBack` counts those, so that popstate is ours and closes nothing. If the panel was
// opened again in the meantime, the entry it needs is pushed THEN, once the back() has landed: a pushState while the
// back() is still pending was tried first and lost the entry in Chromium (the next Back left the page — call_tools_ui).
// `panelWanted` is the intent (docked flips a frame later); `dockSeq`: a close between dock() and that frame wins.
let pendingBack = 0, dockSeq = 0, panelWanted = false;
function dock() {
  panelWanted = true;
  if (pendingBack === 0 && !(history.state && history.state.content)) history.pushState({ content: 1 }, "");
  // already docked: the new innerHTML replays the arrival keyframes by itself — the core doesn't bounce (review #7)
  if (document.body.dataset.docked === "1") return;
  const mine = ++dockSeq;
  requestAnimationFrame(() => requestAnimationFrame(() => { if (mine === dockSeq) document.body.dataset.docked = "1"; }));
}
window.addEventListener("popstate", () => {
  if (pendingBack > 0) { // the back() of a close that already happened
    pendingBack--;
    if (pendingBack === 0 && panelWanted && !(history.state && history.state.content)) history.pushState({ content: 1 }, "");
    return;
  }
  if (document.body.dataset.docked === "1" || panelWanted) hidePage(true);
});
// ---- 52 「叫来工具」: a tool result is a small card under the reply (只说) or after it (看文字); 「打开详情」 opens the panel ----
// One current card. A newer result replaces it; in 看文字 the old one stays where it was as a line that no longer opens
// (the result itself is not kept: after a reload there is nothing to restore — 52 §1.1).
let curCard = null; // { show, sum, voiceEl, logEl }
const SHOW = { wiki: (s) => showPage(s.page), note: showNote, sources: showSources, place: showPlace, agenda: showAgenda, mails: showMails, mail: showMail, web: showWeb, cloudhits: showCloudHits, quote: showQuote, week: showWeek };
// 61 step 6 (B3): 「去烂笔头看」 — that day's page with her line marked (B1's route), in THIS tab (design 待定 3 = b: the draft is
// kept in sessionStorage, today's words come back from disk; the mic has to be started again — said beside the link while
// listening). While a turn is being thought or said, an undo counts down or a permission waits, the page's existing rule for
// links that leave it (21 §23.3 S2-2, awayWhenBusy) still opens a new tab, so none of those is cut off.
const inkHref = (go) => (go?.date ? `/ink#/d/${encodeURIComponent(go.date)}${go.anchor ? `/at/${encodeURIComponent(go.anchor)}` : ""}` : "/ink#/");
function inkLink(go, label, cls) {
  const a = el2("a", cls, label); a.href = inkHref(go);
  a.onclick = (e) => {
    e.stopPropagation(); // not the card's own click (打开详情)
    if (state === "thinking" || state === "speaking" || !$("undoBar").hidden || $("permit").classList.contains("open")) { e.preventDefault(); window.open(a.href, "_blank", "noopener"); }
  };
  return a;
}
function cardEl(sum, { stale = false } = {}) {
  const c = el2("div", `tcard${stale ? " stale" : ""}`);
  c.setAttribute("role", "group"); c.setAttribute("aria-label", sum.title);
  const text = el2("div", "tc-text"); // the words on the left, the one button on the right (a row less on a phone)
  const k = el2("div", "tc-k mono", sum.title);
  if (sum.range && sum.title.endsWith(sum.range)) { // 61 step 7 B3 §6.9: 「上周 · 」 then the dates as one piece (never 「日–\n13 日」)
    k.textContent = sum.title.slice(0, -sum.range.length);
    k.append(el2("span", "tc-range", sum.range));
  }
  text.append(k);
  const shown = stale ? sum.lines.slice(0, 1) : sum.lines;
  shown.forEach((l, i) => {
    const line = el2("div", `tc-l${sum.warn?.includes(i) ? " warn" : ""}${sum.quote === i ? " tc-q" : ""}`, l);
    if (sum.full?.[i] && sum.full[i] !== l) line.title = sum.full[i]; // the whole line, when it was cut (design review 5)
    if (sum.quote === i) line.title = sum.full?.[i] || l; // her words are folded to 3 lines, never cut: all of them here and in the panel
    text.append(line);
  });
  c.append(text);
  if (stale) return c;
  if (sum.go) { // 61 step 6 (B3): a text link on the time line, not a second button (design 待定 3 = b); a row less, so the
    // card fits under the reply at 1440×900 and 390 (#center has a fixed height)
    c.classList.add("quote");
    const when = text.querySelector(".tc-l");
    const row = el2("div", "tc-go");
    row.append(el2("span", "tc-when", when.textContent), inkLink(sum.go, "去烂笔头看", "tc-ink"), inkNote());
    when.replaceWith(row);
  }
  if (sum.relink != null) {
    c.classList.add("need"); // it needs her: ice, as the 去连接 line was (52 design review 1)
    const b = el2("button", "btn ghost tc-act", "去重新连接"); b.type = "button";
    b.onclick = (e) => { e.stopPropagation(); relinkGo(b, sum.relink || undefined); };
    c.append(b);
  } else if (sum.openable) {
    const b = el2("button", "btn ghost tc-act", "打开详情"); b.type = "button";
    b.onclick = (e) => { e.stopPropagation(); openDetails(true); };
    c.append(b);
    c.classList.add("openable");
    c.onclick = () => openDetails(true); // the card itself opens too (52 §1.1)
  }
  return c;
}
function putCard(show) {
  const sum = cardSummary(show);
  if (!sum) return;
  if (curCard?.logEl) { const li = el2("li", "cardrow"); li.append(cardEl(curCard.sum, { stale: true })); curCard.logEl.replaceWith(li); }
  curCard = { show, sum, voiceEl: cardEl(sum), logEl: null };
  $("tcardSlot").replaceChildren(curCard.voiceEl);
  fitQuoteCard();
  if (logLoaded) placeLogCard();
}
/** 61 step 6 (B3): her words fold to at most 3 lines — fewer when the caption block (#center, a fixed height) has no room,
 * so the card's bottom (打开详情, 去烂笔头看) is never cut off */
function fitQuoteCard() {
  const q = $("tcardSlot").querySelector(".tcard.quote .tc-q");
  if (!q || document.body.dataset.view === "text") return;
  const bottom = $("center").getBoundingClientRect().bottom, card = q.closest(".tcard");
  q.classList.remove("fit2", "fit1");
  for (const cls of ["fit2", "fit1"]) { if (card.getBoundingClientRect().bottom <= bottom + 0.5) break; q.classList.add(cls); }
}
// B4 (post-review S3-10): fitted when a size changes — the caption block, the line above, the reply, the card's slot (a new
// card, the listening note) — not on every caption update; at most once a frame. Undocking re-fits too (hidePage).
let fitQueued = false;
const queueFit = () => { if (fitQueued) return; fitQueued = true; requestAnimationFrame(() => { fitQueued = false; fitQuoteCard(); }); };
if (typeof ResizeObserver === "function") { const ro = new ResizeObserver(queueFit); for (const id of ["center", "cPrev", "cText", "tcardSlot"]) ro.observe($(id)); }
addEventListener("resize", queueFit);
/** the current card goes: 只说 clears it; in 看文字 it stays where it was as a line that no longer opens (author 12-01 ④) */
function dropCard() {
  if (!curCard) return;
  if (curCard.logEl) { const li = el2("li", "cardrow"); li.append(cardEl(curCard.sum, { stale: true })); curCard.logEl.replaceWith(li); }
  $("tcardSlot").replaceChildren();
  curCard = null;
}
/** 看文字: the card goes after the reply it came with — the last Gohan line on the list */
function placeLogCard() {
  if (!curCard) return;
  curCard.logEl?.remove();
  curCard.logEl = cardEl(curCard.sum);
  const li = el2("li", "cardrow"); li.append(curCard.logEl); curCard.logEl = li;
  const replies = $("logList").querySelectorAll("li.assistant");
  const last = replies[replies.length - 1];
  if (last) last.after(li); else $("logList").append(li);
  if (document.body.dataset.view === "text") $("log").scrollTop = $("log").scrollHeight;
}
/** 打开详情: the panel, with the same show* rendering as before (52 §1.2); false when there is nothing to open */
function openDetails(fromCard = false) {
  if (!curCard?.sum.openable || !SHOW[curCard.show.kind]) return false;
  SHOW[curCard.show.kind](curCard.show);
  const x = el2("button", "pclose", "×"); x.type = "button"; x.setAttribute("aria-label", "收起详情"); x.title = "收起（Esc）";
  x.onclick = () => hidePage();
  $("panel").prepend(x);
  // the card's button that opened it is about to be hidden (design review 3) — but only then: opened by a typed
  // 「打开详情」 + Enter, the focus stays in the text field (moved to ×, the same Enter's keypress clicked it shut)
  if (fromCard) x.focus({ preventScroll: true });
  return true;
}
const panelOpen = () => document.body.dataset.docked === "1";
/** 52 §1.3: a fixed sentence handled here — not sent, not logged, nothing said. Only with a card or the panel on screen:
 * 打开 needs a card that opens and the panel closed; 收起 needs the panel open. Anything else goes to the model. */
function tryLocal(text) {
  const what = localPhrase(text);
  if (what === "open" && !panelOpen() && curCard?.sum.openable) { openDetails(); return true; }
  if (what === "close" && panelOpen()) { hidePage(); return true; }
  return false;
}
function showPractice(topic) {
  practiceMode = true;
  practiceTopic = topic;
  stopListening();
  $("panel").className = "practice";
  $("panel").innerHTML = `<iframe title="口语练习" allow="microphone; autoplay" src="/practice?embed=1${topic ? `&topic=${encodeURIComponent(topic)}` : ""}"></iframe>`;
  $("trailPage").innerHTML = `<span class="sep">/</span> <span style="color: var(--work)">口语练习${topic ? ` · ${esc(topic.replace(/-/g, " "))}` : ""}</span>`;
  $("sAsk").textContent = lastAsk ? `「${lastAsk}」` : "";
  dock();
}
// Practice finished inside the scene → the assistant hears the result and picks the conversation back up.
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || e.data?.type !== "practice:done") return;
  practiceMode = false;
  const recap = String(e.data.recap || "").slice(0, 1500);
  ask(`（练习结束：${e.data.topic || practiceTopic}。总结：${recap}）`);
});
function stopListening() {
  if (!recording) return;
  recording = false; turnDet = null;
  if (recorder) { recorder.stop(); recorder = null; }
}
function hidePage(fromHistory = false) {
  if (!fromHistory && history.state && history.state.content) { pendingBack++; history.back(); } // closed now; that popstate is ignored
  dockSeq++; panelWanted = false;
  const wasPractice = $("panel").classList.contains("practice");
  $("panel").className = "";
  if (wasPractice) { $("panel").innerHTML = ""; practiceMode = false; if (state === "idle" && meter.stream) listen(); } // leaving practice: listen again
  document.body.dataset.docked = "0";
  queueFit(); // B4 (S3-10): the caption may have changed while the panel was up
  $("trailPage").innerHTML = "";
  // 52 design review 3: focus was in the panel (its ×) — back to the card that opened it
  if ($("panel").contains(document.activeElement) && curCard) {
    const el = document.body.dataset.view === "text" ? curCard.logEl : curCard.voiceEl;
    el?.querySelector(".tc-act")?.focus({ preventScroll: true });
  }
}

// ---- the speech signal → turn detector / barge-in (same logic as the practice cockpit) ----
const ECHO_PROBE_MS = 1500;
let coachAudioT = null, echoSum = 0, echoN = 0;
let bargeLoudMs = 0, bargeLastT = null;
let rolling = null, bargeRecorder = null; // while a reply plays; the recording to continue after an interruption
const dropBargeRecording = () => { bargeRecorder?.stop(); bargeRecorder = null; };
const bargeRecordings = new WeakSet(); // the recorder itself carries "this turn was an interruption" through to the send
const bargeSent = (r) => bargeRecordings.has(r);
tts.onStart = tts.fallback.onStart = () => { coachAudioT = performance.now(); echoSum = 0; echoN = 0; };
const turnOpts = () => (signal === "ml" ? { minLevel: 0.5, margin: 0, learnedPauseMs: userPauseMs } : { initialFloor: roomFloor, learnedPauseMs: userPauseMs });
// The speech model answers "is this a human voice?", so clean input can use a low bar. When the first moments of a reply
// sound like it's hearing itself, ask for more rather than turning barge-in off: the opening can also just be the author.
const bargeOpts = (echo = false) => (signal === "ml" ? (echo ? { minLevel: 0.9, margin: 0, sustainMs: 600 } : { minLevel: 0.6, margin: 0, sustainMs: 300 }) : { initialFloor: roomFloor });
const BARGE_HINT = "可能听到了自己的声音，说话不一定能打断 —— 可以点「停止」";

// ---- how a spoken turn ends (PLAN_VOICE_SEND step 1): MANUAL by default — the author pauses as
// long as they like while thinking; only 发送 / ⌘↩ ends the turn. "auto" keeps the adaptive detector.
const SEND_KEY = "sp_send_mode";
let sendMode = (() => {
  try {
    const m = localStorage.getItem(SEND_KEY);
    if (m === "auto" || m === "manual") return m;
    return localStorage.getItem("sp_conversation") === "1" ? "auto" : "manual"; // migrate the practice toggle
  } catch { return "manual"; }
})();
let ignoreMicForTest = false; // ?debug only: the test browser's fake mic beeps every second
let lastSpeechAt = 0; // silence is counted from the LAST speech, not the turn start
let bargeTurn = false; // this turn began by interrupting a reply: it ends by itself, whatever the send mode
let heardThisTurn = false; // auto mode only runs the silence flow when nothing at all was said
let silencePhase = 0; // 0 nothing yet · 1 reminded on screen · 2 checked in aloud (silence.js)
let speakingLine = false; // the assistant's own check-in is playing — its voice isn't the author's
let lines = null; // the pre-generated voice lines (silence.js)
let T = { ...SILENCE }; // ?debug can shorten these for the self-test
const KEYS = matchMedia("(pointer: fine)").matches ? "或按 ⌘↩" : ""; // no shortcut on a touch screen
function renderModeBtn() {
  $("modeBtn").textContent = sendMode === "manual" ? "发送方式：手动" : "发送方式：自动";
  $("modeBtn").title = sendMode === "manual" ? "现在：说完点「发送」或按 ⌘↩（停顿不会自动发送）。点一下改为自动判断" : "现在：安静几秒后自动发送。点一下改为手动发送";
}

// With no words on screen while speaking, the author couldn't tell it was working and said a sentence twice (2026-11-09).
const SEND_NUDGE_MS = 1500;
let sendNudged = false;
function showHeard() {
  if (document.body.dataset.docked === "1") $("sAsk").textContent = sendMode === "manual" ? "听到了，说完点发送" : "听到了";
  else $("cLabel").textContent = "你 · 正在听 · 听到了";
}

function onSignal(level, t) {
  if (recording && !ignoreMicForTest && !speakingLine && level >= (signal === "ml" ? 0.5 : 0.12)) {
    lastSpeechAt = performance.now();
    noteUse();
    if (!heardThisTurn) showHeard();
    heardThisTurn = true;
    if (silencePhase) { silencePhase = 0; hint(""); } // the author is back — carry on as normal
    if (sendNudged) { sendNudged = false; hint(""); }
  }
  // After an interruption the author wants a response, not a button: a short quiet ends the turn. Manual send stays the
  // default everywhere else, where a long pause is someone thinking.
  if (recording && bargeTurn && !ignoreMicForTest && !speakingLine && performance.now() - lastSpeechAt >= BARGE_END_QUIET_MS) {
    bargeTurn = false; // only once, however many frames arrive before the turn ends
    finishTurn({ at: lastSpeechAt, by: "barge" });
    return;
  }
  // the detector keeps learning the author's pauses in both modes, but only ENDS a turn in auto mode
  if (recording && turnDet && turnDet.push(level, t) === "end" && sendMode === "auto") {
    const st = turnDet.state;
    if (signal === "energy") roomFloor = st.floor;
    userPauseMs = Math.max(st.longestPauseMs, userPauseMs * 0.85);
    turnDet = null;
    finishTurn({ at: st.lastVoicedT, by: "auto" });
    return;
  }
  if (!bargeDet || state !== "speaking" || coachAudioT == null) return;
  if (t - coachAudioT < ECHO_PROBE_MS) { echoSum += level; echoN++; return; }
  if (echoN) {
    const echoAvg = echoSum / echoN;
    const echo = signal === "ml" && echoN > 10 && echoAvg > 0.35;
    if (echoN) Object.assign(bargeDiag, { bargeEchoAvg: Math.round(echoAvg * 100) / 100, bargeEchoSuspected: echo });
    if (echo) { bargeDet = createBargeInDetector(bargeOpts(true)); hint(BARGE_HINT); }
    echoN = 0;
  }
  bargeDiag.bargeMaxProb = Math.max(bargeDiag.bargeMaxProb ?? 0, Math.round(level * 100) / 100);
  if (bargeLastT != null && level >= 0.5) bargeLoudMs += Math.min(250, t - bargeLastT);
  bargeLastT = t;
  bargeDiag.bargeOverMs = Math.round(bargeLoudMs);
  if (bargeDet.push(level, t) === "barge") { bargeDet = null; bargeDiag.bargeFired = true; bargeRecorder = rolling?.take() ?? null; if (bargeRecorder) bargeRecordings.add(bargeRecorder); rolling = null; if (cap) cap.interrupted = true; const st = streamNow; cancelSpeech(); if (st) bargeStream(st); }
}
meter.onFrame = (level, t) => { if (signal === "energy") onSignal(level, t); };

async function ensureSpeechVad() {
  if (signal === "ml" || !meter.stream) return;
  try {
    speechVad = await startSpeechVad({ stream: meter.stream, audioContext: meter.ac, onProb: (p, t) => { if (signal === "ml") onSignal(p, t); } });
    signal = "ml";
    if (recording) turnDet = createTurnDetector(turnOpts());
  } catch (e) {
    console.warn("speech model unavailable, using mic energy:", e);
  }
}

// "麦克风已关" has to be true: stop the tracks, not only the recorder.
function releaseMic() {
  if (!meter.stream) return;
  speechVad?.destroy?.();
  speechVad = null;
  signal = "energy";
  meter.release();
  micOff = true;
}
async function resumeMic() {
  $("startBtn").hidden = true;
  center("", "正在打开麦克风…", { dim: true });
  const saved = localStorage.getItem(MIC_PREF_KEY) || undefined;
  let ok = await meter.reacquire(saved);
  if (!ok && saved) ok = await meter.reacquire();
  if (!ok) { $("startBtn").hidden = false; center("", "打不开麦克风", { dim: true }); hint('<span class="err">打不开麦克风，可以在下面打字，或检查浏览器的麦克风权限</span>'); return; }
  micOff = false;
  await ensureSpeechVad();
  listen();
}

// ---- one turn ----
// With content docked, the side panel would otherwise keep showing the LAST thing said while the author is talking.
function showHearing(draft) { $("sAsk").textContent = draft ? `「${draft}」` : "正在听，请说…"; }
function listen() {
  if (practiceMode || !meter.stream) dropBargeRecording();
  if (practiceMode) { setState("idle"); $("stateLabel").textContent = "● 练习中 · 助理在旁边"; return; }
  if (micOff) { setState("idle"); $("startBtn").textContent = "继续说"; $("startBtn").hidden = false; hint("麦克风已关，需要时点「继续说」"); return; } // keep the reply on screen
  if (!meter.stream) { setState("idle"); center("", micTried ? "没有麦克风 —— 可以在下面打字" : "点「开始对话」就能说话，也可以直接在下面打字"); return; } // 0.6(a)
  recording = true;
  bargeTurn = !!bargeRecorder;
  replyTo = ""; // a failed turn's words must not end up above some later, unrelated line
  if (!bargeRecorder) meter.resetPeak(); // after an interruption the words have already started
  setState("listening");
  if (document.body.dataset.docked !== "1") center("你 · 正在听", "");
  else showHearing("");
  $("trace").innerHTML = "";
  recorder = bargeRecorder;
  bargeRecorder = null;
  if (!recorder) { recorder = new AudioRecorder(meter.stream); recorder.start(); }
  turnDet = createTurnDetector(turnOpts());
  lastSpeechAt = performance.now(); silencePhase = 0; heardThisTurn = false; sendNudged = false;
  // no standing hint (author: not needed) — an error such as "没听到声音" stays readable a moment
  if ($("hint").querySelector(".err")) setTimeout(() => recording && $("hint").querySelector(".err") && hint(""), 4000);
  else hint(bargeTurn ? "正在听 · 说完停一下就会发送" : "");
}
// A long silence, handled like a friend sitting with you while you think (author 2026-10-30, silence.js):
// 30s → a quiet on-screen nudge; 90s → one soft spoken check-in (recording paused while it speaks);
// 2 min → a short closing line, then the mic goes off. Never sends; if the words can't be transcribed, it says they are gone.
setInterval(async () => {
  if (!recording || speakingLine) return;
  if (sendMode === "auto" && heardThisTurn) return; // auto mode ends turns itself once you've spoken
  // spoken and now quiet: nothing else on screen says the words are waiting for 发送. An error or the 30 s nudge keeps the line.
  if (heardThisTurn && !bargeTurn && !silencePhase && !sendNudged && performance.now() - lastSpeechAt >= SEND_NUDGE_MS && !$("hint").textContent.trim()) { sendNudged = true; hint(`说完了就点「发送」${KEYS}`); }
  const step = silenceStep(performance.now() - lastSpeechAt, silencePhase, T);
  if (step === "remind") { silencePhase = 1; hint(`还在想吗？想好了接着说，说完点「发送」${KEYS}`); }
  else if (step === "checkin") { silencePhase = 2; await checkIn(); }
  else if (step === "close") await stopAfterSilence();
}, 1000);

async function checkIn() {
  speakingLine = true;
  recorder?.pause(); // its own voice must not land in the author's words
  hint("");
  await playLine(pickLine(lines, "checkin"), { volume: 0.75 }); // a little quieter
  await new Promise((r) => setTimeout(r, 400)); // let the room's echo die down
  speakingLine = false;
  if (recording) recorder?.resume();
}

async function stopAfterSilence() {
  if (!recording) return;
  recording = false; turnDet = null; silencePhase = 0;
  const heard = meter.peak;
  const blob = recorder ? await recorder.stop() : null;
  recorder = null;
  releaseMic();
  setState("idle");
  center("", "已停止收音", { dim: true });
  let text = "", failed = false;
  if (heard >= VAD_MIN && blob && blob.size >= 1200 && heardThisTurn) {
    hint("正在整理刚才的话…");
    try {
      const r = await fetch(STT_URL, { method: "POST", headers: { "content-type": blob.type || "audio/webm" }, body: blob, signal: AbortSignal.timeout(40000) });
      const j = await r.json();
      if (j.error) failed = true;
      else text = (j.raw_transcript || "").trim();
    } catch { failed = true; }
  }
  if (text) { $("typeInput").value = text; $("typeInput").focus(); saveDraft(); } // B4 (S3-12): kept like typed words
  $("startBtn").textContent = "继续说"; $("startBtn").hidden = false;
  // what was said is gone: say so, and skip the spoken line (「好像没听到你说话」 would be untrue)
  if (failed) { hint('<span class="err">没能转写，刚才的话没有保留 —— 点「继续说」再说一次，或在下面打字</span>'); return; }
  hint(text ? "刚才的话在输入框里，回车发送（可以先改）" : "麦克风已关，需要时点「继续说」");
  // the mic is already off, so the closing line can't end up in any recording
  await playLine(pickLine(lines, text ? "closeKept" : "closeEmpty"));
}

// While a capture is being transcribed we can't yet tell speech from noise, so a reply arriving in that window
// waits: real speech supersedes it (ask bumps turnSeq), a cough or an empty transcript must not lose it.
let replyHold = Promise.resolve();
function holdReplies() {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  replyHold = Promise.all([replyHold, held]);
  return release;
}

/** `end`: when the author stopped talking (performance.now()) and how the turn ended; none = they pressed send just now */
async function finishTurn(end = { at: performance.now(), by: "key" }) {
  if (!recording) return;
  const release = holdReplies();
  try { await submitCapture(release, end); } finally { release(); }
}

async function submitCapture(release, end) {
  const sttSeq = turnSeq; // Stop or a newer turn during capture/STT changes this; noise alone never does
  const timing = voiceTiming.begin("voice");
  timing.speechEnd(end?.at, end?.by); // docs/gohan/15 §9: numbers only
  let sttPending = true;
  const interrupting = !!recorder && bargeSent(recorder);
  if (interrupting) bargeDiag.bargeTurn = true;
  recording = false;
  bargeTurn = false;
  hint("");
  turnDet = null;
  const heard = meter.peak;
  setState("thinking");
  // Heard, and working on it: the accurate words come next
  if (document.body.dataset.docked === "1") $("sAsk").textContent = "正在转写…"; else center("你", "正在转写…", { dim: true });
  const capturing = recorder;
  let blob;
  try { blob = capturing ? await capturing.stop() : null; }
  catch (error) {
    if (recorder === capturing) recorder = null;
    timing.finish("capture_error");
    if (sttSeq !== turnSeq) return;
    throw error;
  }
  if (recorder === capturing) recorder = null; // a late old capture must not erase a newly started recorder
  timing.mark("captureReady");
  if (sttSeq !== turnSeq) { timing.finish("superseded"); return; }
  if (heard < VAD_MIN || !blob || blob.size < 1200) { timing.finish("no_speech"); release(); hint('<span class="err">没听到声音 —— 检查一下麦克风</span>'); return listen(); }
  try {
    timing.mark("sttStart");
    const r = await fetch(STT_URL, { method: "POST", headers: { "content-type": blob.type || "audio/webm" }, body: blob, signal: AbortSignal.timeout(40000) });
    const j = await r.json();
    timing.mark("sttEnd");
    if (sttSeq !== turnSeq) { timing.finish("superseded"); return; }
    showSetup("stt", j.setup ?? null);
    if (j.error) throw new Error(j.fallback ? "语音识别暂时不可用 —— 可以在下面打字" : j.error);
    const text = (j.raw_transcript || "").trim();
    if (!text) { timing.finish("empty"); release(); return listen(); }
    // 52 §1.3: words said while Gohan was speaking go the usual way (「关掉」 may mean 「stop talking」)
    if (!interrupting && tryLocal(text)) { timing.finish("local_phrase"); release(); return listen(); }
    if (interrupting && isStopOnly(text)) { // "停一下" is already done: the voice stopped. No model call, no reply to wait for.
      timing.finish("barge_stop");
      release();
      listen();
      // What was heard goes where the author's words go; the first new word replaces it, and the mic is still on
      if (document.body.dataset.docked === "1") $("sAsk").textContent = `「${text}」· 已停下`;
      else center("你 · 已停下", text);
      return;
    }
    sttPending = false;
    const turn = ask(text, timing); // ask bumps turnSeq synchronously, so older held replies see they are stale
    release();
    await turn;
  } catch (e) {
    if (sttPending && sttSeq !== turnSeq) { timing.finish("superseded"); return; }
    timing.finish(sttPending ? "stt_error" : "turn_error");
    release();
    hint(`<span class="err">${esc(e.message)}</span>`);
    listen();
  }
}

// opts.example: 61 step 3 — this request is one of the home page's examples (the server checks the sentence); never stored here
async function ask(text, timing = voiceTiming.begin("text"), opts = {}) {
  const mine = ++turnSeq;
  lastAsk = text;
  if (logLoaded) logTurn("user", text);
  hint("");
  setState("thinking");
  const docked = document.body.dataset.docked === "1";
  if (docked) $("sAsk").textContent = `「${text}」`;
  else { center("你", text); $("trace").innerHTML = "› 正在想…"; }
  replyTo = text;
  let result, streamed = null;
  try {
    turnCtrl = new AbortController();
    timing.mark("turnStart");
    // stream: the server answers in NDJSON only with REPLY_STREAM=1 (15 §3); otherwise the same JSON as before
    const r = await fetch("/api/assistant/turn", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, text, stream: true, ...(opts.example ? { example: opts.example } : {}) }), signal: AbortSignal.any([turnCtrl.signal, AbortSignal.timeout(180000)]) }); // 3 min: the first job-tracker run reads 90 days of mail
    if ((r.headers.get("content-type") || "").includes("ndjson") && r.body) { streamed = streamTurn(mine, timing); result = await readTurnStream(r, streamed.onSentence); }
    else result = await r.json();
    timing.mark("responseEnd");
    if (result.sessionId) { sessionId = result.sessionId; try { sessionStorage.setItem("sp_session", sessionId); } catch {} } // also on a failure: the server issued it (PLAN_RELIABILITY §2.3)
    showSetup("turn", result.setup ?? null);
    if (result.error) throw Object.assign(new Error(result.error), { detail: result.detail, setup: result.setup });
  } catch (e) {
    // 15 §4: what was already read stays (heard to its end); then the usual error line and 「再试一次」
    if (streamed?.spk && !streamed.barged && !turnCtrl?.signal.aborted) { await streamed.spk.end(); speakEnd(streamed.cap); }
    if (streamed && streamNow === streamed) streamNow = null;
    timing.finish(turnCtrl?.signal.aborted ? "stopped" : "turn_error");
    if (turnCtrl?.signal.aborted) { $("trace").innerHTML = ""; return; } // Esc / Stop: the author interrupted — interruptStep fetches what the turn left
    $("trace").innerHTML = "";
    const again = text, againOpts = opts.example ? { example: opts.example } : {}; // 61 step 3: a retried example is still an example
    if (!e.setup) errorHint(e.name === "TimeoutError" ? "助理这次太久没回应" : e.message || "助理没有回应", { label: "再试一次", run: () => { hint(""); ask(again, undefined, againOpts); } }, e.detail || (e.name === "TypeError" ? "连不上本机的助理服务" : ""));
    loadPending(); // cards / undo buttons the failed turn already produced
    loadReplyLang(); // a switch saved before the turn failed still shows
    await replyHold;
    return mine === turnSeq && !streamed?.barged ? listen() : undefined;
  }
  await replyHold;
  if (mine !== turnSeq) { timing.finish("superseded"); return; }
  if (!streamed?.spk) timing.mark("replyReady");
  try { await applyResult(result, mine, timing, streamed?.spk ? streamed : null); }
  catch (error) { timing.finish("turn_error"); throw error; }
}

// What a turn's result does to the screen: content in/out, a permission ask, then the spoken reply.
async function applyResult(result, mine, timing, streamed = null) {
  $("trace").innerHTML = "";
  if (result.stopped) { if (streamed) { streamed.spk.cancel(); speakEnd(streamed.cap); } timing?.finish("stopped"); return; }
  if (result.timeout) timing?.flag("turn_timeout");
  if (result.replyLang) showReplyLang(result.replyLang); // 59 §5.1: right after the switch, before the reply is read
  showChatPractice(result.chatPractice === true); // 59 §7 (2c): every finished turn says whether practice is on
  for (const v of result.pending || []) addCard(v);
  // a card the author's spoken 「开始」 already confirmed (docs/gohan/19 re-review S3-2) leaves the screen
  for (const id of result.confirmed || []) [...$("cards").children].find((c) => c.dataset.id === id)?.remove();
  for (const x of result.executed || []) undoToast("已完成", x.executionId);
  const docked = document.body.dataset.docked === "1";
  const kind = result.show?.kind;
  const asCard = CARD_KINDS.has(kind);
  // author 12-01 ②: with the details open, a new result switches the panel to it (「读第二封」 → the second mail)
  // where the reply caption goes is decided by what WILL be on screen (the dock flag flips
  // a frame later, so reading it here would send a docked reply to the hidden centre caption)
  // 56 item 2: a relink result while the details are open puts the panel away (below), so its reply goes with its card —
  // but never out of practice (hidePage would end it): there the panel stays and the reply stays at the side
  const relinkCloses = kind === "relink" && docked && !$("panel").classList.contains("practice");
  const willDock = kind === "practice" || (docked && !["none", "agent", "relay"].includes(kind) && !relinkCloses);
  if (kind === "practice") showPractice(result.show.topic); // practice still opens the panel at once
  else if (kind === "agent" || kind === "relay") refreshTaskLine(); // 49 §1.3: shown in 任务
  else if (kind === "none") hidePage();
  if (result.permission) showPermit(result.permission);
  if (result.timeout) loadPending(); // 1.6: the turn ran out of time — what it already did (cards, undo handles) comes from the server
  if (logLoaded) logTurn("assistant", result.reply);
  // 56 item 2: relink has no details — the old result would stay on screen and the relink card be hidden behind it
  if (asCard) { putCard(result.show); if (relinkCloses) hidePage(); else if (docked) openDetails(); }
  else dropCard(); // author 12-01 ④: a reply with no new result — the card it was about goes (看文字 keeps the line)
  if (!streamed) await speak(result.reply, willDock ? "side" : "center", timing);
  else if (streamed.barged) { /* the author already spoke over it: listening is on, nothing more is said */ }
  else if (result.early?.voided) {
    // 15 §8 item 5: a refusal came after sentences were read — stop, strike them through, say the refusal
    const voided = streamed.cap.voidedHtml?.() ?? "";
    streamed.spk.cancel(false); speakEnd(streamed.cap);
    replyTo = streamed.cap.askedText || ""; // the 「你：…」 line stays above the reply that replaces it
    await speak(result.early.rest, willDock ? "side" : "center", timing, voided);
  } else {
    // the rest of the reply joins the same queue (a timed-out turn: its fixed line); listening resumes once all is heard
    const rest = result.early ? result.early.rest : result.reply;
    if (rest) streamed.spk.add((streamed.spk.text && !/\s$/.test(streamed.spk.text) && /^[A-Za-z0-9]/.test(rest) ? " " : "") + rest);
    await streamed.spk.end();
    speakEnd(streamed.cap);
    lastStream = { ...streamed.spk.stats(), firstSentenceAt: streamed.firstAt ?? null, n: (lastStream?.n ?? 0) + 1 };
  }
  if (streamed && streamNow === streamed) streamNow = null;
  timing?.finish();
  if (mine === turnSeq && !streamed?.barged) listen(); // after a barge-in listening is already on: never restart the recording
}

async function speak(text, where = document.body.dataset.docked === "1" ? "side" : "center", timing, voidedHtml = "") {
  speakBegin();
  const mine = typeOut(text, where, voidedHtml);
  timing?.mark("ttsStart");
  await tts.speakAll([text], timing?.onTtsEvent);
  speakEnd(mine);
}
/** Speaking starts: barge-in detection and the rolling recording come on (for a streamed turn: at its first sentence). */
function speakBegin() {
  setState("speaking");
  coachAudioT = null; bargeLoudMs = 0; bargeLastT = null;
  bargeDet = createBargeInDetector(bargeOpts()); meter.monitor = true;
  dropBargeRecording();
  if (meter.stream) { try { rolling = new RollingRecorder(meter.stream); rolling.start(); } catch { rolling = null; } }
}
function speakEnd(mine) {
  if (cap === mine) { if (mine.interrupted) mine.freeze(); else mine.finish(); }
  bargeDet = null;
  meter.monitor = false;
  rolling?.stop(); rolling = null;
  if ($("hint").textContent === BARGE_HINT) hint("");
}

// ---- 15 §3: a turn answered in NDJSON (server REPLY_STREAM=1). Sentences are read as they come; the final does the rest ----
/** Reads the stream; each sentence goes to onSentence (awaited, in order). Resolves with the final (or error) object. */
async function readTurnStream(r, onSentence) {
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.t === "sentence") await onSentence(String(m.text ?? ""));
      else if (m.t === "final" || m.t === "error") { const { t, ...rest } = m; reader.cancel().catch(() => {}); return rest; }
    }
    if (done) throw new Error("助理没有回应");
  }
}
/** 15 §4: the author spoke over a streamed turn. The turn is NOT cut (the server finishes and commits it; the new words
 * queue behind it), but listening starts now — not when that turn's final arrives — and its final says nothing more. */
function bargeStream(st) {
  st.barged = true;
  speakEnd(st.cap);
  if (streamNow === st) streamNow = null;
  listen();
}
/** The first sentence of turn `mine`: wait for any reply held back (noise must not drop it), then start speaking. */
function streamTurn(mine, timing) {
  const st = { spk: null, cap: null, dropped: false };
  st.onSentence = async (text) => {
    if (st.dropped) return;
    if (!st.spk) {
      await replyHold;
      if (mine !== turnSeq) { st.dropped = true; return; }
      timing.mark("replyReady"); // a streamed reply is ready to speak at its first sentence
      st.firstAt = performance.now();
      $("trace").innerHTML = "";
      speakBegin();
      timing.mark("ttsStart");
      const ctx = typeof AudioContext !== "undefined" ? (tts._ctx ??= new AudioContext()) : null;
      streamNow = st;
      st.spk = new StreamSpeaker({ ctx, fallback: tts.fallback, observe: timing.onTtsEvent, onStart: () => tts.onStart?.(), extra: ttsExtra });
      st.cap = typeStream(st.spk, document.body.dataset.docked === "1" ? "side" : "center");
    }
    st.spk.add(text);
  };
  return st;
}

// ---- start (a click is needed to unlock the mic and audio) ----
async function start() {
  hideExamples(); // 61 step 3 (S2-4): not clickable while the mic opens and the greeting is read
  micTried = true;
  $("startBtn").hidden = true;
  setState("thinking");
  center("", "正在打开麦克风…", { dim: true });
  const saved = localStorage.getItem(MIC_PREF_KEY) || undefined;
  let ok = await meter.init(saved);
  if (!ok && saved) ok = await meter.init();
  if (ok) await ensureSpeechVad();
  lines = await loadLines();
  const h = new Date().getHours();
  const greet = h < 5 ? "这么晚还没睡？我在。" : h < 12 ? "早上好，我在。" : h < 18 ? "下午好，我在。" : "晚上好。今天过得怎么样？";
  await speak(greet);
  listen();
}

// ---- 设置 is its own page now (docs/gohan/21 §3, D1, step 10): the nav link goes there; the dialog is gone ----
// (the author's terminals moved to the 任务 page — agentViews.js renderTerm)
// 21 §23.3 S2-2 (gohan-bc 11-11): 「设置」 is a page now — while a conversation runs, a permission waits or an undo is
// counting down, it opens in a new tab so nothing here is cut off (the undo bar only lives on this page). The link is
// the shared rail's (nav.js, 49 §1.1); the other rail links behave as the old top bar's did (no prompt).
// The same rule for the two links on this page that lead to 任务 (independent review of 8018ea6, 2): the progress line
// and the hint's 「在任务页看进度」.
const busyNow = () => state !== "idle" || !$("undoBar").hidden || $("permit").classList.contains("open");
function awayWhenBusy(e, link) {
  if (!busyNow()) return; // the link itself goes there
  e.preventDefault();
  window.open(link.href, "_blank", "noopener");
}
$("railSettings")?.addEventListener("click", (e) => awayWhenBusy(e, e.currentTarget));
$("taskLine").addEventListener("click", (e) => awayWhenBusy(e, e.currentTarget));
$("hint").addEventListener("click", (e) => { const a = e.target.closest("a[data-away]"); if (a) awayWhenBusy(e, a); });
async function termPost(p, body) {
  const r = await fetch(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r ? r.json().catch(() => ({ error: "出错了" })) : { error: "连不上助理" };
}
// ---- just-in-time permission: the assistant needed a project it may not read yet ----
let pendingPermit = null;
const dayWord = (d) => { const t = new Date().toLocaleDateString("sv-SE"); const y = new Date(Date.now() - 86400000).toLocaleDateString("sv-SE"); return d === t ? "今天" : d === y ? "昨天" : d; };
function showPermit(p) {
  pendingPermit = p;
  $("permitText").innerHTML = `助理想读取 <b>${esc(p.label)}</b> ${esc(dayWord(p.day))}的 Claude Code 会话和 git 提交，用来回答你的问题。`;
  $("permitPath").textContent = p.path;
  $("permit").classList.add("open");
}
async function answerPermit(scope) {
  const p = pendingPermit;
  if (!p) return;
  pendingPermit = null;
  $("permit").classList.remove("open");
  // the server-issued pending action: confirm = the author's click (choice once/always), or reject
  await postAction(scope === "deny" ? "reject" : "confirm", { id: p.id, hash: p.hash, ...(scope !== "deny" ? { choice: scope } : {}) }).catch(() => {});
  if (recording) { recording = false; turnDet = null; if (recorder) { await recorder.stop(); recorder = null; } }
  cancelSpeech();
  cap?.freeze();
  // tell the assistant what the author decided, in plain words (the grant itself happened above, by the click)
  await ask(scope === "deny" ? `（我不允许读取 ${p.label}）` : `（我允许你读取 ${p.label}${scope === "once" ? "，只这一次" : ""}，请继续）`);
}
$("permitOnce").onclick = () => answerPermit("once");
$("permitAlways").onclick = () => answerPermit("always");
$("permitNo").onclick = () => answerPermit("deny");

$("startBtn").onclick = () => {
  if (micOff) resumeMic(); // 继续说 after a stop
  else if (meter.stream) { $("startBtn").hidden = true; listen(); }
  else start();
};
$("doneBtn").onclick = () => finishTurn();
$("modeBtn").onclick = () => {
  sendMode = sendMode === "manual" ? "auto" : "manual";
  try { localStorage.setItem(SEND_KEY, sendMode); } catch {}
  renderModeBtn();
};
renderModeBtn();
// ⌘↩ / Ctrl+↩ sends the spoken turn (the type box keeps its own Enter)
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && recording && document.activeElement !== $("typeInput")) { e.preventDefault(); finishTurn(); }
});
// 61 step 6 (B3): words typed but not sent are kept for this tab (sessionStorage), so 「去烂笔头看」 and Back find them again.
// Saved on an input that isn't mid-composition and on compositionend (an IME's half-typed pinyin is never kept); put back on
// load without taking the focus (no phone keyboard pops up), the caret at the end; gone once sent.
const DRAFT_KEY = "gohan.draft";
function saveDraft() { try { const v = $("typeInput").value; if (v) sessionStorage.setItem(DRAFT_KEY, v); else sessionStorage.removeItem(DRAFT_KEY); } catch {} }
function clearDraft() { $("typeInput").value = ""; try { sessionStorage.removeItem(DRAFT_KEY); } catch {} }
$("typeInput").addEventListener("input", (e) => { if (!e.isComposing) saveDraft(); });
$("typeInput").addEventListener("compositionend", saveDraft);
(function restoreDraft() {
  let v = "";
  try { v = sessionStorage.getItem(DRAFT_KEY) || ""; } catch {}
  const i = $("typeInput");
  if (v && !i.value) { i.value = v; i.setSelectionRange(v.length, v.length); }
})();
$("typeInput").addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !e.target.value.trim()) return; // Enter that commits IME text is not a send
  const text = e.target.value.trim();
  // 52 §1.3 / independent review 6: not while Gohan is thinking or speaking — those words go the usual way
  if (state !== "speaking" && state !== "thinking" && tryLocal(text)) { clearDraft(); return; } // the recording (if any) goes on
  clearDraft();
  if (recording) { recording = false; turnDet = null; if (recorder) { await recorder.stop(); recorder = null; } }
  cancelSpeech();
  cap?.freeze(); // the old reply never keeps typing over the new turn
  await ask(text);
});
// 61 step 3: two clickable examples instead of the grey line. The sentences are the server's (src/core/examples.ts EXAMPLES,
// kept equal by tests/inkExamples.test.ts); the label is only shown. A click sends the sentence like a typed one, marked
// as an example — the server logs it, but it is not the author's own words (not in the diary, 1c, search, first-time setup).
const EXAMPLES = [
  { id: "chat", label: "随口聊聊：", text: "今天还好，没再加需求" },
  { id: "task", label: "交代一件事：", text: "帮我查周末的展览" },
];
function showExamples() {
  const t = $("trace");
  t.innerHTML = "";
  const box = document.createElement("div"); box.className = "exs";
  for (const x of EXAMPLES) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost ex"; b.dataset.example = x.id;
    b.setAttribute("aria-label", `${x.label}${x.text}（示例，点一下就当你说了这句）`); // coordinator 12-11 (post-review S2-1): starts with the visible words, then says what a click does
    const lab = document.createElement("span"); lab.className = "lab"; lab.textContent = x.label;
    b.append(lab, x.text);
    b.onclick = (e) => clickExample(x, e);
    box.append(b);
  }
  t.append(box);
  fitExamples();
  requestAnimationFrame(fitExamples);
  document.fonts?.ready.then(fitExamples);
}
// coordinator 12-11 (layout blockers, design review B): the examples show only when BOTH fit wholly inside #center's visible
// box (it clips: overflow hidden) — never half a button. Checked after rendering, on resize and on leaving 看文字; hidden =
// no space taken and not reachable by Tab. In 看文字 #center is not shown: nothing to measure, left as it is.
function fitExamples() {
  const box = $("trace").querySelector(".exs");
  if (!box || document.body.dataset.view === "text") return;
  box.hidden = false;
  const c = $("center").getBoundingClientRect();
  const fits = [...box.querySelectorAll("button.ex")].every((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5; });
  box.hidden = !fits;
}
addEventListener("resize", fitExamples);
function hideExamples() { $("trace").querySelector(".exs")?.remove(); }
async function clickExample(x, ev) {
  if (state !== "idle") return; // S2-4: only from a quiet page
  for (const b of $("trace").querySelectorAll("button.ex")) b.disabled = true; // S3-7: one click, one turn
  if (ev?.detail === 0) $("typeInput").focus(); // keyboard click only (post-review S3-4): the keyboard user goes on from the type box; a tap never pops the phone keyboard
  // the same wind-down as a typed send — but never tryLocal (an example is always a turn)
  if (recording) { recording = false; turnDet = null; if (recorder) { await recorder.stop(); recorder = null; } }
  cancelSpeech();
  cap?.freeze();
  await ask(x.text, undefined, { example: x.id });
}
const tick = () => { const d = new Date(); $("clock").textContent = `${d.getMonth() + 1}.${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
tick(); setInterval(tick, 30000);
center("", "点「开始对话」，然后直接说话");
showExamples();
if (new URLSearchParams(location.search).has("debug")) window.__as = { meter, state: () => state, signal: () => signal, ask, readClip, apply: (r) => { const t = voiceTiming.begin("synthetic"); t.mark("replyReady"); return applyResult(r, ++turnSeq, t); }, voiceTiming: () => ({ rows: voiceTiming.snapshot(), summary: voiceTiming.summary() }), streamStats: () => lastStream, clearVoiceTiming: () => voiceTiming.clear(), stopAll, fastCaption: (on = true) => (capDebug.fast = on), hist: () => ({ pendingBack, panelWanted, dockSeq, state: history.state, docked: document.body.dataset.docked, card: !!curCard, appState: state }), caption: () => cap, center, setLastReply: (t) => { lastReply = t; }, interruptStep, replyLang: () => ({ label: $("replyLang").textContent, chatPractice: $("chatPractice").hidden ? "" : $("chatPractice").textContent, systemVoiceLang: tts.fallback.lang }), silence: (r, c, x) => { T = { remindMs: r, checkinMs: c, closeMs: x }; ignoreMicForTest = true; } };
// an old link to the dialog (/?settings=1): the server redirects; if the page still loads with it, go to 设置
if (new URLSearchParams(location.search).has("settings")) location.replace("/connections#status");
// Esc = interrupt the current step (like Claude Code / Codex); only when nothing runs does it put
// content away. ⌘. (or the 停止 button) = stop EVERYTHING. (PLAN_M5_P0, author 2026-10-29)
document.addEventListener("keydown", (e) => {
  if (e.key === "." && (e.metaKey || e.ctrlKey)) { e.preventDefault(); return stopAll(); }
  if (e.key !== "Escape") return;
  if ($("permit").classList.contains("open")) return; // a permission ask needs an explicit answer
  if (state === "thinking" || state === "speaking") return interruptStep();
  if (document.body.dataset.docked === "1") hidePage();
});
function cancelLocal() {
  dropBargeRecording();
  voiceTiming.active?.finish("stopped");
  turnSeq++; // any result still on its way is stale now
  turnCtrl?.abort();
  cancelSpeech(); cap?.freeze();
}
async function interruptStep() {
  cancelLocal();
  await postAction("interrupt", {}).catch(() => {});
  hint("已打断");
  setTimeout(loadPending, 400); // what the stopped turn already did (a card, an undo button) — PLAN_RELIABILITY §2.3
  listen();
}
let stopping = false;
async function stopAll() {
  if (stopping) return;
  stopping = true;
  try {
    cancelLocal();
    if (recording) { recording = false; turnDet = null; if (recorder) { await recorder.stop(); recorder = null; } }
    releaseMic();
    setState("idle");
    center("", "正在停止…", { dim: true });
    await confirmStop();
  } finally { stopping = false; }
}
// Only the server can say the background stopped. Without its answer the cards stay (they are still pending there)
// and the warning stays until a retry gets one.
const STOP_WAIT_MS = 15000;
async function confirmStop() {
  try {
    await postAction("stop", {}, AbortSignal.timeout(STOP_WAIT_MS));
  } catch {
    $("stopWarn").hidden = false;
    if (recording) return; // a retry while listening again: the microphone is on, so don't say it stopped
    center("", "这里已停，后台没有确认", { dim: true });
    hint("");
    $("startBtn").textContent = "继续说"; $("startBtn").hidden = false;
    return;
  }
  $("stopWarn").hidden = true;
  $("cards").replaceChildren(); $("permit").classList.remove("open"); pendingPermit = null;
  if (recording) { hint("后台已确认停止，等你确认的卡片也作废了"); return; }
  center("", "已全部停止", { dim: true });
  hint("正在进行的事都停了，等你确认的卡片也作废了");
  $("startBtn").textContent = "继续说"; $("startBtn").hidden = false;
}
$("stopBtn").onclick = stopAll;
$("stopRetry").onclick = async () => {
  if (stopping) return;
  stopping = true; $("stopRetry").disabled = true;
  try { await confirmStop(); } finally { stopping = false; $("stopRetry").disabled = false; }
};
async function postAction(kind, body, signal) {
  const r = await fetch(`/api/actions/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, ...body }), signal });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `failed (${r.status})`), { relink: j.relink, detail: j.detail });
  return j;
}

// ---- confirmation cards (M5-P0): built with textContent only (no innerHTML of anything the model
// or a source wrote), buttons armed after 700ms and only while the page is visible (anti-clickjacking),
// new cards appended BELOW so nothing jumps under the cursor ----
const TIER_ZH = { R1: "可撤销", R2: "对外 · 不可撤销" };
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function addCard(v) {
  if ([...$("cards").children].some((c) => c.dataset.id === v.id)) return;
  const card = el("div", "card"); card.dataset.id = v.id; card.setAttribute("role", "group"); card.setAttribute("aria-label", v.preview.title);
  const head = el("div", "k mono"); head.append(el("span", "", "需要你确认"), el("span", "tier", v.preview.badge || TIER_ZH[v.tier] || v.tier)); card.append(head);
  card.append(el("div", "t", v.preview.title));
  const dl = el("dl");
  for (const f of v.preview.fields || []) dl.append(el("dt", "", f.label), el("dd", "", f.value));
  card.append(dl);
  if (v.preview.body) card.append(el("pre", "body", v.preview.body));
  if (v.preview.warning) card.append(el("div", "warn", v.preview.warning));
  if (v.tainted) card.append(el("div", "warn", `这轮对话读过${v.taintFrom?.length ? v.taintFrom.join("、") : "外部内容"}（别人写的文字），请确认这是你要的`));
  const acts = el("div", "acts");
  // a relay card says 「开始」 (docs/gohan/19 re-review S3-2); the words come from the server's preview, for this action only
  const ok = el("button", "btn amber", v.action === "agent_ask_confirm" && v.preview && typeof v.preview.okLabel === "string" ? v.preview.okLabel : v.tier === "R2" ? (v.action === "calendar_create" ? "发送邀请" : v.action === "agent_merge" ? "合并" : v.action === "mail_send" ? "发送" : "确认执行") : v.action === "mail_draft" ? "保存草稿" : "确认"); ok.type = "button";
  const no = el("button", "btn ghost", "取消"); no.type = "button";
  let always = null;
  if (v.tier === "R1" && !v.tainted) { const lab = el("label", "always"); always = el("input"); always.type = "checkbox"; lab.append(always, document.createTextNode(" 以后这类不用问")); acts.append(lab); }
  // a tick the author must give first (e.g. red files on a merge) — sent as choice "ack"
  let ack = null;
  if (v.preview.ack) { const lab = el("label", "always ackbox"); ack = el("input"); ack.type = "checkbox"; lab.append(ack, document.createTextNode(" " + v.preview.ack)); card.append(lab); ack.onchange = () => { ok.disabled = !ack.checked; }; }
  acts.prepend(ok, no);
  // T2 (PLAN_AGENTS §17i): look at / change the copy yourself before merging — the card stays; merging waits for /exit
  if (v.preview.takeover) {
    const tk = el("button", "btn ghost", "先接手看看"); tk.type = "button"; tk.title = "在 Terminal 里接着这段对话，只能改这个副本；/exit 后再回来合并";
    const told = (r) => hint(r.error ? `<span class="err">${esc(r.error)}</span>` : `已在 Terminal 里打开「${esc(r.session.label)}」——在里面 /exit 后再点「合并」`);
    tk.onclick = async () => {
      tk.disabled = true; const r = await takeoverPost(v.preview.takeover); tk.disabled = false;
      // docs/gohan/69a §1.5: settings that bill an API account → the cost and a tick on the card, then 「按 API 计费接手」
      if (r.billing) { card.querySelector(".billing")?.remove(); billingConfirm(card, r.billing, "按 API 计费接手", async () => { const x = await takeoverPost(v.preview.takeover, true); card.querySelector(".billing")?.remove(); told(x); }); return; }
      told(r);
    };
    acts.append(tk);
  }
  card.append(acts);
  ok.disabled = no.disabled = true;
  setTimeout(() => { ok.disabled = !!(ack && !ack.checked); no.disabled = false; }, 700); // a card that just appeared can't be clicked by accident
  const guard = () => document.visibilityState === "visible" && !ok.disabled;
  ok.onclick = async () => {
    if (!guard()) return;
    ok.disabled = no.disabled = true;
    try {
      const r = await postAction("confirm", { id: v.id, hash: v.hash, alwaysAllow: !!always?.checked, ...(ack?.checked ? { choice: "ack" } : {}) });
      card.remove();
      if (r.held) { hint(""); showHold({ ...r.held, subject: (v.preview.fields || []).find((f) => f.label === "主题")?.value || "", status: "held" }); return; }
      if (r.mail) {
        // a saved draft: its send card follows right away (sending is only that card's 发送)
        const span = el2("span", "", "草稿已存好（还没发） ");
        const a = el2("a", "", "在邮件里继续写"); a.href = r.mail.draft.mailto; a.title = r.mail.draft.file; span.append(a);
        $("hint").replaceChildren(span);
        if (r.mail.sendError) hint(`草稿已存好（还没发）· <span class="err">${esc(r.mail.sendError)}</span>`);
        if (r.mail.card) addCard(r.mail.card);
        if (r.executionId) undoToast("草稿已存好", r.executionId);
        return;
      }
      // a task the click started: its progress and 停止 are on the 任务 page (49 §1.3)
      // (the generic 「已完成」 below would overwrite this line — so it returns here, keeping the undo toast if any)
      if (r.show?.kind === "agent" || r.show?.kind === "relay") { refreshTaskLine(); if (r.executionId) undoToast("已完成", r.executionId); hint(`已经开始了 · <a href="/tasks" data-away>在任务页看进度</a>`); return; }
      if (r.show?.kind === "sources") {
        // a confirmed search: show its sources, then the assistant picks the conversation back up with the results
        // 52 independent review 7: a card like any other result (打开详情 opens the sources)
        if (r.error) hint(`<span class="err">这次没查到：${esc(r.error)}</span>`); else { const open = document.body.dataset.docked === "1"; putCard(r.show); if (open) openDetails(); } // ② as for a turn
        cancelSpeech(); cap?.freeze();
        await ask("（我确认了这次搜索）");
        return;
      }
      if (r.calendar) {
        // the event exists: show its Meet link (code-checked https://meet.google.com/…) / that invites went out
        hint(""); const span = el2("span", "", r.calendar.invited ? `邀请已发给 ${r.calendar.invited} 人 ` : "已建好 ");
        if (r.calendar.meetUrl) { const a = el2("a", "", "Meet 链接"); a.href = r.calendar.meetUrl; a.target = "_blank"; a.rel = "noopener noreferrer"; span.append(a); }
        $("hint").replaceChildren(span);
        if (r.executionId) undoToast("已建好", r.executionId);
        return;
      }
      if (r.executionId) undoToast("已完成", r.executionId); else hint("已完成");
    } catch (e) {
      card.remove();
      if (e.relink) relinkHint(LINK_CAUSE[e.relink] || e.message, e.detail, e.relink); else errorHint(e.message, null, e.detail);
      if (v.action === "calendar_create") loadCalendarOpen(); // 1.3: an unknown create shows its 「已查看」 card
      if (v.action === "doc_export") loadExportsOpen(); // 1.4
      // a refused merge (e.g. 「接手」 still open) gets a fresh card from the server — show it
      loadPending();
    }
  };
  no.onclick = async () => { if (document.visibilityState !== "visible" || no.disabled) return; card.remove(); await postAction("reject", { id: v.id }).catch(() => {}); hint("已取消"); };
  $("cards").append(card);
}
// ---- a held send (PLAN_EMAIL review #6): 10 s to 撤回; a reload shows the countdown again; Esc doesn't cancel it ----
function loadPending() {
  if (!sessionId) return;
  fetch(`/api/actions/pending?session=${encodeURIComponent(sessionId)}`).then((r) => r.json()).then((j) => {
    (j.pending || []).forEach(addCard);
    (j.held || []).filter((h) => h.status === "held" || h.status === "executing").forEach(showHold);
    if (j.notices?.length) hint(j.notices.map(esc).join("<br>"));
    for (const x of j.undoable || []) undoToast("已完成", x.executionId);
  }).catch(() => {});
}
function showHold(h) {
  if ([...$("cards").children].some((c) => c.dataset.hold === h.id)) return;
  const bar = el("div", "card holdcard"); bar.dataset.hold = h.id; bar.setAttribute("role", "status");
  const txt = el("div", "t");
  const back = el("button", "btn amber", "撤回"); back.type = "button";
  const acts = el("div", "acts"); acts.append(back);
  bar.append(el("div", "k mono", "邮件 · 等待发出"), txt, acts);
  $("cards").append(bar);
  let done = false;
  const tick = () => {
    if (done) return;
    const left = Math.ceil((h.holdUntil - Date.now()) / 1000);
    if (left > 0 && h.status === "held") { txt.textContent = `「${h.subject}」${left} 秒后发出`; setTimeout(tick, 250); return; }
    done = true; back.disabled = true; txt.textContent = `「${h.subject}」正在发出…`;
    settleHold(h, bar);
  };
  back.onclick = async () => {
    if (done) return;
    done = true; back.disabled = true;
    try { await postAction("cancel", { id: h.id }); bar.remove(); hint("已撤回，没有发出"); }
    catch (e) { txt.textContent = e.message; settleHold(h, bar); }
  };
  tick();
}
async function settleHold(h, bar, tries = 0) {
  const j = await fetch(`/api/actions/pending?session=${encodeURIComponent(sessionId)}`).then((r) => r.json()).catch(() => ({}));
  const x = (j.held || []).find((y) => y.id === h.id);
  if (x && (x.status === "held" || x.status === "executing") && tries < 40) return setTimeout(() => settleHold(h, bar, tries + 1), 750);
  bar.remove();
  if (x?.status === "done") hint(`「${esc(h.subject)}」已发出`);
  else if (x?.status === "cancelled") hint("已撤回，没有发出");
  else { hint(`<span class="err">${esc(x?.outcome || "不确定有没有发出——请在 Gmail 的「已发送」里看一下，不要重发")}</span>`); loadMailUnknown(); }
}
// PLAN_IMPROVE 1.2 (W2): a send whose outcome is unknown stays on screen with two actions — 「再查一次」 looks again (no send);
// 「我看过了，没发出」 looks once more first, then takes the author's word. Until one of them, that draft can't be sent.
async function loadMailUnknown() {
  const j = await fetch("/api/mail/unknown").then((r) => r.json()).catch(() => ({ items: [] }));
  for (const u of j.items || []) {
    if ([...$("cards").children].some((c) => c.dataset.unknown === u.id)) continue;
    const card = el("div", "card mailunknown"); card.dataset.unknown = u.id; card.setAttribute("role", "group");
    const txt = el("div", "t", `「${u.subject}」不确定有没有发出`);
    const note = el("div", "warn", "先在 Gmail 的「已发送」里看一下——没确认之前这封不会再发");
    const again = el("button", "btn", "再查一次"); again.type = "button";
    const no = el("button", "btn ghost", "我看过了，没发出"); no.type = "button";
    const acts = el("div", "acts"); acts.append(again, no);
    card.append(el("div", "k mono", "邮件 · 需要你确认"), txt, note, acts);
    const act = async (kind) => {
      again.disabled = no.disabled = true;
      const r = await fetch(`/api/mail/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: u.id }) }).then((x) => x.json()).catch(() => ({}));
      if (r.result === "sent") { card.remove(); hint(`「${esc(u.subject)}」已经发出了（在「已发送」里找到了）`); }
      else if (r.result === "not_sent") { card.remove(); hint(`记下了：「${esc(u.subject)}」没有发出，可以重新发`); }
      else { again.disabled = no.disabled = false; note.textContent = "还是没找到——可以过一会儿再查，或者你确认没发出"; }
    };
    again.onclick = () => act("recheck");
    no.onclick = () => act("resolve");
    $("cards").append(card);
  }
}
loadMailUnknown();
// PLAN_IMPROVE 1.3: a calendar create that may or may not have happened — the author looks in the calendar, then 「已查看」;
// until then the assistant won't propose the same title + time again
async function loadCalendarOpen() {
  const j = await fetch("/api/calendar/open").then((r) => r.json()).catch(() => ({ items: [] }));
  for (const u of j.items || []) {
    if ([...$("cards").children].some((c) => c.dataset.calopen === u.id)) continue;
    const card = el("div", "card mailunknown"); card.dataset.calopen = u.id; card.setAttribute("role", "group");
    const when = new Date(u.start); const label = isNaN(when) ? u.start : when.toLocaleString("zh-CN", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
    const ok = el("button", "btn", "已查看"); ok.type = "button";
    const acts = el("div", "acts"); acts.append(ok);
    card.append(el("div", "k mono", "日历 · 需要你确认"), el("div", "t", `「${u.title}」（${label}）不确定建没建成`), el("div", "warn", "先在 Google 日历里看一下——看过了点「已查看」，助理才会再提这个日程"), acts);
    ok.onclick = async () => { ok.disabled = true; await fetch("/api/calendar/checked", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: u.id }) }).catch(() => {}); card.remove(); hint("好的"); };
    $("cards").append(card);
  }
}
loadCalendarOpen();
// PLAN_IMPROVE 1.4: an export (Notion page / Google Doc / the 「Jarvis」 parent) whose create may or may not have happened
async function loadExportsOpen() {
  const j = await fetch("/api/exports/open").then((r) => r.json()).catch(() => ({ items: [] }));
  for (const u of j.items || []) {
    if ([...$("cards").children].some((c) => c.dataset.expopen === u.key)) continue;
    const where = u.svc === "notion" ? "Notion" : "Google 云端硬盘";
    const what = u.what === "parent" ? `「Jarvis」${u.svc === "notion" ? "页" : "文件夹"}` : `「${u.title}」`;
    const card = el("div", "card mailunknown"); card.dataset.expopen = u.key; card.setAttribute("role", "group");
    const ok = el("button", "btn", "我看过了"); ok.type = "button";
    const acts = el("div", "acts"); acts.append(ok);
    card.append(el("div", "k mono", `${where} · 需要你确认`), el("div", "t", `${what}不确定建没建成`), el("div", "warn", `先在 ${where} 里看一下——如果已经有了，删掉或留着都行；看过了点「我看过了」，下次导出才会新建`), acts);
    ok.onclick = async () => { ok.disabled = true; await fetch("/api/exports/checked", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: u.key }) }).catch(() => {}); card.remove(); hint("好的"); };
    $("cards").append(card);
  }
}
loadExportsOpen();
// PLAN_IMPROVE 13.3 (B1): a record that can't be read → one line on load, with one action (to 设置's 修复); nothing pops up
async function loadHealthHint(remaining = 15) {
  try {
    const r = await fetch("/api/health"); if (!r.ok) return;
    const j = await r.json();
    // 49 §5 ②: only what stops a conversation stays here (the voice check); the other notices are the rail's 设置 dot (nav.js)
    const failing = (j.checks || []).filter((c) => !c.ok && c.level !== "checking" && TALK_KEEPS.has(c.id));
    const first = failing[0];
    // docs/gohan/21 §3: one line with the other setup notices (not the hint row, which overlapped the examples at 390)
    showSetup("health", first ? { message: first.line, label: first.action?.label || "去处理", href: first.action?.href || "/connections#status", count: failing.length } : null);
    // keep looking while nothing shows (a cached "fine" can lag a file that just broke) AND while checks are still running
    // (the first problem by the fixed order may still be "checking" — a lesser one must not stay in front)
    if ((!first || j.checking) && remaining > 0) setTimeout(() => loadHealthHint(remaining - 1), 1500);
  } catch { /* an unavailable server is handled by the active request */ }
}
setTimeout(() => loadHealthHint(), 1600);
// 「还差 N 步设置完成」 is the rail's 设置 dot now (49 §5 ②; nav.js loadNotices) — a missing key still stops a turn here (stt / turn)
// F17 (PLAN_IMPROVE 1.6): the undo bar is a short LIST — one entry per execution (deduplicated), each with its own 撤销 and
// 10 s; the server keeps a handle until the page acknowledges it AFTER putting it on screen (a dropped response, an aborted
// click or a turn that timed out can't lose it — the page fetches it again)
const undoShown = new Set();
/** one row in the undo list (10 s), with its own 撤销 */
function addUndoRow(msg, onUndo) {
  const bar = $("undoBar");
  $("undoBtn")?.removeAttribute("id"); // the newest entry's button keeps the id
  const row = el2("span", "undorow");
  const b = el2("button", "btn ghost", "撤销"); b.type = "button"; b.id = "undoBtn";
  row.append(el2("span", "", msg), b);
  bar.append(row);
  bar.hidden = false;
  const drop = () => { row.remove(); if (!bar.querySelector(".undorow")) bar.hidden = true; };
  b.onclick = () => { drop(); onUndo(); };
  setTimeout(drop, 10_000);
}
function undoToast(msg, executionId) {
  if (!executionId || undoShown.has(executionId)) return;
  undoShown.add(executionId);
  addUndoRow(msg, async () => {
    try { await postAction("undo", { executionId }); hint("已撤销"); } catch (e) { hint(`<span class="err">没能撤销：${esc(e.message)}</span>`); }
  });
  postAction("ack", { ids: [executionId] }).catch(() => {}); // on screen now
}
// a reload shouldn't lose cards that are still waiting
if (sessionId) loadPending();

// PLAN_BROWSER P4 — pages the author sends from Chrome with our extension. The author's click was in the popup
// (读给我 / 存下来); here: an open conversation reads it at once, otherwise it waits as a card. Titles are page text:
// textContent only, never spoken by themselves.
// 49 §1.3 / §5 ⑤: a clip waiting is a card on the 工具 page now; its 「读给我」 comes back here as /?clip=<id>
const CLIP_ID = /^c_[0-9a-f]{16}$/;
async function readClip(id) {
  // wait for the current turn to finish (≤ 60 s) — a clip never interrupts the author
  for (let i = 0; i < 150 && !["listening", "idle"].includes(document.body.dataset.state); i++) await new Promise((r) => setTimeout(r, 400));
  const mine = ++turnSeq;
  lastAsk = "（从 Chrome 发来的网页）";
  hint(""); setState("thinking"); $("trace").innerHTML = "› 正在读你发来的网页…";
  let result;
  try {
    const r = await fetch("/api/clips/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, sessionId }) });
    result = await r.json();
    if (r.status === 409) { $("trace").innerHTML = ""; return mine === turnSeq ? listen() : undefined; } // another tab took it
    if (result.sessionId) { sessionId = result.sessionId; try { sessionStorage.setItem("sp_session", sessionId); } catch {} }
    if (result.error) throw new Error(result.error);
  } catch (e) {
    $("trace").innerHTML = ""; hint(`<span class="err">没能读这一页：${esc(e.message)}</span>`);
    loadPending();
    await replyHold;
    return mine === turnSeq ? listen() : undefined;
  }
  await replyHold;
  if (mine !== turnSeq) return;
  await applyResult(result, mine);
}
function clipSavedToast(ev) {
  addUndoRow(`已存好「${ev.title}」` + (ev.private ? "（私人页面——以后查文档时助理会读到）" : ""), async () => {
    const r = await fetch("/api/clips/undo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ saved: ev.saved }) }).catch(() => null);
    hint(r?.ok ? "已撤销，文档进了废纸篓" : `<span class="err">没能撤销</span>`);
  });
}
try {
  const es = new EventSource("/api/clips/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch { return; }
    if (ev.type === "saved") clipSavedToast(ev);
    // a conversation is open here: read it now (otherwise it waits on the 工具 page)
    else if (ev.type === "clip" && meter.stream && document.visibilityState === "visible") readClip(ev.id);
  };
} catch { /* no SSE */ }
// 「读给我」 on the 工具 page: only a value in the clip id format is read; anything else is ignored. The address is cleaned
// first, so a reload doesn't read it again.
{
  const q = new URLSearchParams(location.search);
  const id = q.get("clip");
  if (id !== null) {
    q.delete("clip");
    history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
    if (CLIP_ID.test(id)) readClip(id);
  }
}

// ---- 49 §1.4: 只说 / 看文字. The choice is remembered; switching never touches the conversation that is running. ----
const VIEW_KEY = "gohan.talkView";
let logLoaded = false;
function logTurn(role, text, extra = {}) {
  if (!text) return;
  const li = el2("li", `${role}${extra.muted ? " muted" : ""}`);
  const time = extra.at ? new Date(extra.at) : new Date();
  li.dataset.role = role; li.dataset.at = time.toISOString();
  li.append(el2("span", "who", `${role === "user" ? "你" : "Gohan"} · ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`), el2("p", "txt", text));
  $("logList").querySelector("li.empty")?.remove();
  $("logList").append(li);
  if (document.body.dataset.view === "text") $("log").scrollTop = $("log").scrollHeight;
}
async function loadToday() {
  logLoaded = true; // from here on each turn is added as it happens, also while the request below is out
  const since = Date.now() - 5000;
  const j = await fetch("/api/assistant/today").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const live = [...$("logList").querySelectorAll("li:not(.empty):not(.cardrow)")].map((li) => ({ role: li.dataset.role, text: li.querySelector(".txt")?.textContent || "", at: li.dataset.at }));
  const turns = j?.turns || [];
  $("logList").replaceChildren();
  for (const t of turns) logTurn(t.role, t.text, { at: t.at, muted: !!t.status });
  // a turn this page added while the request was out is kept unless the file already holds it (independent review of
  // 8018ea6, 5); a reply the file hides (status once) counts as held — its words are never put back
  const recent = turns.filter((t) => Date.parse(t.at) >= since);
  for (const l of live) {
    const i = recent.findIndex((t) => t.role === l.role && (t.text === l.text || (t.role === "assistant" && t.status === "once")));
    if (i >= 0) recent.splice(i, 1); else logTurn(l.role, l.text, { at: l.at });
  }
  if (!$("logList").children.length) $("logList").append(el2("li", "empty", j ? "今天还没有说过话" : "今天的对话没读出来"));
  else if (curCard) placeLogCard(); // a card shown before 看文字 was first opened
  $("log").scrollTop = $("log").scrollHeight;
}
function setView(v, save = true) {
  const view = v === "text" ? "text" : "voice";
  document.body.dataset.view = view;
  for (const b of $("viewToggle").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  if (save) { try { localStorage.setItem(VIEW_KEY, view); } catch {} }
  if (view === "text" && !logLoaded) loadToday();
  if (view === "text") $("log").scrollTop = $("log").scrollHeight;
  requestAnimationFrame(layoutStack);
  if (view === "voice") requestAnimationFrame(fitExamples); // 61 step 3: back from 看文字, the examples are measured again
  if (view === "voice") requestAnimationFrame(fitQuoteCard); // 61 step 6 (B3): and the 「原话」 card
}
$("viewToggle").addEventListener("click", (e) => { const b = e.target.closest("button[data-view]"); if (b) setView(b.dataset.view); });
setView((() => { try { return localStorage.getItem(VIEW_KEY); } catch { return null; } })(), false);
startTalkBeacon(() => state);
publishTalkState(state);

