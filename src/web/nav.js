// Shared left rail (docs/gohan/49 §1.1, 45 §8): the four layers — 对话 Talk · 烂笔头 Ink · 工具 Tools · 任务 Tasks — with
// 设置 at the bottom, the current layer lit. Every product page carries it, tool pages too (/brief, /practice), so nothing
// is ever a dead end (the author once got stuck in practice and the brief viewer). Include on any page with:
//   <script type="module" src="/nav.js"></script>
// It can collapse to icons only (remembered in localStorage; a narrow window collapses it on its own).
// Two small signals ride on it:
//   · beside 对话: whether Gohan is listening. The microphone lives only on the 对话 page, so other pages learn its state
//     from an open 对话 tab in this browser (BroadcastChannel); with none open the dot says 「未在听」. No server state.
//   · beside 设置: the setup / health notices that don't stop a conversation (49 §5 ②) — one dot, the first notice as its
//     label, the link goes to its fix. The ones that do stop a conversation stay on the 对话 page (assistant.js).

import "/presence.js";

const ICON = {
  talk: '<path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 12h-2"/>',
  ink: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M9 9h6M9 13h4"/>',
  tools: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  tasks: '<path d="M4 6l2 2 3-3M4 13l2 2 3-3M12 7h8M12 14h8M12 19h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  fold: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
};
const svg = (k) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

export const LAYERS = [
  { id: "talk", href: "/", zh: "对话", en: "Talk", match: (p) => p === "/" || p.startsWith("/practice") },
  { id: "ink", href: "/ink", zh: "烂笔头", en: "Ink", match: (p) => p === "/ink" || p === "/wiki" },
  { id: "tools", href: "/tools", zh: "工具", en: "Tools", match: (p) => p === "/tools" },
  { id: "tasks", href: "/tasks", zh: "任务", en: "Tasks", match: (p) => p === "/tasks" },
];
const SETTINGS = { href: "/connections", match: (p) => p === "/connections" || p === "/settings" || p.startsWith("/brief") };

export const RAIL_KEY = "gohan.rail"; // "min" | "open"
export const NARROW_PX = 1000; // below this the rail shows icons only

const MIN = (h) => `${h} .rail .lbl,${h} .rail .brand b,${h} .rail .count{display:none}
${h} .rail{padding:16px 8px}
${h} .rail .top{flex-direction:column;padding:4px 0 18px 0;gap:10px}
${h} .rail a.item{justify-content:center;padding:8px 0}
${h} .rail .dot{left:auto;right:10px;top:8px}`;
const css = `
:root{--rail-w:216px}
html.rail-min{--rail-w:64px}
html.has-rail body{margin-left:var(--rail-w)}
.rail{position:fixed;z-index:60;left:0;top:0;bottom:0;width:var(--rail-w);box-sizing:border-box;padding:16px 10px;display:flex;flex-direction:column;gap:4px;
  background:#080b10;border-right:1px solid var(--line-soft);font-family:var(--sans);overflow:hidden auto}
.rail .top{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 4px 18px 8px;min-height:36px}
.rail .brand{display:flex;align-items:center;color:var(--ink);text-decoration:none}
.rail .fold{flex:none;width:36px;height:36px;border:0;border-radius:8px;background:transparent;color:var(--ink3);display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.rail .fold:hover{color:var(--ink);background:#111720}
.rail a.item{position:relative;display:flex;align-items:center;gap:12px;min-height:44px;padding:8px 12px;border-radius:10px;color:var(--ink2);text-decoration:none;white-space:nowrap}
.rail a.item:hover{color:var(--ink);background:#0e131b}
.rail a.item[aria-current="page"]{background:#131a24;color:var(--ink)}
.rail a.item[aria-current="page"] svg{color:var(--work)}
.rail a.item svg{flex:none}
.rail .lbl{display:flex;flex-direction:column;gap:2px;line-height:1.2}
.rail .zh{font-size:16px}
.rail .en{font-size:13px;color:var(--ink3);font-family:var(--mono);letter-spacing:.08em}
.rail .spacer{flex:1 1 auto}
.rail .dot{position:absolute;left:28px;top:10px;width:8px;height:8px;border-radius:50%;box-sizing:border-box}
.rail .talkdot{border:1px solid var(--ink3);background:transparent}
.rail .talkdot[data-talk="open"]{border-color:var(--ink2);background:var(--ink3)}
.rail .talkdot[data-talk="listening"],.rail .talkdot[data-talk="thinking"],.rail .talkdot[data-talk="speaking"]{border-color:var(--work);background:var(--work)}
.rail .setdot{background:var(--need);border:0}
.rail .setdot[hidden]{display:none}
.rail .count{margin-left:auto;font:13px/1 var(--mono);color:var(--need)}
.rail .count:empty{display:none}
.rail .vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
${MIN("html.rail-min")}
/* a narrow window collapses by CSS alone, so nothing is ever squeezed while a resize is still being handled */
@media (max-width:${NARROW_PX - 0.02}px){:root{--rail-w:64px}${MIN("html")} .rail .fold{display:none}}
.rail :focus-visible{outline:1px solid var(--work);outline-offset:2px}
`;

