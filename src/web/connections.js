// 设置 (docs/gohan/16 A7, 21): paste a key, have it checked, and it goes to the Keychain. A key is never sent back here.
const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

async function call(path, body) {
  try {
    const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return await r.json();
  } catch {
    return { error: "连不上 Gohan，请稍后再试。" };
  }
}
// 第一次设置 (21 §21): its state is used by 需要处理 and refreshed after a key, a project 「确认」, Google or the
// subscription tick changes; drawn by renderSetup (below), started here so it loads alongside everything else
let setupState = null, setupRender = 0, setupTimer = null;
const setupFirst = renderSetup();

function stateText(p) {
  if (p.managed) return "已连接 · 由 .env 管理";
  if (p.connected) return `已连接 · 密钥末 4 位 ${p.last4}${p.region ? ` · ${p.region}` : ""}`;
  return "没有连接";
}

// The error stays until the action succeeds: it is part of the card, not a message that times out.
// docs/gohan/21 §2 (step 3): connected = one line (state, last 4) with 更换密钥 / 断开, the purpose behind 「做什么、数据去哪」;
// not connected = the purpose in full (she reads where her data goes before she pastes a key); optional and not
// connected = the purpose and 「连接」, which opens the form.
function card(p) {
  const box = el("section", `card${p.connected ? " on" : ""}`);
  box.dataset.provider = p.id;
  const head = el("div", "head");
  head.append(el("h2", "", p.label), el("span", `state ${p.connected ? "ok" : p.required ? "need" : "off"}`, stateText(p)));
  box.append(head);
  const purpose = () => { const d = el("details", "purpose"); d.append(el("summary", "", "做什么、数据去哪"), el("p", "muted", p.purpose)); return d; };
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert");
  alert.hidden = true;
  const fail = (message) => { alert.textContent = message; alert.hidden = false; };

  if (p.managed) { box.append(purpose(), el("p", "why", "这一项写在 .env 里，要在这里修改，先从 .env 删掉这一行再重启 Gohan。")); return box; }

  const link = el("a", "", "打开官方页面获取密钥");
  link.href = p.keyUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const form = el("form", "fields");
  const keyLabel = el("label", "", p.connected ? "新的密钥" : "密钥");
  const key = el("input");
  key.type = "password";
  key.autocomplete = "off";
  key.name = `${p.id}-key`;
  keyLabel.append(key);
  form.append(keyLabel);
  let region = null;
  if (p.needsRegion) {
    const regionLabel = el("label", "region", "区域");
    region = el("input");
    region.placeholder = "eastus";
    region.autocomplete = "off";
    region.name = `${p.id}-region`;
    regionLabel.append(region);
    form.append(regionLabel);
  }
  const go = el("button", "", p.connected ? "检查并更换" : "连接");
  go.type = "submit";
  form.append(go);
  form.onsubmit = async (e) => {
    e.preventDefault();
    go.disabled = true;
    const label = go.textContent;
    go.textContent = "正在检查…";
    const r = await call("/api/connections/connect", { id: p.id, key: key.value, region: region?.value });
    key.value = "";
    go.disabled = false;
    go.textContent = label;
    if (r.error) fail(r.error); else { render(r); refreshSetup(); }
  };
  const keyArea = el("div", "keyarea");
  keyArea.append(link, form);

  if (p.connected) {
    const acts = el("div", "acts");
    const change = el("button", "quiet", "更换密钥");
    change.type = "button";
    change.className = "quiet change";
    keyArea.hidden = true;
    change.onclick = () => { keyArea.hidden = !keyArea.hidden; if (!keyArea.hidden) key.focus(); };
    const off = el("button", "quiet", "断开");
    off.type = "button";
    off.className = "quiet off";
    off.onclick = async () => {
      off.disabled = true;
      const r = await call("/api/connections/disconnect", { id: p.id });
      off.disabled = false;
      if (r.error) fail(r.error); else { render(r); refreshSetup(); }
    };
    acts.append(change, off);
    box.append(acts, keyArea, purpose(), alert);
    return box;
  }
  box.append(el("p", "muted", p.purpose));
  if (p.note) box.append(el("p", "why note", p.note));
  if (!p.required) { // optional: the purpose, then 「连接」 opens the form
    const open = el("button", "", "连接");
    open.type = "button";
    open.className = "reveal";
    keyArea.hidden = true;
    open.onclick = () => { open.hidden = true; keyArea.hidden = false; key.focus(); };
    box.append(open);
  }
  box.append(keyArea, alert);
  return box;
}

function render(s) {
  $("required").replaceChildren(...s.providers.filter((p) => p.required).map(card));
  $("optional").replaceChildren(...s.providers.filter((p) => !p.required).map(card));
  $("pageAlert").hidden = !s.storeError;
  $("pageAlert").textContent = s.storeError ?? "";
  // 21 §23.3: 「开始使用 Gohan」 and what's missing only while first-time setup isn't finished (then the checklist says it)
  const inSetup = !setupState || !setupState.complete;
  $("start").hidden = !s.ready || !inSetup;
  const missing = s.providers.filter((p) => p.required && !p.connected).map((p) => p.label);
  $("remaining").textContent = missing.length && !setupState ? `还需要连接：${missing.join("、")}` : "";
}

function agentCard(a) {
  const box = el("section", `card${a.state === "ready" ? " on" : ""}`);
  box.dataset.agent = a.id;
  const head = el("div", "head");
  head.append(el("h2", "", a.label), el("span", `state ${a.state === "ready" ? "ok" : a.state === "off" ? "off" : "need"}`, a.state === "ready" ? "可以使用" : a.state === "off" ? "不使用" : "未就绪"));
  box.append(head, el("p", "muted", a.message));
  if (a.state === "ready") {
    const link = el("a", "", "选择允许工作的项目");
    link.href = "#projects";
    box.append(link);
  }
  if (a.id === "codex" && a.reverify && a.reverify.offered) box.append(reverifyBox(a.reverify.running));
  return box;
}

// ---- 「重新验证」 (docs/gohan/40 §3): the same check as `npm run probe:codex`, run by the server in the background after an
// in-page confirm; the page polls its status. Offered only where agents run (the server leaves it out in a test copy).
let reverifyTimer = null;
/** the server's check, or one started from the terminal (`npm run probe:codex` writes the same status) */
const busy = (st) => !!st && (st.running === true || (!!st.status && st.status.state === "running"));
function reverifyBox(running) {
  const box = el("div", "reverify");
  const line = el("p", "muted reverifyStatus");
  line.setAttribute("aria-live", "polite");
  const go = el("button", "quiet", "重新验证");
  go.type = "button"; go.className = "quiet reverifyGo";
  const acts = el("div", "acts"); acts.append(go);
  const hint = el("p", "why reverifyHint", "先在下方勾选「允许 Gohan 用我的订阅调用 Claude Code 和 Codex」，再点「重新验证」。");
  hint.hidden = true;
  const show = (st) => {
    if (st && !st.off) hint.hidden = st.subscription !== false;
    if (!st || st.off) { line.textContent = ""; go.hidden = false; return; }
    const s = st.status;
    if (busy(st)) { line.className = "muted reverifyStatus"; line.textContent = "正在验证…（可以离开这个页面）"; go.hidden = true; return; }
    go.hidden = false;
    if (!s) { line.textContent = ""; return; }
    const when = String(s.at || "").slice(0, 16).replace("T", " ");
    if (s.state === "interrupted") { line.className = "muted reverifyStatus"; line.textContent = `上次验证（${when}）没做完就被中断了，Codex 维持验证前的状态。需要的话再点一次「重新验证」。`; return; }
    if (s.state === "passed") {
      line.className = "muted reverifyStatus";
      // docs/gohan/41: a pass's caveats (a 退路 use, /tmp) and what Codex skipped by name stay visible
      line.textContent = `验证通过（${when}）：${s.version || "Codex"} · 模型 ${s.model || "—"}${s.note ? `。注意：${s.note}` : ""}`;
      // proven through a link vs passed on the deny list alone — never under one heading (review of 41)
      for (const [list, title] of [[s.viaLink, "由链接证明"], [s.byDenyList, "靠禁止名单（没有实际试过）"]]) {
        if (!Array.isArray(list) || !list.length) continue;
        const d = el("details", "reverifyDetails");
        d.append(el("summary", "", `${title}（${list.length} 项）`), ...list.map((x) => el("p", "muted", String(x))));
        line.append(d);
      }
    }
    else if (s.state === "failed") {
      line.className = "alert reverifyStatus";
      line.textContent = `验证没通过（${when}），Codex 现在不可用：${s.reason || "原因没有记下"}。详细记录在 Gohan 数据目录的 agents/codex-probe-*.log。`;
      if (Array.isArray(s.details) && s.details.length) {
        const d = el("details", "reverifyDetails");
        d.append(el("summary", "", `逐项看（${s.details.length} 项）`), ...s.details.map((x) => el("p", "muted", String(x))));
        line.append(d);
      }
    }
  };
  const poll = async () => {
    clearTimeout(reverifyTimer);
    const st = await call("/api/codex/reverify");
    if (st.error) return;
    show(st);
    if (busy(st)) { box.dataset.wasRunning = "1"; reverifyTimer = setTimeout(poll, 3000); }
    // a check that just ended changes Codex's state everywhere on this page: the card, and 第一次设置 / 需要处理 (11-26: step
    // 2 still said 「Codex还要做一次安全验证」 after a pass until the page was reloaded)
    else if (box.dataset.wasRunning === "1") { box.dataset.wasRunning = ""; await refreshAgents(); refreshSetup(); }
  };
  go.onclick = () => {
    if (box.querySelector(".confirm")) return;
    const ask = el("div", "confirm");
    ask.append(el("p", "", "会用你的 ChatGPT 订阅跑两次简短测试，约几分钟。"));
    const yes = el("button", "", "开始验证");
    yes.type = "button"; yes.className = "reverifyYes";
    const no = el("button", "quiet", "取消");
    no.type = "button";
    no.onclick = () => ask.remove();
    yes.onclick = async () => {
      yes.disabled = true;
      const r = await call("/api/codex/reverify", {});
      ask.remove();
      if (r.error && !r.running) { line.className = "alert reverifyStatus"; line.textContent = r.error; return; }
      box.dataset.wasRunning = "1";
      show(r); await poll();
    };
    const row = el("div", "acts"); row.append(yes, no); ask.append(row);
    box.append(ask);
  };
  box.append(line, hint, acts);
  if (running) box.dataset.wasRunning = "1";
  void poll();
  return box;
}
async function refreshAgents() {
  const agents = await call("/api/connections/agents");
  if (agents.agents) $("agentCards").replaceChildren(...agents.agents.map(agentCard));
}

