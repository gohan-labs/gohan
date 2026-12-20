// Jarvis 剪藏 (PLAN_BROWSER P4). Runs only when the author clicks the toolbar icon (activeTab): reads THAT tab once,
// sends it to the author's own assistant on this Mac. No host permissions — the assistant answers CORS for this
// extension's origin only, and no cookie is ever sent.
const SERVER = "http://127.0.0.1:4321";
const MAX_BYTES = 5_500_000;
const $ = (id) => document.getElementById(id);
const PRIVATE_HOSTS = /(^|\.)(mail\.google\.com|outlook\.(live|office)\.com|mail\.qq\.com|mail\.163\.com|web\.whatsapp\.com|wx\.qq\.com|web\.wechat\.com|app\.slack\.com|messages\.google\.com|paypal\.com|alipay\.com)$|bank/i;
const PRIVATE_PATH = /(^|\/)(inbox|messages?|messaging|chat|dm|direct|settings|account|billing|notifications)(\/|$)/i;

function say(text, cls = "note") { const m = $("msg"); m.textContent = text; m.className = cls; m.hidden = false; }

/** Runs IN the page (isolated world) and only RETURNS data: the DOM without scripts, hidden inputs (CSRF tokens),
 * inline app state; the visible text; the selection. */
function collect() {
  // Some sites lay the page the author sees over the app in a same-origin iframe (LinkedIn's news stories open in a
  // full-size `/preload/` frame above the feed): read the frame that covers the middle of the window.
  let d = document;
  for (let i = 0; i < 3; i++) {
    const w = d.defaultView;
    const el = d.elementFromPoint(w.innerWidth / 2, w.innerHeight / 2);
    if (!el || el.tagName !== "IFRAME") break;
    let inner = null;
    try { inner = el.contentDocument; } catch { inner = null; }
    const r = el.getBoundingClientRect();
    if (!inner || !inner.body || r.width * r.height < 0.5 * w.innerWidth * w.innerHeight) break;
    d = inner;
  }
  const doc = d.documentElement.cloneNode(true);
  doc.querySelectorAll("script, style, noscript, template, iframe, input[type=hidden], meta, link, svg, canvas, object, embed").forEach((e) => e.remove());
  return {
    url: location.href,
    title: String(document.title || "").slice(0, 300),
    html: doc.outerHTML,
    text: String((d.body && d.body.innerText) || "").slice(0, 200000),
    selection: String(d.defaultView.getSelection ? d.defaultView.getSelection() : "").slice(0, 20000),
  };
}

async function activeTab() { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return t; }
function sendable(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return false; // the assistant itself
    if (/^chrome\.google\.com$|^chromewebstore\.google\.com$/.test(u.hostname)) return false;
    return true;
  } catch { return false; }
}
function bytes(s) { return new TextEncoder().encode(s).length; }

async function post(path, body, token) {
  const r = await fetch(SERVER + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body), credentials: "omit" });
  let j = {}; try { j = await r.json(); } catch { /* empty */ }
  return { status: r.status, j };
}

async function send(action) {
  const { token } = await chrome.storage.local.get("token");
  const tab = await activeTab();
  $("readBtn").disabled = $("saveBtn").disabled = true;
  say("正在读这一页…");
  let data;
  try { [{ result: data }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collect }); }
  catch { return say("这一页读不了（浏览器不允许扩展读它）", "err"); }
  const onlySelection = !$("selRow").hidden && $("onlySel").checked;
  let body = { action, ...data, onlySelection, version: chrome.runtime.getManifest().version };
  while (bytes(JSON.stringify(body)) > MAX_BYTES && body.html.length > 1000) body.html = body.html.slice(0, Math.floor(body.html.length * 0.7));
  let r;
  try { r = await post("/api/clip", body, token); }
  catch { return say("连不上助理——助理在这台电脑上运行吗？", "err"); }
  if (r.status === 401 || r.status === 403) { await chrome.storage.local.remove("token"); return say("需要重新连接：在助理的「设置」里点「连接 Chrome 扩展」。", "err"); }
  if (r.status === 429) return say("这一小时发得太多了，过一会儿再发。", "err");
  if (r.status !== 200) return say(r.j.error || `出错了（${r.status}）`, "err");
  if (r.j.update) say(`扩展要更新：打开 chrome://extensions，点助理剪藏扩展的刷新按钮（新版名称 Gohan 剪藏）。`, "warn");
  if (action === "save") return say(`已存好「${r.j.title}」（在助理里可以撤销）`, "ok");
  say(r.j.pages ? "已发给助理，助理马上读给你。" : "助理没打开——1 小时内打开助理就能看到这一页。", "ok");
}

async function pair() {
  const code = $("code").value.trim();
  if (!/^\d{6}$/.test(code)) return say("请输入 6 位数字", "err");
  $("pairBtn").disabled = true;
  let r;
  try { r = await post("/api/clip/pair", { code }); }
  catch { $("pairBtn").disabled = false; return say("连不上助理——先在助理里点「连接 Chrome 扩展」。", "err"); }
  $("pairBtn").disabled = false;
  if (r.status !== 200 || !r.j.token) return say(r.j.error || "连接没成功", "err");
  await chrome.storage.local.set({ token: r.j.token });
  say("已连接。", "ok");
  await show();
}

async function show() {
  const { token } = await chrome.storage.local.get("token");
  $("pairView").hidden = !!token;
  $("pageView").hidden = !token;
  if (!token) return;
  const tab = await activeTab();
  if (!tab || !sendable(tab.url || "")) { $("pageView").hidden = true; return say("这一页不能发（浏览器自己的页面、本地文件或助理本身）。"); }
  const u = new URL(tab.url);
  $("title").textContent = tab.title || u.hostname;
  $("host").textContent = u.hostname + u.pathname;
  $("privateWarn").hidden = !(PRIVATE_HOSTS.test(u.hostname) || /^accounts?\./.test(u.hostname) || PRIVATE_PATH.test(u.pathname));
  try {
    const [{ result: sel }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => String(window.getSelection ? window.getSelection() : "").trim().length });
    $("selRow").hidden = !sel;
  } catch { $("selRow").hidden = true; }
}

$("pairBtn").onclick = pair;
$("code").addEventListener("keydown", (e) => { if (e.key === "Enter") pair(); });
$("readBtn").onclick = () => send("read");
$("saveBtn").onclick = () => send("save");
$("cancelBtn").onclick = () => window.close();
show();
