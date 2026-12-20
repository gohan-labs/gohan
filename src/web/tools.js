// 工具 Tools (docs/gohan/49 §1.3): one block per service — connected or not, read from the existing status routes — with
// 「去连接」 into 设置 when it isn't. Below them: Chrome clips still waiting (moved from the 对话 page) and 「文档」
// (moved from 烂笔头; docs.js unchanged). 「最近用过什么」 history is not part of this step.
import { renderDocsList, renderDoc, leaveDocs } from "/docs.js";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
async function api(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || `request failed (${r.status})`);
  return j;
}
let toastTimer = null;
function toast(msg) {
  $("toastMsg").textContent = msg; $("toastUndo").hidden = true;
  $("toast").classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").classList.remove("show"), 1800);
}
const get = (p) => fetch(p).then((r) => (r.ok ? r.json() : null)).catch(() => null);

function block(id, title, on, stateText, lines, link) {
  const s = el("section", "card svc"); s.dataset.svc = id;
  // on === null: the status couldn't be read (49 design review S2) — said plainly, never 「没连上」
  const head = el("div", "head"); head.append(el("h3", "", title), on === null ? el("span", "state unknown", "读不到状态") : el("span", on ? "state" : "state off", (on ? "● " : "○ ") + stateText));
  s.append(head);
  for (const l of lines) s.append(typeof l === "string" ? el("p", "", l) : l);
  if (link) { const a = el("a", "", link.label); a.href = link.href; s.append(a); }
  return s;
}

async function renderServices() {
  const [g, notion, conn, clip] = await Promise.all([get("/api/google/status"), get("/api/notion/status"), get("/api/connections"), get("/api/clips/status")]);
  const items = new Set(g?.items || []);
  const google = (item) => (g ? !!g.linked && items.has(item) : null);
  const anthropic = conn ? !!conn.providers?.find((p) => p.id === "anthropic")?.connected : null;
  const paired = clip ? !!clip.paired : null;
  const fix = (on, l) => (on === false ? l : null);
  const docsLines = [el("p", "", "本机文档：可以用")];
  const docsLink = el("a", "", "打开文档"); docsLink.href = "#/docs"; docsLink.id = "openDocs"; docsLines.push(docsLink);
  docsLines.push(el("p", "", !notion ? "Notion：读不到状态" : notion.connected ? "Notion：已连接" : "Notion：还没连接"));
  docsLines.push(el("p", "", google("drive") === null ? "Google 云端硬盘：读不到状态" : google("drive") ? "Google 云端硬盘：已连接" : "Google 云端硬盘：还没连接"));
  const docsMissing = notion && !notion.connected ? { label: "去连接 Notion", href: "/connections#notion" } : google("drive") === false ? { label: "去连接 Google 云端硬盘", href: "/connections#google" } : null;
  $("services").replaceChildren(
    block("mail", "邮件", google("gmail"), google("gmail") ? "已连接" : "没连上", ["Gmail：查邮件、起草和发信（发之前都会问你）"], fix(google("gmail"), { label: "去连接", href: "/connections#google" })),
    block("calendar", "日程", google("calendar"), google("calendar") ? "已连接" : "没连上", ["Google 日历：查安排、加日程（加之前会问你）"], fix(google("calendar"), { label: "去连接", href: "/connections#google" })),
    block("docs", "文档", true, "本机可以用", docsLines, docsMissing),
    block("web", "搜索和网页", anthropic, anthropic ? "可以用" : "没连上", ["上网搜索、读你发来的网页"], fix(anthropic, { label: "去连接", href: "/connections#keys" })),
    block("clip", "Chrome 剪藏", paired, paired ? "已连接" : "没接上", ["在 Chrome 里看到好东西，一键发给 Gohan"], fix(paired, { label: "去连接", href: "/connections#clip" })),
  );
}

// ---- clips waiting (PLAN_BROWSER P4; moved from the 对话 page). Titles are page text: textContent only. ----
const CLIP_ID = /^c_[0-9a-f]{16}$/;
const shown = new Map();
function clipCard(c) {
  if (shown.has(c.id) || !CLIP_ID.test(String(c.id))) return;
  const card = el("div", "card clip"); card.dataset.clip = c.id; card.setAttribute("role", "group"); card.setAttribute("aria-label", "从 Chrome 发来的网页");
  const head = el("div", "k"); head.append(el("span", "", "从 Chrome 发来的网页"), el("span", "", c.host)); card.append(head);
  card.append(el("div", "", c.title || c.host));
  card.append(el("div", "warn", "读给我会把这页内容发给 Claude" + (c.private ? "——这像是你登录后的私人页面（邮件、消息、账户）" : "")));
  const acts = el("div", "acts");
  // 读给我: the 对话 page reads it (it needs a conversation) — 49 §5 ⑤
  const read = el("a", "btn amber", "读给我"); read.href = `/?clip=${encodeURIComponent(c.id)}`; read.style.display = "inline-flex"; read.style.alignItems = "center";
  const drop = el("button", "btn ghost", "丢掉"); drop.type = "button";
  // the card goes only once the server has dropped it (49 design review S2); a failure stays on the card, said plainly
  drop.onclick = async () => {
    drop.disabled = true; card.querySelector(".warnline")?.remove();
    const r = await fetch("/api/clips/discard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id }) }).catch(() => null);
    if (r?.ok) { card.remove(); shown.delete(c.id); paintEmpty(); return; }
    drop.disabled = false; card.append(el("span", "warnline", "没丢掉，再试一次"));
  };
  acts.append(read, drop); card.append(acts);
  shown.set(c.id, card);
  $("clips").querySelector(".dim")?.remove();
  $("clips").append(card);
}
function paintEmpty() { if (!shown.size && !$("clips").querySelector(".dim")) $("clips").append(el("div", "dim", "暂无")); }
function dropClip(id) { shown.get(id)?.remove(); shown.delete(id); paintEmpty(); }
async function loadClips() {
  const j = await get("/api/clips/list");
  if (!j) { $("clips").replaceChildren(el("div", "warnline", "读不到还没处理的网页")); return; }
  for (const c of j.clips || []) clipCard(c);
  paintEmpty();
}
try {
  const es = new EventSource("/api/clips/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch { return; }
    if (ev.type === "gone") dropClip(ev.id);
    else if (ev.type === "clip") clipCard(ev);
  };
} catch {}

// ---- routes: #/docs and #/doc/<id> show 「文档」; anything else, the services ----
async function route() {
  const h = decodeURIComponent(location.hash.slice(1) || "/");
  const docs = h === "/docs" || h.startsWith("/doc/");
  $("home").hidden = docs; $("view").hidden = !docs;
  if (!docs) { leaveDocs(); return; }
  try {
    if (h === "/docs") await renderDocsList($("view"), { api, toast });
    else await renderDoc($("view"), h.slice(5), { api, toast });
  } catch (e) { $("view").replaceChildren(el("div", "card empty", "出错了：" + e.message)); }
}
addEventListener("hashchange", route);
route();
renderServices();
loadClips();