const first = await call("/api/connections");
if (first.error) { $("pageAlert").textContent = first.error; $("pageAlert").hidden = false; } else render(first);

await refreshAgents();

// ---- 项目授权 (docs/gohan/16 §3 + §13 B1–B5; redesigned in docs/gohan/21 §5.2, §17, §17.1). Three things per project:
// 读取 = when she asks, Claude Code reads (read-only) what the answer needs and sends it to the AI — plain folders too;
// 每晚整理 = project memory: her Claude Code / Codex records, distilled by the AI at 23:00, kept on this Mac;
// 允许修改 = git projects only, needs the subscription tick, confirmed in the row before it is switched on.
// The first time (no 授权方式 stored yet) is one 「确认」; after that every switch saves as it changes, one project per
// request, read and memory always written together (a read grant without a memory record would pull memory along).
// Forbidden folders are shown with no switches; the server refuses them too. Gohan's own code is never pre-ticked.
/** the daily caps the server reports (agents.ts limitsLine says the same); nothing when it didn't say */
function limitsText(l) {
  const ok = (n) => Number.isInteger(n) && n >= 0;
  return l && ok(l.perDay) && ok(l.relaysPerDay) ? `每天最多 ${l.perDay} 个任务、${l.relaysPerDay} 次接力；` : "";
}
function opt(cls, text, checked, disabled) {
  const l = el("label", `opt${disabled ? " off" : ""}`);
  const b = el("input");
  b.type = "checkbox"; b.className = cls; b.checked = checked; b.disabled = !!disabled;
  l.append(b, document.createTextNode(text));
  return { l, b };
}
function radio(name, value, text, checked) {
  const l = el("label", "opt");
  const b = el("input");
  b.type = "radio"; b.name = name; b.value = value; b.checked = checked;
  l.append(b, document.createTextNode(text));
  return l;
}
/** what the project's own Claude Code setup brings, in plain words, where she grants it (25 A 6.3; the probe in 21 §16) */
function surfaceText(x) {
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  if (!n(x.hooks) && !n(x.mcp) && !n(x.allowRules)) return null;
  return `这个项目自己带了钩子 ${n(x.hooks)} 个、MCP 插件 ${n(x.mcp)} 个、自动允许规则 ${n(x.allowRules)} 条。Gohan 启动任务时不加载这些钩子和插件，自动允许规则也不会放宽 Gohan 的限制。`;
}
const WHEN_OFF = {
  read: "已关掉读取：新的任务不再读这个项目；正在进行的会做完；已经读过的不会撤销。",
  memory: "已关掉每晚整理：下一次整理起不再整理这个项目（正在进行的那次会做完）；已经整理进维基的不删，除非你选删除。",
  change: "已关掉修改：新的任务不能改这个项目；正在进行的会做完，它的改动仍要你点「合并」才会进项目。",
};
// saves run one at a time, in click order; the list is redrawn from the server only when the queue is empty
let saveChain = Promise.resolve(), saving = 0;
function enqueue(job) { saving++; const p = saveChain.then(job).finally(() => { saving--; }); saveChain = p.catch(() => {}); return p; }
const rowNotes = new Map(); // id → the last message on that row, kept across a redraw for a few seconds
const purgeOffers = new Set(); // projects switched fully off that may have collected records — offered across redraws
let projectState = null;

// ---- 订阅同意 (docs/gohan/19 S2-3; moved to 「Claude Code 和 Codex」 in 21 §17): always shown, never folded, its own
// status line; drawn even when there are no projects or the consent file is broken (then it says why it can't change).
function renderSubscription(j) {
  const box = $("subscriptionBox");
  const sub = el("div", "subscription");
  sub.id = "subscription";
  const allowed = !!(j && j.subscription && j.subscription.allowed);
  const mark = el("span", "mark", "已允许程序调用你的订阅");
  mark.id = "subscriptionMark";
  mark.hidden = !allowed;
  sub.append(mark,
    el("p", "", "让 Claude Code 或 Codex 查项目、改文件、互相审查时，Gohan 会用你的 Claude、ChatGPT 订阅由程序调用它们。订阅条款对程序调用有限制，账号可能因此受限。"),
    // docs/gohan/69a §1.3
    el("p", "", "如果你电脑上的 Claude Code 设成用 API 密钥，就按 API 用量计费，Gohan 每次开始前会先问你。"),
    // docs/gohan/19 re-review S3-d: the caps in force, from the server — never a number written here
    el("p", "muted", `${limitsText(j && j.subscription && j.subscription.limits)}只在你提出时运行，不会在没人时自己跑。不勾也能用 Gohan 的其他功能。`));
  const tick = opt("subscription", "我知道这个风险，允许 Gohan 用我的订阅调用 Claude Code 和 Codex", allowed, !j || !!j.error || !!j.consentBroken);
  const status = el("p", "muted");
  status.setAttribute("role", "status");
  const say = (t, bad) => { status.className = bad ? "alert" : "muted"; status.textContent = t; };
  if (!j || j.error) say(j && j.error ? j.error : "连不上 Gohan，请稍后再试。", true);
  else if (j.consentBroken) say(j.consentBroken, true);
  tick.b.onchange = async () => {
    tick.b.disabled = true;
    const r = await call("/api/sources/subscription", { allowed: tick.b.checked });
    tick.b.disabled = false;
    if (r.error) { tick.b.checked = !tick.b.checked; say(r.error, true); return; }
    mark.hidden = !tick.b.checked;
    say(tick.b.checked ? "已允许：用到时 Gohan 会用你的订阅调用 Claude Code 和 Codex" : "已关闭：Gohan 不再调用 Claude Code 和 Codex，正在进行和排队的任务已经停止");
    if (projectState) { projectState.subscription = { ...(projectState.subscription || {}), allowed: tick.b.checked }; enqueue(async () => renderProjects(projectState)); }
    refreshSetup();
    void refreshAgents(); // the 「重新验证」 hint depends on this tick
  };
  sub.append(tick.l, el("p", "why", "取消后立即生效：正在进行和排队的任务会停止，以后的任务不会再启动；已经做完的不会撤销。"), status);
  box.replaceChildren(sub);
}