const here = location.pathname;
const embedded = new URLSearchParams(location.search).has("embed"); // shown inside the assistant scene

function readPref() { try { return localStorage.getItem(RAIL_KEY); } catch { return null; } } // unreadable → open
function writePref(v) { try { localStorage.setItem(RAIL_KEY, v); } catch {} }
function applyWidth() {
  const narrow = innerWidth < NARROW_PX;
  const min = narrow || readPref() === "min";
  document.documentElement.classList.toggle("rail-narrow", narrow);
  document.documentElement.classList.toggle("rail-min", min);
  const fold = document.getElementById("railFold");
  if (fold) { fold.setAttribute("aria-expanded", String(!min)); fold.setAttribute("aria-label", min ? "展开左栏" : "收起左栏"); fold.title = min ? "展开左栏" : "收起左栏"; }
}

function build() {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  document.documentElement.classList.add("has-rail");
  const nav = document.createElement("nav");
  nav.className = "rail";
  nav.id = "rail";
  nav.setAttribute("aria-label", "主导航");
  nav.innerHTML =
    `<div class="top"><a class="brand" href="/" aria-label="回到对话"><span class="wordmark"><svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="20" fill="#151619"/><path d="M10 32h8l6-18 8 36 8-30 6 12h8" fill="none" stroke="#eef3e6" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg><b>gohan<i>.</i></b></span></a>` +
    `<button class="fold" id="railFold" type="button">${svg("fold")}</button></div>` +
    LAYERS.map((l) => `<a class="item" data-layer="${l.id}" href="${l.href}"${l.match(here) ? ' aria-current="page"' : ""} title="${l.zh} ${l.en}">${svg(l.id)}` +
      (l.id === "talk" ? `<span class="dot talkdot" id="talkDot" data-talk="none" aria-hidden="true"></span>` : "") +
      `<span class="lbl"><span class="zh">${l.zh}</span><span class="en">${l.en}</span></span>` +
      (l.id === "talk" ? `<span class="vh" id="talkDotText">未在听</span>` : "") + `</a>`).join("") +
    `<div class="spacer"></div>` +
    `<a class="item" data-layer="settings" id="railSettings" href="${SETTINGS.href}"${SETTINGS.match(here) ? ' aria-current="page"' : ""} title="设置">${svg("settings")}` +
    `<span class="dot setdot" id="setDot" hidden aria-hidden="true"></span><span class="lbl"><span class="zh">设置</span></span><span class="count" id="setCount"></span><span class="vh" id="setDotText"></span></a>`;
  document.body.prepend(nav);
  document.getElementById("railFold").onclick = () => { writePref(document.documentElement.classList.contains("rail-min") ? "open" : "min"); applyWidth(); dispatchEvent(new Event("resize")); };
  applyWidth();
  addEventListener("resize", applyWidth);
}