function renderProjects(j) {
  projectState = j;
  const box = $("projects");
  const head = el("h2", "", "项目授权");
  head.id = "projectsTitle";
  if (j.consentBroken) { const a = el("p", "alert", j.consentBroken); a.setAttribute("role", "alert"); box.replaceChildren(head, a); return; }
  const list = j.sources || [];
  if (!list.length) { box.replaceChildren(head, el("p", "muted", "还没有找到你用 Claude Code 做过的项目。")); return; }
  // first time = no 授权方式 stored yet (21 §17.1 S2-3: a 总是允许 from a chat card doesn't count as having decided)
  const first = !j.policy;
  const subOn = !!(j.subscription && j.subscription.allowed);
  const usable = list.filter((s) => !s.forbidden && !s.own); // her projects: not the forbidden folders, not Gohan itself
  const status = el("p", "muted");
  status.setAttribute("role", "status");
  const say = (t, bad) => { status.className = bad ? "alert" : "muted"; status.textContent = t; };
  const notice = el("div", "notice");
  notice.id = "projectsNotice";
  notice.append(el("p", "", "你提问时，Gohan 只读回答需要的内容，并发给 AI 处理。每晚整理会用 AI 把项目进展整理成记忆，结果只保存在这台电脑上（会使用你的 API 额度）。修改文件、发信、建日程每次都要你确认。"));
  // 21 §23.3 S2-1: the count is HER projects; Gohan's own code, if listed, is said apart (not read unless she ticks it)
  const own = list.some((s) => s.own);
  const nodes = [head, el("p", "", `${usable.length ? `Gohan 找到了 ${usable.length} 个你的项目。` : "还没有找到你的项目。"}${own ? "另外列出了 Gohan 自己的程序，默认不读。" : ""}`), notice];
  const pol = j.policy;
  const scope = el("div", "scope");
  scope.append(radio("scope", "all", "全部项目，包括以后新建的", !!pol && pol.scope === "all"), radio("scope", "some", "只选下面勾上的（以后新建的项目，用到时在对话里先问你）", !!pol && pol.scope === "some"));
  const scopeAsk = el("div", "confirm");
  scopeAsk.hidden = true;
  const nightDefault = pol ? pol.memory : true; // 16 §13 (11-10): ticked the first time
  const night = opt("night", "以后新建的项目默认每晚 11 点用 AI 整理成记忆（结果只保存在这台电脑上，会使用你的 API 额度）", nightDefault, false);
  nodes.push(scope, scopeAsk, night.l);
  const ul = el("ul", "plist");
  const rows = [];
  for (const s of list) {
    const r = projectRow(s, { first, nightDefault, subOn });
    rows.push(r);
    ul.append(r.li);
  }
  nodes.push(ul);

  if (first) {
    // the master switch, before the first 确认 only: it ticks / clears the rows nobody has decided yet (never Gohan's own)
    night.b.onchange = () => { for (const r of rows) if (r.mem && r.s.decision === "undecided" && !r.s.memoryExplicit && !r.s.own) r.mem.checked = night.b.checked; };
    // integration review S3 (11-11): unticking 「读取」 of an undecided project also unticks its 「整理」 — otherwise the
    // nightly would still collect a project she just took out
    for (const r of rows) if (r.read && r.mem && r.s.decision === "undecided") r.read.addEventListener("change", () => { if (!r.read.checked) r.mem.checked = false; });
    const save = el("button", "", "确认");
    save.type = "button";
    save.onclick = async () => {
      const pick = scope.querySelector("input[name=scope]:checked");
      if (!pick) { say("先选一种：全部项目，或只选下面勾上的。", true); return; }
      const choice = { all: pick.value === "all" };
      const grant = [], deny = [], memoryOn = [], memoryOff = [];
      for (const r of rows) {
        if (!r.read) continue;
        const s = r.s;
        if (r.read.checked) grant.push(s.id);
        // with "all", an unticked project is refused explicitly (later ones would be added otherwise); with "some", an
        // undecided one stays undecided — the assistant asks in the conversation
        else if (s.decision !== "undecided" || choice.all) deny.push(s.id);
        // memory is written whenever it isn't on record yet for a project not granted (it would follow the read grant)
        const was = s.decision !== "granted" && !s.memoryExplicit ? null : s.memory;
        if (r.mem.checked !== was && (r.read.checked || r.mem.checked || was !== null)) (r.mem.checked ? memoryOn : memoryOff).push(s.id);
      }
      save.disabled = true;
      const res = await call("/api/sources/consent", { policy: { scope: choice.all ? "all" : "some", memory: night.b.checked }, grant, deny, memoryOn, memoryOff });
      save.disabled = false;
      if (res.error) { say(res.error, true); return; }
      renderProjects(res);
      refreshSetup();
      const n = (res.sources || []).filter((x) => x.decision === "granted").length;
      $("projects").querySelector(":scope > [role=status]").textContent = `已保存：可以读取 ${n} 个项目`;
    };
    const acts = el("div", "fields");
    acts.append(save);
    nodes.push(acts, status);
    box.replaceChildren(...nodes);
    return;
  }

  // after the first 确认: 授权方式 and the default save as they change. The scope she chose is remembered at the click —
  // never read back from the last drawing (review of b3d2769, S1: a queued default save could otherwise send "all" again)
  let savedScope = pol.scope;
  // …and the default, too: both are taken at the click, never when the queued request finally goes out (review of a7fb2e2, S1)
  const savePolicy = (scopeValue, memValue = night.b.checked) => { savedScope = scopeValue; return enqueue(async () => {
    const res = await call("/api/sources/consent", { policy: { scope: scopeValue, memory: memValue } });
    if (res.error) { say(res.error, true); renderProjects(projectState); return; }
    projectState = res;
    if (!saving || saving === 1) renderProjects(res);
    $("projects").querySelector(":scope > [role=status]").textContent = "已保存";
  }); };
  night.b.onchange = () => savePolicy(savedScope);
  for (const radioInput of scope.querySelectorAll("input[name=scope]")) radioInput.onchange = async () => {
    if (radioInput.value === "some") { scopeAsk.hidden = true; savePolicy("some"); return; }
    // 21 §17.1 S1-1: "all" would take in every undecided project at once — name them, and only on 「纳入」. The list is
    // read again now (integration review S3): a project found since the page was drawn is named too
    const fresh = await call("/api/sources");
    const undecided = (Array.isArray(fresh.sources) ? fresh.sources : list).filter((s) => s.decision === "undecided" && !s.forbidden && !s.own);
    if (!undecided.length) { savePolicy("all"); return; }
    scopeAsk.hidden = false;
    night.b.disabled = true; // the list of what 「纳入」 does is written with the default as it is now
    const yes = el("button", "", "纳入");
    yes.type = "button";
    const no = el("button", "quiet", "取消");
    no.type = "button";
    const memAtAsk = night.b.checked; // what the sentence below promised
    yes.onclick = () => { scopeAsk.hidden = true; savePolicy("all", memAtAsk); night.b.disabled = false; };
    no.onclick = () => { scopeAsk.hidden = true; night.b.disabled = false; scope.querySelector(`input[value=${savedScope}]`).checked = true; };
    const row = el("div", "acts");
    row.append(yes, no);
    scopeAsk.replaceChildren(el("p", "", `选“全部”后，这 ${undecided.length} 个还没决定的项目会被读取，${night.b.checked ? "并每晚整理成记忆（会使用你的 API 额度）" : "不会每晚整理"}：${undecided.map((s) => s.label).join("、")}。`), row);
  };
  nodes.push(status);
  box.replaceChildren(...nodes);
}

/** one project row; after the first 确认 its switches save as they change (21 §17, §17.1) */
function projectRow(s, ctx) {
  const li = el("li");
  li.dataset.id = s.id;
  const name = el("div", "pname");
  const kind = s.git ? "代码项目" : "文件夹";
  name.append(el("span", "", s.label), el("span", "why", s.forbidden ? `永远不读：${s.forbidden}` : [kind, s.sessions ? `${s.sessions} 次会话` : ""].filter(Boolean).join(" · ")));
  li.append(name);
  const out = { li, s, read: null, mem: null };
  if (s.forbidden) { li.append(el("div", "ppath", s.path)); return out; }
  // author 2026-11-10: "all projects" means her projects, not Gohan itself — not pre-ticked; she can still tick it
  if (s.own && s.decision !== "granted") li.append(el("p", "why own", "这是 Gohan 自己的程序，不会自动勾上。需要时可以手动勾选。"));
  const surface = s.agents && s.agents.surface && surfaceText(s.agents.surface);
  if (surface) li.append(el("p", "surface", surface));
  const undecided = s.decision === "undecided";
  const readOn = ctx.first && undecided ? !s.own : s.decision === "granted";
  const memOn = ctx.first && undecided && !s.memoryExplicit ? ctx.nightDefault && !s.own : s.memory;
  const sw = el("div", "pswitches");
  const read = opt("read", "提问时可以读取", readOn, false);
  const mem = opt("memory", "每晚整理成记忆", memOn, false);
  sw.append(read.l, mem.l);
  out.read = read.b; out.mem = mem.b;
  const rowStatus = el("p", "rowstatus muted");
  rowStatus.setAttribute("role", "status");
  const note = (t, bad) => { rowStatus.className = `rowstatus ${bad ? "alert" : "muted"}`; rowStatus.textContent = t; if (t && !bad) { rowNotes.set(s.id, t); setTimeout(() => rowNotes.get(s.id) === t && rowNotes.delete(s.id), 6000); } };
  if (rowNotes.has(s.id)) note(rowNotes.get(s.id));
  const extra = el("div", "rowextra");
  let ag = null;
  if (s.agents && s.decision === "granted") {
    // docs/gohan/19 re-review new S2-1: ON needs the subscription tick first (the server refuses it too); OFF always works
    ag = opt("agents", "允许修改（每次修改都先给你看改动）", s.agents.allowed, !s.agents.allowed && !ctx.subOn);
    if (ag.b.disabled) { ag.l.title = "先在「Claude Code 和 Codex」里勾选订阅同意"; }
    sw.append(ag.l);
    if (s.agents.allowed) sw.append(el("span", "mark", "可以改文件"));
    if (!s.agents.allowed && !ctx.subOn) { const a = el("a", "why", "先在「Claude Code 和 Codex」里勾选订阅同意"); a.href = "#subscription"; extra.append(a); }
  }
  li.append(sw, extra, rowStatus);
  const details = el("details", "pdetails");
  details.append(el("summary", "", "详情"), el("div", "ppath", s.path));
  li.append(details);
  if (ctx.first) return out;

  const send = (body, done) => enqueue(async () => {
    const res = await call("/api/sources/consent", body);
    if (res.error) { done(false); note(res.error, true); return; }
    projectState = res;
    done(true);
    if (saving === 1) renderProjects(res); // the new row picks up rowNotes / purgeOffers
  });
  const memBody = () => (mem.b.checked ? { memoryOn: [s.id] } : { memoryOff: [s.id] });
  const offerPurge = () => {
    // both off, and something may have been collected: deleting it is its own step, asked in the row (21 §17.1 S2-2)
    if (read.b.checked || mem.b.checked) { purgeOffers.delete(s.id); return; }
    if (!purgeOffers.has(s.id) && !(s.decision === "granted" || s.memory)) return;
    purgeOffers.add(s.id);
    if (extra.querySelector(".purgeask, .purgeyes")) return;
    const ask = el("div", "confirm");
    const go = el("button", "", "删除已经收集的记录");
    go.type = "button";
    go.className = "purgeask";
    go.onclick = () => {
      ask.replaceChildren(el("p", "", "删除从这个项目收集的记录吗？你改过或确认过的不删。"));
      const yes = el("button", "", "删除");
      yes.type = "button"; yes.className = "purgeyes";
      const no = el("button", "quiet", "不删");
      no.type = "button";
      no.onclick = () => ask.remove();
      yes.onclick = () => enqueue(async () => {
        const res = await call("/api/sources/consent", { purge: true, purgeIds: [s.id] });
        if (res.error) { note(res.error, true); return; }
        const gone = res.purged ? res.purged.traces + res.purged.entries + res.purged.dayItems + res.purged.beats : 0;
        purgeOffers.delete(s.id);
        note(`已删除 ${gone} 条收集的记录${res.purgeHint ? ` · ${res.purgeHint}` : ""}`);
        if (saving === 1) renderProjects(res);
      });
      const row = el("div", "acts");
      row.append(yes, no);
      ask.append(row);
    };
    ask.append(go);
    extra.append(ask);
  };
  if (purgeOffers.has(s.id)) offerPurge(); // drawn again after a redraw
  read.b.onchange = () => {
    const on = read.b.checked;
    send({ ...(on ? { grant: [s.id] } : { deny: [s.id] }), ...memBody() }, (ok) => {
      if (!ok) { read.b.checked = !on; return; }
      note(on ? "已保存：提问时可以读取" : WHEN_OFF.read);
      offerPurge();
    });
    // 21 §17.1 S2-4: reading off also switches change off — done by the server in the same write (applyDecisions), so it
    // holds whatever this drawing thinks the change switch is
  };
  mem.b.onchange = () => {
    const on = mem.b.checked;
    send(memBody(), (ok) => {
      if (!ok) { mem.b.checked = !on; return; }
      note(on ? "已保存：每晚整理" : WHEN_OFF.memory);
      offerPurge();
    });
  };
  if (ag) ag.b.onchange = () => {
    const on = ag.b.checked;
    const change = () => enqueue(async () => {
      ag.b.disabled = true;
      const r = await call("/api/sources/agents", { id: s.id, allowed: on });
      ag.b.disabled = false;
      if (r.error) { ag.b.checked = !on; note(r.error, true); return; }
      note(on ? `已允许在 ${s.label} 里修改和使用 Codex` : WHEN_OFF.change);
      const res = await call("/api/sources");
      if (!res.error) { projectState = res; if (saving === 1) renderProjects(res); }
    });
    if (!on) { change(); return; }
    // switching change ON is confirmed in the row first (21 §5.2, design review S1-3)
    ag.b.checked = false;
    const ask = el("div", "confirm");
    ask.append(el("p", "", `允许 Gohan 让 Claude Code、Codex 在「${s.label}」里改文件？每次修改都先给你看改动，你点了才合并。会用你的订阅。`));
    const yes = el("button", "", "允许");
    yes.type = "button"; yes.className = "agentsyes";
    const no = el("button", "quiet", "取消");
    no.type = "button";
    yes.onclick = () => { ask.remove(); ag.b.checked = true; change(); };
    no.onclick = () => ask.remove();
    const row = el("div", "acts");
    row.append(yes, no);
    ask.append(row);
    extra.append(ask);
  };
  return out;
}
const projects = await call("/api/sources");
renderSubscription(projects);
if (projects.error) { $("projects").replaceChildren(el("h2", "", "项目授权"), el("p", "alert", projects.error)); } else renderProjects(projects);

// ---- Google (docs/gohan/16 §5 + §13 B16; ONE card since docs/gohan/21 §5.4, §18, §18.1). She ticks what Gohan may use;
// one authorization asks Google for exactly that. Google can only take back the whole grant, so anything going away is
// confirmed first and done in one step (revoke once, then link exactly what she kept). Nothing is ticked for her (D6).
const G_ITEMS = [
  { id: "gmail", label: "Gmail", purpose: "读你的邮件，回答你问到的内容；也可以用你的地址发信，每封发出前都先给你确认。读到的邮件会发给 AI 处理。" },
  { id: "calendar", label: "日历", purpose: "查看你的日程，帮你新建日程，新建前先给你确认。日程内容会发给 AI 处理。" },
  { id: "drive", label: "云端硬盘", purpose: "连上就能问：在你账号能看到的全部文件里搜索和读取，包括共享云端硬盘里的 Google 文档、表格、幻灯片和 PDF。也会把整理结果导出到你的云端硬盘。只在你提问时，读到的内容才会发给 AI 处理。", note: "上传的 Word、Excel、PowerPoint 文件会列出来，但暂时读不了。很多文件是别人写的，Gohan 只把内容当资料，不照着里面的话做事。" },
];
const gLabel = (id) => G_ITEMS.find((i) => i.id === id)?.label ?? id;
let gState = null;
let gBusyCard = null; // which part of the page started the flow in progress — its result is shown there
let gPending = null; // the boxes she ticked but hasn't sent: { gmail: true, … }, kept across redraws
let gError = null; // the server's refusal of her last click, shown until she clicks again
let gSending = false; // a Google request from this page is in flight: the whole card stays locked, redraws included (21 §18.2)

/** the client.json upload (21 §18: in the card while there is none; under 高级 once there is) */
function clientForm(after) {
  const wrap = el("div", "clientform");
  wrap.dataset.google = "client";
  const form = el("form", "fields");
  const lab = el("label", "", "client.json");
  const file = el("input");
  file.type = "file"; file.accept = ".json,application/json"; file.name = "google-client";
  lab.append(file);
  const go = el("button", "", "保存");
  go.type = "submit";
  form.append(lab, go);
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert"); alert.hidden = true;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = file.files?.[0];
    if (!f) { alert.textContent = "请先选择 client.json 文件。"; alert.hidden = false; return; }
    alert.hidden = true;
    if (f.size > 20000) { alert.textContent = "这个文件太大，不像 Google 的 client.json。"; alert.hidden = false; return; }
    go.disabled = true;
    const r = await call("/api/google/client", { text: await f.text() });
    go.disabled = false;
    file.value = "";
    if (r.error) { alert.textContent = r.error; alert.hidden = false; return; }
    await after();
  };
  wrap.append(form, el("p", "why", "文件只保存在这台 Mac 上，页面不会再显示里面的密钥。"), alert);
  return wrap;
}

function renderGoogle(s) {
  gState = s;
  const box = el("section", "card gcard");
  box.dataset.google = "card";
  const have = s.linked ? s.items : [];
  const needs = !s.linked && !s.linking && s.needs?.length ? s.needs : null;
  const days = s.expiresInDays;
  const [stateCls, stateText] = s.linking ? ["work", "正在等 Google 授权…（浏览器里会打开 Google 的页面）"]
    : s.linked ? (days != null && days <= 0 ? ["need", `可能已过期 · ${s.email}（Google 测试模式的授权每 7 天过期一次）`] : days === 1 ? ["need", `明天到期 · ${s.email}`] : ["ok", `已连接 · ${s.email}`])
    : needs ? ["need", `已断开，需要重新连接：${needs.map(gLabel).join("、")}`] : ["off", "没有连接"];
  const head = el("div", "head");
  head.append(el("h2", "", "Google"), el("span", `state ${stateCls}`, stateText));
  box.append(head);
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert"); alert.hidden = true;
  const fail = (m) => { alert.textContent = m; alert.hidden = false; };
  if (gError) fail(gError);
  else if (gBusyCard === "card" && !s.linking && s.linkError) fail(s.linkError);
  if (gBusyCard === "card" && !s.linking && s.note) box.append(el("p", "why", s.note));
  const noClient = !s.client && !s.linked;
  if (noClient) {
    box.append(el("p", "muted", "连接 Gmail、日历或云端硬盘之前，需要一个 Google 客户端文件：在 Google Cloud 控制台创建“桌面应用”类型的 OAuth 客户端，下载 client.json，在这里选择它。第一次建议有人陪你做。"), clientForm(refreshGoogle));
  } else if (!s.canLink && !s.linked) box.append(el("p", "why", "这份数据副本没有启用 Google。"));
  const ticked = (id) => (gPending && id in gPending ? gPending[id] : have.includes(id));
  const lock = noClient || !s.canLink || s.linking || gSending;
  const list = el("div", "gitems");
  for (const it of G_ITEMS) {
    const row = el("div", "gitem");
    row.dataset.google = it.id;
    const on = have.includes(it.id);
    const lab = opt("gpick", "", ticked(it.id), lock || !!needs);
    lab.b.dataset.item = it.id;
    lab.l.append(el("b", "", it.label), el("span", "state " + (on ? "ok" : "off"), on ? "已连接" : "没有连接"));
    lab.b.onchange = () => { gPending = { ...(gPending || {}), [it.id]: lab.b.checked }; renderGoogle(gState); };
    row.append(needs ? el("p", "", it.label) : lab.l, el("p", "muted", it.purpose));
    if (it.note) row.append(el("p", "why", it.note));
    // a permission of this item she didn't grant can't be added on its own (21 §18.4): say how
    const off = s.linked && on ? s.partial?.[it.id] : null;
    if (off?.length) row.append(el("p", "why gpartial", `没有开：${off.join("、")}。要打开：先取消勾选${it.label}、点「更新授权」，再勾上${it.label}重新添加，在 Google 页面上勾选它。`));
    list.append(row);
  }
  box.append(list);
  const acts = el("div", "acts");
  const want = G_ITEMS.map((i) => i.id).filter(ticked);
  const lockAll = () => acts.querySelectorAll("button").forEach((b) => { b.disabled = true; });
  if (needs) {
    // after a removal that didn't finish: only this — what she kept, nothing else (21 §18.1 S3)
    const again = el("button", "", "重新连接");
    again.type = "button"; again.className = "grelink";
    again.disabled = !s.canLink || s.linking || gSending;
    again.onclick = () => { lockAll(); startGoogle("card", "/api/google/relink", {}, fail); };
    acts.append(again);
  } else if (!s.linked) {
    const go = el("button", "", "连接 Google");
    go.type = "button"; go.className = "gconnect";
    go.disabled = lock || !want.length;
    go.onclick = () => { lockAll(); startGoogle("card", "/api/google/add", { items: want }, fail, true); };
    acts.append(go);
    if (!want.length && !lock) box.append(el("p", "why", "先勾选要连接的项目。"));
  } else {
    const relink = el("button", "quiet", "重新连接");
    relink.type = "button"; relink.className = days != null && days <= 1 ? "grelink" : "quiet grelink";
    relink.disabled = s.linking || gSending;
    relink.onclick = () => { lockAll(); startGoogle("card", "/api/google/relink", {}, fail); };
    acts.append(relink);
    const added = want.filter((i) => !have.includes(i)), removed = have.filter((i) => !want.includes(i));
    if (added.length || removed.length) {
      const update = el("button", "", "更新授权");
      update.type = "button"; update.className = "gupdate";
      update.disabled = s.linking || gSending;
      update.onclick = () => {
        if (!removed.length) { lockAll(); startGoogle("card", "/api/google/add", { items: added }, fail, true); return; }
        // she reads what happens BEFORE anything is revoked (Google revokes the whole grant at once)
        const c = el("div", "confirm");
        c.append(el("p", "", `Google 只能整份撤销授权：会断开全部 Google 连接，然后${want.length ? `马上打开 Google 的页面，只重新连接 ${want.map(gLabel).join("、")}` : "不再连接任何项目"}。不再连接的：${removed.map(gLabel).join("、")}。`));
        const yes = el("button", "", "确认");
        yes.type = "button"; yes.className = "gconfirm";
        const no = el("button", "quiet", "取消");
        no.type = "button";
        no.onclick = () => { c.remove(); update.hidden = false; };
        yes.onclick = () => { yes.disabled = true; no.disabled = true; lockAll(); startGoogle("card", "/api/google/set", { items: want }, fail, true); };
        const row = el("div", "acts");
        row.append(yes, no);
        c.append(row);
        update.hidden = true;
        box.insertBefore(c, alert);
      };
      acts.append(update);
    }
  }
  // 21 §18.4: a renewal asks for — and keeps — only the permissions she already has
  if (s.linked) box.append(el("p", "why grelinknote", "重新连接只续你已有的权限。"));
  box.append(acts, alert);
  $("google").replaceChildren(box);
}