// ---- 对话 state: the 对话 page publishes, every page shows ----
const TALK_TEXT = { none: "未在听", open: "对话页开着，没在听", listening: "正在听", thinking: "正在想", speaking: "正在说" };
const STALE_MS = 6000;
let channel = null;
try { channel = new BroadcastChannel("gohan-talk"); } catch {}
let remote = null; // { state, at } from another tab's 对话 page
let local = null; // this tab's own 对话 page
function showTalk() {
  const dot = document.getElementById("talkDot");
  if (!dot) return;
  const live = remote && Date.now() - remote.at < STALE_MS ? remote.state : null;
  const order = ["listening", "speaking", "thinking", "idle"];
  const states = [local, live].filter(Boolean).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const s = states[0] ? (states[0] === "idle" ? "open" : states[0]) : "none";
  dot.dataset.talk = s;
  document.getElementById("talkDotText").textContent = TALK_TEXT[s];
  const item = dot.closest("a"); if (item) item.title = `对话 Talk · ${TALK_TEXT[s]}`;
}
if (channel) channel.onmessage = (m) => {
  const d = m.data || {};
  if (d.type === "state" && typeof d.state === "string") remote = { state: d.state, at: Date.now() };
  else if (d.type === "gone") remote = null;
  showTalk();
};
setInterval(showTalk, 2000);

/** Called by the 对话 page (assistant.js) on every state change; it also re-announces itself while open. */
export function publishTalkState(state) {
  local = state;
  try { channel?.postMessage({ type: "state", state }); } catch {}
  showTalk();
}
let beat = null;
export function startTalkBeacon(getState) {
  if (beat) return;
  beat = setInterval(() => { try { channel?.postMessage({ type: "state", state: getState() }); } catch {} }, 2000);
  addEventListener("pagehide", () => { try { channel?.postMessage({ type: "gone" }); } catch {} });
}

// ---- 设置 dot: notices that don't stop a conversation (49 §5 ②; the 对话 page keeps the voice check and live failures) ----
export const TALK_KEEPS = new Set(["voice"]);
async function loadNotices(remaining = 15) {
  try {
    const [h, s] = await Promise.all([
      fetch("/api/health").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch("/api/setup").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    const notices = [];
    if (s && s.home && !s.complete && s.remaining) notices.push({ line: `还差 ${s.remaining} 步设置完成`, href: "/connections#setup" });
    for (const c of h?.checks || []) if (!c.ok && c.level !== "checking" && !TALK_KEEPS.has(c.id)) notices.push({ line: c.line, href: c.action?.href || "/connections#status" });
    showNotices(notices);
    if (h?.checking && remaining > 0) setTimeout(() => loadNotices(remaining - 1), 1500);
  } catch {}
}
function showNotices(list) {
  const link = document.getElementById("railSettings");
  if (!link) return;
  const dot = document.getElementById("setDot");
  dot.hidden = !list.length;
  document.getElementById("setCount").textContent = list.length ? String(list.length) : "";
  document.getElementById("setDotText").textContent = list.length ? `有 ${list.length} 项需要处理：${list[0].line}` : "";
  link.title = list.length ? `设置 · ${list[0].line}${list.length > 1 ? ` · 还有 ${list.length - 1} 项` : ""}` : "设置";
  link.dataset.notices = String(list.length);
  // the link stays in 设置: the first notice's own section when it is one (#setup, #google…), else 需要处理 (#status)
  link.href = !list.length ? SETTINGS.href : /^\/connections(#[a-z-]+)?$/.test(list[0].href) ? list[0].href : "/connections#status";
}

if (!embedded) {
  build();
  showTalk();
  setTimeout(() => loadNotices(), 1200);
}