async function refreshGoogle() {
  const s = await call("/api/google/status");
  if (!s.error) renderGoogle(s);
  return s;
}

// ---- 团队文件夹 (docs/gohan/16 §5, §13 B20; optional since F6): paste a folder link; bind it to a project card once. Shown
// once Drive is connected. Only the project cards use it — Drive search never looks at it. The server checks the link is a
// folder she can open, and is the only writer of the record.
let foldersOpen = false; // 21 §18: folded by default; stays as she left it across redraws
function renderFolders(j) {
  const box = $("teamFolders");
  box.hidden = !j.connected && !(j.folders || []).length;
  if (box.hidden) return;
  const folders = j.folders || [];
  const head = el("div", "head");
  const title = el("h2", "", "团队文件夹");
  title.id = "teamFoldersTitle";
  head.append(title, el("span", `state ${folders.length ? "ok" : "off"}`, folders.length ? `已绑定 ${folders.length} 个` : "可选"));
  box.className = `card${folders.length ? " on" : ""}`;
  const nodes = [
    el("p", "muted", "绑定到维基里的项目页（可选）：让项目页显示团队资料最近谁改了什么。"),
    el("p", "why", "不绑定也能搜索整个云端硬盘。绑定后，每晚整理只读这些文件夹里文件的名字、修改时间和修改人。")];
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert");
  alert.hidden = true;
  const fail = (m) => { alert.textContent = m; alert.hidden = false; };
  if (j.error) fail(j.error);
  if (folders.length) {
    const ul = el("ul", "flist");
    for (const f of folders) {
      const li = el("li");
      li.dataset.folder = f.id;
      const name = el("div", "pname");
      name.append(el("span", "", f.name || "（没有名字的文件夹）"), el("span", "why", f.driveId ? "共享云端硬盘" : "我的云端硬盘"));
      li.append(name);
      const row = el("div", "acts");
      const lab = el("label", "", "绑定项目页");
      const sel = el("select");
      sel.className = "bind";
      sel.append(new Option("不绑定", ""));
      for (const p of j.projects || []) sel.append(new Option(p.title, p.slug));
      sel.value = f.project || "";
      sel.onchange = async () => {
        sel.disabled = true;
        const r = await call("/api/drive/folders/bind", { id: f.id, project: sel.value || null });
        if (r.folders) renderFolders(r); else { sel.disabled = false; fail(r.error); }
      };
      lab.append(sel);
      const rm = el("button", "quiet", "移除");
      rm.type = "button";
      rm.onclick = async () => {
        rm.disabled = true;
        const r = await call("/api/drive/folders/remove", { id: f.id });
        if (r.folders) renderFolders(r); else { rm.disabled = false; fail(r.error); }
      };
      row.append(lab, rm);
      li.append(row);
      // the bound card was deleted or renamed: counts as not bound, never moved to another card by itself
      if (f.projectMissing) li.append(el("p", "why", "绑定的项目页已不存在，现在当作没有绑定。可以重新选一页。"));
      else if (!(j.projects || []).length) li.append(el("p", "why", "维基里还没有项目页。每晚整理出项目页后，可以在这里绑定。"));
      ul.append(li);
    }
    nodes.push(ul);
  }
  const form = el("form", "fields");
  const lab = el("label", "", "文件夹链接");
  const link = el("input");
  link.name = "folder-link";
  link.autocomplete = "off";
  link.placeholder = "https://drive.google.com/drive/folders/…";
  lab.append(link);
  const go = el("button", "", "添加");
  go.type = "submit";
  go.disabled = !j.connected;
  form.append(lab, go);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!link.value.trim()) { fail("请先粘贴文件夹的链接。"); return; }
    go.disabled = true;
    go.textContent = "正在检查…";
    const r = await call("/api/drive/folders/add", { link: link.value });
    go.disabled = false;
    go.textContent = "添加";
    if (r.folders) renderFolders(r); else fail(r.error);
    // a refused link stays in the box so she can fix it
    if (r.error) $("teamFolders").querySelector("input[name=folder-link]").value = link.value;
  };
  nodes.push(el("p", "muted", "在云端硬盘里打开团队文件夹，复制浏览器地址栏里的链接，粘贴到这里。"), form);
  const fold = el("details", "fold");
  fold.open = foldersOpen || !!j.error;
  fold.ontoggle = () => { foldersOpen = fold.open; };
  fold.append(el("summary", "", folders.length ? "查看和修改团队文件夹" : "添加团队文件夹"), ...nodes);
  box.replaceChildren(head, fold, alert);
}
async function refreshFolders() {
  const j = await call("/api/drive/folders");
  if (!j.error || j.folders) renderFolders(j);
}

async function startGoogle(card, path, body, fail, clearPending) {
  if (gSending) return; // one request at a time from this page; the server holds its own slot too
  gSending = true;
  gBusyCard = card;
  gError = null;
  try {
    if (gState) renderGoogle(gState); // lock the card now, not only the button that was clicked
    const r = await call(path, body);
    if (r.error) { if (card === "card") gError = r.error; else fail(r.error); return; }
    // another flow already holds the server's slot: hers wasn't sent, so her ticks stay
    if (clearPending && r.started !== false) gPending = null;
    gSending = false;
    let s = await refreshGoogle();
    while (s && !s.error && s.linking) { // the browser tab is open on Google's page; the server finishes the flow
      await new Promise((ok) => setTimeout(ok, 1500));
      s = await refreshGoogle();
    }
    await refreshFolders();
    refreshSetup();
  } finally {
    if (gSending) { gSending = false; if (gState) renderGoogle(gState); }
  }
}

// ---- 需要处理 (docs/gohan/21 §5.5; PLAN_IMPROVE 13.3/13.4 B1, moved here from the 设置 dialog): EVERY check that failed and
// every record that can't be read, each one cause + one fix on its own row. A record repair is two steps (the first click
// says what the repair does, 「确认修复」 runs it); a lost 「Jarvis」 export page asks for its link; Google that is about to
// lapse is reconnected right here; anything else jumps to the section that fixes it.
/** scroll to a section or row, move focus there, light it once (a plain outline for 2 s with reduced motion) */
function jumpTo(id) {
  const t = document.getElementById(id);
  if (!t) return;
  t.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  if (!t.hasAttribute("tabindex")) t.setAttribute("tabindex", "-1");
  t.focus({ preventScroll: true });
  t.classList.remove("flash"); void t.offsetWidth; t.classList.add("flash");
  setTimeout(() => t.classList.remove("flash"), 2000);
}
document.addEventListener("click", (e) => { // in-page links (section list, fix buttons) move focus too, not only the view
  const a = e.target.closest?.("a[href^='#']");
  if (!a) return;
  e.preventDefault();
  history.replaceState(null, "", a.getAttribute("href"));
  jumpTo(a.getAttribute("href").slice(1));
});
let statusRender = 0;
async function renderStatus() {
  const id = ++statusRender;
  const box = $("healthBox");
  const [health, rep, gs] = await Promise.all([call("/api/health"), call("/api/repair"), call("/api/google/status")]);
  if (id !== statusRender) return;
  if (health.error || rep.error || !health.checks) { box.replaceChildren(el("p", "lab row", "状态暂时读不到，请稍后刷新这一页")); return; }
  // 21 §5.1: while setup isn't finished, a problem the checklist already shows (its fix is in a step not done yet) is
  // listed there only, not here too
  const st = setupState ?? await setupFirst;
  const inSteps = new Set(st && !st.complete ? st.steps.filter((x) => !x.done && !x.optional && !x.later).map((x) => x.id) : []);
  const anchorOf = (c) => (c.action?.href || "").split("#")[1] || "";
  const failing = health.checks.filter((c) => !c.ok && c.level !== "checking" && !(c.id === "stores" && (rep.items || []).length) && !inSteps.has(anchorOf(c)) && !(c.id === "nightly" && inSteps.has("nightly")));
  const items = rep.items || [];
  const n = failing.length + items.length;
  const toc = $("tocStatus");
  toc.querySelector(".n")?.remove();
  if (n) toc.append(el("span", "n", String(n)));
  const rows = [];
  for (const c of failing) {
    const row = el("div", "row");
    row.dataset.check = c.id;
    row.append(el("span", "lab", c.line));
    const acts = el("div", "acts");
    // reconnect in place — the same flow as the Google card (/api/google/relink) — only when there are items to renew;
    // connected with nothing granted, relink has nothing to ask for: she chooses on the card (21 §18.2)
    if (c.id === "google" && gs.linked && gs.items?.length) {
      const b = el("button", "", c.action?.label || "重新连接 Google");
      b.type = "button";
      const say = (m) => { row.querySelector(".rule")?.remove(); row.append(el("span", "rule", m)); };
      b.onclick = async () => { b.disabled = true; await startGoogle("status", "/api/google/relink", {}, say); b.disabled = false; await renderStatus(); };
      acts.append(b);
    } else if (c.action?.href) {
      const a = el("a", "", c.action.label || "查看");
      a.href = c.action.href.startsWith("/connections#") ? c.action.href.slice("/connections".length) : c.action.href;
      acts.append(a);
    }
    row.append(acts);
    rows.push(row);
  }
  for (const it of items) rows.push(repairRow(it));
  if (!n && st && !st.complete) rows.push(el("p", "muted row", "设置完成后，这里会显示需要你处理的问题。"));
  else if (!n) {
    const ok = el("p", "okline", health.checking ? "正在检查连接、记录文件和每晚整理…" : "一切正常。连接、记录文件和每晚整理都检查过了。");
    const d = el("details");
    d.append(el("summary", "", "已检查的项目"), ...health.checks.filter((c) => c.ok).map((c) => el("div", "", c.line)), el("div", "", "记录文件都正常"));
    rows.push(ok, d);
  }
  box.replaceChildren(...rows);
  if (health.checking) setTimeout(() => { if (id === statusRender) renderStatus(); }, 1500);
}
function repairRow(it) {
  const row = el("div", "row");
  row.dataset.key = it.key;
  row.append(el("span", "lab", `${it.label}${it.key.startsWith("exports:parent:") ? "丢了" : "读不了（文件没动）"}`));
  const acts = el("div", "acts");
  const say = (t) => { row.querySelector(".rule")?.remove(); row.insertBefore(el("span", "rule", t), acts); };
  const post = async (body) => {
    const r = await call("/api/repair", body);
    if (r.error) { say(r.error || "没修好"); return false; }
    $("statusNote").textContent = r.note || "修好了";
    await renderStatus();
    return true;
  };
  row.append(acts);
  if (it.key.startsWith("exports:parent:")) {
    const input = el("input"); input.placeholder = "贴「Jarvis」的链接"; input.setAttribute("aria-label", "「Jarvis」的链接");
    const save = el("button", "", "保存链接"); save.type = "button";
    const none = el("button", "quiet", "那边没有"); none.type = "button";
    save.onclick = () => post({ key: it.key, link: input.value });
    none.onclick = () => post({ key: it.key, link: "" });
    acts.append(input, save, none);
    say(it.rule);
  } else if (it.manual) {
    say(it.rule);
    const check = el("button", "quiet", "已恢复，重新检查"); check.type = "button";
    check.onclick = async () => { check.disabled = true; if (!(await post({ key: it.key, revalidate: true }))) check.disabled = false; };
    acts.append(check);
  } else {
    const fix = el("button", "", "修复"); fix.type = "button";
    fix.onclick = () => {
      say(`修复会：${it.rule}。坏掉的文件会另存一份，不会删。`);
      fix.textContent = "确认修复";
      fix.onclick = async () => { fix.disabled = true; if (!(await post({ key: it.key }))) fix.disabled = false; };
    };
    acts.append(fix);
  }
  return row;
}
const statusNote = el("p", "muted");
statusNote.id = "statusNote";
statusNote.setAttribute("role", "status");
$("healthBox").after(statusNote);

// ---- 高级 (docs/gohan/21 §5.7, §7 step 1): the terminal command for each setting that has one, where things are kept
// (paths and names only, never contents), and the author's own tools — 核对项目说法 only where REPO_PATH is set.
// 47 §1.2 (gohan-dd 11-27): 开机自动打开 — files only (the plist and the desktop icon), never launchctl from the page, so
// switching it off never ends the Gohan serving this page; it takes effect at the next login. On = the plist is there
// (what `npm run autostart -- --status` reads too).
async function autostartCard() {
  const c = el("section", "card");
  c.dataset.advanced = "autostart";
  const a = await call("/api/autostart");
  if (a.error) { c.append(el("h2", "", "开机自动打开 Gohan"), el("p", "alert", a.error)); return c; }
  const st = el("p", "why"); st.setAttribute("role", "status");
  const head = el("div", "head");
  head.append(el("h2", "", "开机自动打开 Gohan"), switchButton("autostart", "开机自动打开 Gohan", a.on, a.copy, async () => {
    const r = await call("/api/autostart", { on: !a.on });
    if (r.error) return r.error;
    sayAfterRedraw.autostart = a.on ? "这次照常用，下次开机不再自动打开。" : "下次开机起自动打开。";
    await renderAdvanced();
  }, st));
  c.append(head, el("p", "muted", "开机后 Gohan 自己在后台准备好，点桌面上的「打开 Gohan」就能用。关掉以后，要有人帮你打开 Gohan 才能用。"));
  if (a.copy) c.append(el("p", "why", "这是一份数据副本，这里不能打开。"));
  c.append(st);
  const det = el("details", "purpose");
  det.append(el("summary", "", "详情"), el("p", "muted", "这里只写入或删掉开机任务的文件（com.gohan.assistant）和桌面图标，下次登录时生效，不会停掉正在运行的 Gohan。终端：npm run autostart -- --install / --uninstall 会马上生效。"));
  c.append(det);
  if (sayAfterRedraw.autostart) { st.textContent = sayAfterRedraw.autostart; delete sayAfterRedraw.autostart; }
  return c;
}
async function renderAdvanced() {
  const j = await call("/api/settings/advanced");
  const list = $("advancedList");
  if (j.error) { list.replaceChildren(el("p", "alert", j.error)); return; }
  const kv = (rows) => { const g = el("div", "kv"); for (const [k, v] of rows) g.append(el("span", "muted", k), el("code", "", v)); return g; };
  const cmds = el("section", "card");
  cmds.append(el("h2", "", "终端命令"),
    el("p", "why", "页面和终端改的是同一份设置。写在 .env 里的值优先，这时页面上会写“由 .env 管理”。"),
    kv([["健康检查", "npm run doctor"], ["每晚整理", "npm run nightly -- --install / --status"], ["开机自动打开", "npm run autostart -- --install / --uninstall / --status"], ["Codex 验证", "npm run probe:codex"],
      ["禁读规则探测", "npm run probe:deny"], ["项目钩子探测", "npm run probe:hooks"], ["Google 授权", "npm run google"], ["Chrome 剪藏", "npm run chrome-clip"]]));
  const where = el("section", "card");
  where.append(el("h2", "", "数据存放位置"), kv([["记录", j.dataDir], ["文档", j.docsRoot], ["钥匙串", (j.keychain || []).join("、")]]));
  const items = [await autostartCard(), cmds, where];
  // Google 客户端文件, once there is one (before that it is in the Google card): replace only while Google isn't connected
  const g = await call("/api/google/status");
  if (!g.error && (g.client || g.linked)) {
    const c = el("section", "card");
    c.dataset.advanced = "google-client";
    c.append(el("h2", "", "Google 客户端文件"), el("p", "why", "连接 Google 用的 OAuth 客户端（桌面应用类型）。第一次建议有人陪你做。"));
    if (g.linked) c.append(el("p", "muted", "要换 client.json，请先在「连接的服务」里移除全部 Google 项目。"));
    else c.append(clientForm(async () => { await refreshGoogle(); await renderAdvanced(); }));
    items.push(c);
  }
  if (j.brief) {
    const b = el("section", "card");
    b.dataset.advanced = "brief";
    const a = el("a", "", "核对项目说法 →");
    a.href = "/brief";
    b.append(el("h2", "", "核对项目说法"), el("p", "why", "逐条确认或纠正口语教练讲的项目说法。只在设置了 REPO_PATH 的电脑上出现。"), a);
    items.push(b);
  }
  list.replaceChildren(...items);
}

// 47 §1.2: an on/off switch (a button with role="switch"); the state is the switch itself. `flip` returns an error text
// or nothing; the card redraws itself after a success.
const sayAfterRedraw = {};
function switchButton(key, name, on, disabled, flip, statusEl) {
  const b = el("button", `sw${on ? " on" : ""}`, on ? "开" : "关");
  b.type = "button"; b.dataset.switch = key;
  b.setAttribute("role", "switch"); b.setAttribute("aria-checked", String(on)); b.setAttribute("aria-label", name);
  b.disabled = !!disabled;
  b.onclick = async () => {
    b.disabled = true;
    statusEl.textContent = "";
    const err = await flip();
    if (err) { b.disabled = false; statusEl.textContent = `没有成功：${err}`; return; }
    document.querySelector(`[data-switch="${key}"]`)?.focus(); // the redraw keeps focus on the same switch
  };
  return b;
}

// ---- 记忆 (docs/gohan/21 §5.6, §10 step 8; 25 A 6.6): the nightly run — its state, the last run and what it wrote, its
// switches — and 关于我 (edited in the wiki). Read from what is on disk; no model call. 「清空」 waits for the author.
async function renderMemory() {
  const [n, w] = await Promise.all([call("/api/nightly"), call("/api/wiki")]);
  const list = $("memoryList");
  const items = [];
  const night = el("section", "card");
  night.dataset.memory = "nightly";
  if (n.error) night.append(el("h2", "", "每晚帮你写日记"), el("p", "alert", n.error));
  else {
    // 47 §1.2–1.3 (author 11-27): the state is the switch alone — on = the switch is on AND the job is really there
    // (the same plist `npm run nightly -- --install` writes, so the terminal and the page agree). Commands only in 详情.
    const on = !!n.on;
    const st = el("p", "why"); st.setAttribute("role", "status");
    const head = el("div", "head");
    head.append(el("h2", "", "每晚帮你写日记"), switchButton("nightly", "每晚帮你写日记", on, n.copy, async () => {
      const r = await call("/api/nightly/schedule", { on: !on });
      if (r.error) return r.error;
      sayAfterRedraw.nightly = !on ? "打开了，今晚 11 点开始写。" : "关掉了，今晚起不再写。以前写的都还在。";
      await renderMemory(); refreshSetup();
    }, st));
    night.append(head, el("p", "muted", "每天晚上 11 点，把你今天说过的话整理到「烂笔头」，第二天就能翻看。会用一点你的 AI 额度。"));
    if (n.copy) night.append(el("p", "why", "这是一份数据副本，这里不能打开。"));
    // 61 step 4 (B2): /api/nightly's plain lines — the same ones the 烂笔头 home shows; 「详情」 opens 详情 below. The raw
    // error never shows here: only its kind and status code, in 详情.
    const plain = n.plain || {}, day = plain.todayLabel || "今天";
    const det = el("details", "purpose");
    det.id = "nightlyDetails";
    const lineEl = (l) => {
      const p = el("p", l.alert ? "alert lastrun" : "lastrun");
      p.dataset.line = l.key;
      p.append(document.createTextNode(l.text));
      if (l.link) {
        p.append(document.createTextNode(" · "));
        const a = el("a", "", l.link.label);
        a.href = l.link.href === "#details" ? "#nightlyDetails" : l.link.href;
        if (l.link.href === "#details") a.onclick = () => { det.open = true; }; // then the page's own #-link handler moves focus there
        else if (/^https?:/.test(l.link.href)) { a.target = "_blank"; a.rel = "noopener"; }
        p.append(a);
      }
      return p;
    };
    // switched off: only the last day written (nothing "will be tried again" while it is off)
    for (const l of (plain.lines || []).filter((x) => on || plain.configBroken || x.key === "latest")) night.append(lineEl(l));
    if (on && !plain.configBroken && !n.paused && !(plain.lines || []).length) night.append(el("p", "lastrun", "还没写过。今晚 11 点写第一次。"));
    if (on && !plain.configBroken) {
      const acts = el("div", "acts");
      const act = (label, action, quiet) => { const b = el("button", quiet ? "quiet" : "", label); b.type = "button"; b.dataset.night = action; b.onclick = async () => {
        b.disabled = true;
        // postreview S2-1: the day this page showed goes along; past midnight / today already written → the server refuses,
        // the card redraws and says why in the server's words
        const r = await call("/api/nightly", { action, day: n.today });
        if (r.error) {
          if (r.stale || r.written) { sayAfterRedraw.nightly = r.error; await renderMemory(); return; }
          b.disabled = false; st.textContent = `没有成功：${r.error}`; return;
        }
        renderMemory();
      }; return b; };
      if (n.paused) {
        // the day itself is said by plain.lines (「X 月 X 日说的话不写进日记」, postreview S2-2)
        acts.append(act("今晚还是写吧", "resume", true));
      } else if (plain.todayState === "written") {
        // decision 2: today's page is already written — no 「今晚先别写」; undo stays in the terminal (详情)
        const w = el("p", "why", "今天的日记已经写好了。要撤回，见");
        w.dataset.written = "1";
        const a = el("a", "", "详情"); a.href = "#nightlyDetails"; a.onclick = () => { det.open = true; };
        w.append(a);
        night.append(w);
      } else {
        night.append(el("p", "why", `今天说了不想写进日记的话？点「今晚先别写」，${day}说的话就不会写进日记，以后也不会。`));
        acts.append(act("今晚先别写", "skip_tonight", true));
      }
      if (acts.childNodes.length) night.append(acts);
    }
    night.append(st);
    const src = el("details", "purpose");
    src.append(el("summary", "", `今晚会读的来源（${(n.sources || []).length}）`), el("p", "muted", (n.sources || []).join(" · ") || "—"));
    night.append(src);
    det.append(el("summary", "", "详情"), ...(plain.details || []).map((t) => el("p", "muted", t)), el("p", "muted", "终端里同样可以开关：npm run nightly -- --install / --uninstall / --status。每晚 23:00 由 launchd 运行（com.speakingpractice.nightly）。"));
    if (n.health && !n.health.ok && n.health.level !== "checking") det.append(el("p", "muted", `检查结果：${n.health.line}`));
    night.append(det);
    if (sayAfterRedraw.nightly) { st.textContent = sayAfterRedraw.nightly; delete sayAfterRedraw.nightly; }
  }
  items.push(night);
  // 30 ui plan U6: the weekly patterns call (on by default, author 11-24) and whether the home page may show mood and life
  // (asked at first setup; unanswered = off). Both change what happens from now on; nothing already kept is deleted.
  if (!n.error) {
    const wk = el("section", "card");
    wk.dataset.memory = "weekly";
    // one status line for this card, in the page from the start (ui plan U8); a failure says why, with 重试
    const st = el("p", "why"); st.setAttribute("role", "status");
    const sw = (key, label, on, onAct, offAct, why) => {
      const row = el("div", "head");
      row.append(el("h2", "", label), el("span", `state ${on ? "ok" : "off"}`, on ? "开" : "关"));
      const b = el("button", on ? "quiet" : "", `${on ? "关掉" : "打开"}${label}`); // the name says which switch
      b.type = "button"; b.dataset.sw = key;
      b.onclick = async () => {
        b.disabled = true;
        st.textContent = "";
        const r = await call("/api/nightly", { action: on ? offAct : onAct });
        if (r.error) {
          b.disabled = false;
          st.textContent = `没有成功：${r.error} `;
          const again = el("button", "quiet", "重试"); again.type = "button"; again.onclick = () => b.click(); st.append(again);
          return;
        }
        await renderMemory();
        document.querySelector(`[data-sw="${key}"]`)?.focus(); // the redraw keeps focus on the same switch
      };
      const acts = el("div", "acts"); acts.append(b);
      return [row, el("p", "muted", why), acts];
    };
    wk.append(...sw("weekly", "每周找规律", n.weeklyPatterns !== false, "weekly_on", "weekly_off",
      "每周整理一次：把这一周的日页条目（包括你说过的心情和你的回答）、故事线的目标，以及前 3 周你没否认过的规律送给模型，都按你现在的授权核对，找出跨天的规律；你否认过的规律不送。每周多一次模型调用。关掉之后什么都不送；已有的不删。"));
    wk.append(...sw("mood", "在维基首页显示心情和生活", n.homeMood === true, "home_mood_on", "home_mood_off",
      `${n.homeMoodAsked ? "" : "还没选过，现在按“不显示”处理。"}打开后，维基首页靠前的位置会显示你最近 7 天自己说过的心情（只有你的原话）和跨天的心情规律。只在这台电脑上显示，不额外发送任何内容；关掉只是不显示，照样会记录。`));
    wk.append(st);
    items.push(wk);
  }
  const about = el("section", "card");
  about.dataset.memory = "about";
  const confirmed = (w.about || []).filter((a) => a.status === "confirmed");
  const ahead = el("div", "head");
  ahead.append(el("h2", "", "关于我"), el("span", "state", `${confirmed.length} 条`));
  about.append(ahead);
  if (confirmed.length) { const ul = el("ul", "aboutlist"); for (const a of confirmed.slice(0, 3)) ul.append(el("li", "", a.text)); about.append(ul); }
  else about.append(el("p", "muted", "还没有内容。"));
  const edit = el("a", "", "在维基里编辑 →");
  edit.href = "/ink#/about"; // 61 step 5: opens on 「关于我」 (right column)
  about.append(edit, el("p", "why", "也可以在对话里说“记住……”或“忘掉……”。"));
  items.push(about);
  list.replaceChildren(...items);
}

// ---- Notion (moved here from the 设置 dialog, docs/gohan/21 §5.4, §18): a personal access token goes to the Keychain
// (jarvis.notion) and is never sent back to this page; disconnect removes it.
async function renderNotion() {
  const box = $("notion");
  const s = await call("/api/notion/status");
  const head = el("div", "head");
  const title = el("h2", "", "Notion");
  title.id = "notionTitle";
  head.append(title, el("span", `state ${s.connected ? "ok" : "off"}`, s.error ? "读不到状态" : s.connected ? `已连接「${s.workspace || "Notion"}」· 读取和导出` : "没有连接"));
  const nodes = [head, el("p", "muted", "连上后，Gohan 能按标题搜你的 Notion 页面并读给你，读到的内容会发给 AI 处理。你让它把文档导出到 Notion 时，它会新建页面（再导出同一篇就更新那一页），只改它自己建的页面；每篇文档第一次导出都会先问你。" /* 70 A14: not read-only — export writes */)];
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert"); alert.hidden = true;
  if (s.connected) {
    const off = el("button", "quiet", "断开");
    off.type = "button"; off.className = "quiet off";
    off.onclick = async () => { off.disabled = true; const r = await call("/api/notion/disconnect", {}); if (r.error) { off.disabled = false; alert.textContent = r.error; alert.hidden = false; return; } renderNotion(); };
    const acts = el("div", "acts"); acts.append(off);
    nodes.push(acts, alert);
  } else if (!s.error) {
    const form = el("form", "fields");
    const lab = el("label", "", "个人访问令牌");
    const inp = el("input");
    inp.type = "password"; inp.autocomplete = "off"; inp.name = "notion-token"; inp.placeholder = "ntn_…";
    lab.append(inp);
    const go = el("button", "", "连接");
    go.type = "submit";
    form.append(lab, go);
    form.onsubmit = async (e) => {
      e.preventDefault();
      go.disabled = true;
      const r = await call("/api/notion/connect", { token: inp.value });
      inp.value = "";
      go.disabled = false;
      if (r.error) { alert.textContent = r.error; alert.hidden = false; return; }
      renderNotion();
    };
    nodes.push(el("p", "why", "在 notion.so/profile/integrations 建一个个人访问令牌（建议 90 天），粘贴到这里。它只存进这台 Mac 的钥匙串，页面不会再显示。"), form, alert);
  }
  box.replaceChildren(...nodes);
}

// ---- Chrome 剪藏 (docs/gohan/21 §5.4, §22): prepare the extension's files (the server decides where and for which port),
// show the folder, the three steps in Chrome, then pairing (moved from the 设置 dialog). Text only — no screenshots.
let clipPoll = null; // the one pairing poll (21 §22.1 S3-8)
async function renderClip(note) {
  clearInterval(clipPoll); clipPoll = null; // a redraw ends a pairing on screen (21 §22.2 S3-7)
  const box = $("clip");
  const s = await call("/api/clips/status");
  const head = el("div", "head");
  const title = el("h2", "", "Chrome 剪藏");
  title.id = "clipTitle";
  const state = s.error ? ["off", "读不到状态"] : s.paired ? ["ok", "已连接"] : s.installed ? ["off", "已准备，还没配对"] : ["off", "没有安装"]; // optional: no ice (21 §23.3)
  head.append(title, el("span", `state ${state[0]}`, state[1]));
  const nodes = [head, el("p", "muted", "在 Chrome 里把正在看的网页发给 Gohan：只在你点的时候，只读你点的那一页。")];
  const alert = el("p", "alert");
  alert.setAttribute("role", "alert"); alert.hidden = true;
  const fail = (m) => { alert.textContent = m; alert.hidden = false; };
  const status = el("p", "muted");
  status.setAttribute("role", "status");
  if (note) status.textContent = note;
  if (s.error) { box.replaceChildren(...nodes, alert); fail(s.error); return; }
  const install = (label) => {
    const b = el("button", "", label);
    b.type = "button"; b.className = "cinstall";
    b.onclick = async () => {
      b.disabled = true;
      const r = await call("/api/clips/install", {});
      if (r.error) { b.disabled = false; fail(r.error); return; }
      renderClip(`已放好 ${r.version}：${r.dir}`);
    };
    return b;
  };
  if (!s.installed) {
    const acts = el("div", "acts"); acts.append(install("准备扩展"));
    nodes.push(acts, el("p", "why", "扩展文件会放到这台 Mac 上的一个文件夹里，之后在 Chrome 里加载它。"));
  } else {
    if (s.update) {
      const acts = el("div", "acts"); acts.append(install("更新文件"));
      nodes.push(el("p", "", `有新版本 ${s.bundled}（现在是 ${s.version}）。更新文件以后，在 chrome://extensions 点 Gohan 剪藏的刷新按钮。`), acts);
    }
    if (!s.paired) {
      const where = el("p", "muted", `扩展文件在：${s.dir}`);
      const show = el("button", "quiet", "在访达中显示");
      show.type = "button"; show.className = "quiet creveal";
      show.onclick = async () => {
        const r = await call("/api/clips/reveal", {});
        if (r.error) fail(r.error); else status.textContent = r.copy ? "（测试副本不打开访达）" : "已在访达中打开。";
      };
      const copy = el("button", "quiet", "复制 chrome://extensions");
      copy.type = "button"; copy.className = "quiet ccopy";
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText("chrome://extensions"); status.textContent = "已复制：在 Chrome 地址栏粘贴打开。"; }
        catch { status.textContent = "没能复制：请在 Chrome 地址栏输入 chrome://extensions"; }
      };
      const acts = el("div", "acts"); acts.append(show, copy);
      const how = el("ol", "how");
      how.append(el("li", "", "在 Chrome 打开 chrome://extensions（网页不能直接打开它：用上面的按钮复制，再粘贴到地址栏）。"),
        el("li", "", "打开右上角的「开发者模式」。Chrome 会提示“开发者模式扩展”，这是正常的。"),
        el("li", "", "点「加载已解压的扩展程序」，选上面那个文件夹。"));
      nodes.push(where, acts, how);
      // pairing (from the dialog): a 6-digit code for the extension's popup, valid 5 minutes
      const pair = el("button", "", "连接 Chrome 扩展");
      pair.type = "button"; pair.className = "cpair";
      const codeBox = el("div", "fields");
      pair.onclick = async () => {
        pair.disabled = true;
        const r = await call("/api/clips/pair-start", {});
        if (r.error) { pair.disabled = false; fail(r.error); return; }
        pair.hidden = true;
        const c = el("span", "code", r.code);
        c.dataset.clip = "code";
        codeBox.replaceChildren(el("span", "", "在 Chrome 里点 Gohan 剪藏的图标，输入配对码（5 分钟内有效）："), c);
        clearInterval(clipPoll);
        clipPoll = setInterval(async () => {
          const st = await call("/api/clips/status");
          if (st.paired || !st.codeOpen) { clearInterval(clipPoll); clipPoll = null; renderClip(st.paired ? undefined : "配对码过期了，可以再点「连接 Chrome 扩展」。"); }
        }, 2000);
      };
      const pacts = el("div", "acts"); pacts.append(pair);
      nodes.push(el("p", "", "装好以后连接："), pacts, codeBox);
    } else {
      nodes.push(el("p", "muted", `已连接（${String(s.at || "").slice(0, 10)}）：在网页上点 Gohan 剪藏的图标，就能发给 Gohan。`));
      const off = el("button", "quiet", "断开");
      off.type = "button"; off.className = "quiet off";
      off.onclick = async () => { off.disabled = true; const r = await call("/api/clips/disconnect", {}); if (r.error) { off.disabled = false; fail(r.error); return; } renderClip(); };
      const acts = el("div", "acts"); acts.append(off);
      nodes.push(acts);
    }
  }
  nodes.push(status, alert);
  box.replaceChildren(...nodes);
}

// ---- 第一次设置 (docs/gohan/21 §5.1, §21): the four steps' state and a jump each — the controls stay in their own
// sections (gohan-bc's revision of 5.1). Shown only while setup isn't finished. Nothing here grants anything; 「以后再说」
// only stores that she put the projects off (they stay undecided).
async function renderSetup() {
  const id = ++setupRender;
  const s = await call("/api/setup");
  if (id !== setupRender) return setupState;
  if (s.error || !Array.isArray(s.steps)) return setupState;
  setupState = s;
  $("setup").hidden = $("tocSetup").hidden = s.complete;
  if (s.complete) { $("start").hidden = true; $("remaining").textContent = ""; }
  $("setupLeft").textContent = s.remaining ? `还差 ${s.remaining} 步。做完的步骤会收起。` : "必做的三步都做完了。";
  // 47 §1.1: the required steps numbered, then the optional ones under their layer (工具 / 任务) — not counted
  let n = 0;
  const item = (x) => {
    const li = el("li", `${x.done ? "done" : x.later ? "later" : "todo"}${x.optional ? " optional" : ""}`);
    li.dataset.step = x.id;
    const st = el("div", "st");
    st.append(el("b", "", x.optional ? x.title : `${++n}. ${x.title}`), el("span", x.done ? "" : "muted", x.done ? `· ${x.line}` : x.line));
    if (x.note) { const nt = el("span", "why", x.note + " "); const a = el("a", "", "查看"); a.href = "#agents"; nt.append(a); st.append(nt); }
    li.append(st);
    if (!x.done) {
      const acts = el("div", "acts");
      const go = el("a", "", x.action);
      go.href = x.href || `#${x.id}`; go.className = "go";
      acts.append(go);
      if (x.id === "projects" && !x.later) {
        const later = el("button", "quiet", "以后再说");
        later.type = "button"; later.className = "quiet later";
        later.onclick = async () => {
          later.disabled = true;
          const r = await call("/api/setup", { later: true });
          if (r.error) { later.disabled = false; return; }
          await renderSetup(); await renderStatus();
        };
        acts.append(later);
      }
      li.append(acts);
    }
    return li;
  };
  const GROUPS = [["core", ""], ["tools", "工具（可选）"], ["tasks", "任务（可选）"]];
  const nodes = [];
  for (const [g, head] of GROUPS) {
    const xs = s.steps.filter((x) => (x.group || "core") === g);
    if (!xs.length) continue;
    if (head) nodes.push(el("p", "grp", head), el("p", "muted", g === "tools" ? "让 Gohan 帮你看邮件、日程这些，用到时再连，不算在上面的步骤里。" : "让 Gohan 在电脑上替你动手做事，用到时再弄，不算在上面的步骤里。"));
    const ol = el("ol", "steps");
    ol.dataset.group = g;
    ol.append(...xs.map(item));
    nodes.push(ol);
  }
  $("setupSteps").replaceChildren(...nodes);
  return s;
}
function refreshSetup() { clearTimeout(setupTimer); setupTimer = setTimeout(async () => { await renderSetup(); await renderStatus(); }, 200); }
await Promise.all([setupFirst, renderStatus(), refreshGoogle(), renderAdvanced(), renderMemory(), renderNotion(), renderClip()]);
await refreshFolders();
// a link from elsewhere (the assistant's notice, a health action) lands on its section once everything is drawn
if (location.hash.length > 1) jumpTo(decodeURIComponent(location.hash.slice(1)));
