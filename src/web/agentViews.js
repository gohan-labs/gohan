// What a Claude Code / Codex task, a relay and the author's terminals look like (moved from the assistant page's panel
// to the 任务 page — docs/gohan/49 §1.3; the rendering and every rule in it are unchanged, only the container is given).
// Results are agent output (untrusted): Markdown through the safe renderer, everything else textContent only.
import { renderMarkdown } from "/md.js";

export function el2(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
export function warnLine(text) { return el2("span", "warnline", text); }
export async function termPost(p, body) {
  const r = await fetch(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r ? r.json().catch(() => ({ error: "出错了" })) : { error: "连不上助理" };
}

export const AGENT_STATUS = { running: "正在查", done: "完成", failed: "没成功", stopped: "已停止", interrupted: "中断了" };
export const RELAY_STATUS = { queued: "排队中", ready: "等你点开始", running: "进行中", done: "完成", failed: "没成功", stopped: "已停止" };
// 「等你看」: what needs the author's decision. One rule for the 任务 page's column and the 对话 page's progress line
// (docs/gohan/56). Author 11-30 (49 §7 ②): a change waiting to be merged, a failed or interrupted task, a failed relay;
// docs/gohan/69a §2.4: a relay waiting for her 「开始」 click.
export const taskNeedsYou = (t) => ["failed", "interrupted"].includes(t.status) || Boolean(t.mode === "change" && t.status === "done" && t.diff?.files?.length && !t.merged && !t.discarded);
export const relayNeedsYou = (r) => r.status === "failed" || r.status === "ready";
const STEP_STATUS = { waiting: "等第一步", queued: "排队中", ready: "等你点开始", running: "正在做", done: "完成", failed: "没成功", stopped: "已停止", interrupted: "中断了" };
// docs/gohan/69a §1.4: the same words as the card when a click would bill an API account
export const BILLING_TEXT = (reason) => `这次不用你的 Claude 订阅，而是按 API 用量计费，钱从你的 API 账户里扣。原因：${reason}。`;
export const BILLING_WARN = "按用量收费，Gohan 看不到余额，也算不出这次要花多少。不想付这笔钱就点「取消」，然后把 Claude Code 改回用订阅登录。";
/** The cost, a tick and a button that stays grey until ticked (69a §1.4/§1.5). `go` gets no arguments; the tick is for this click only. */
export function billingConfirm(box, reasons, label, go) {
  const wrap = el2("div", "billing");
  wrap.append(el2("div", "warnline", BILLING_TEXT(reasons?.[0] || "Claude Code 的设置")), el2("div", "age mono", BILLING_WARN));
  const lab = el2("label", "always ackbox"); const tick = document.createElement("input"); tick.type = "checkbox";
  lab.append(tick, document.createTextNode(" 我知道这次按 API 计费"));
  const btn = el2("button", "btn amber", label); btn.type = "button"; btn.disabled = true;
  tick.onchange = () => { btn.disabled = !tick.checked; };
  btn.onclick = async () => { if (!tick.checked) return; btn.disabled = true; await go(); };
  wrap.append(lab, btn);
  box.append(wrap);
  return wrap;
}
/** 「接手」 (both buttons): a 409 with `billing` → ask, then send billingOk with the next click only */
export async function takeoverPost(id, billingOk) { return termPost("/api/agents/takeover", billingOk ? { id, billingOk: true } : { id }); }
export const WHO = (a) => (a === "codex" ? "Codex" : "Claude Code");
const short = (q) => (q.length > 60 ? q.slice(0, 58) + "…" : q);

export function agentTitle(task) { return { kicker: `${WHO(task.agent)} · ${task.mode === "change" ? "改文件（副本）" : "只读"} · ${task.project}`, title: short(task.question) }; }
export function relayTitle(r) { return { kicker: `接力 · ${WHO(r.first)} 做 → ${WHO(r.second)} 审 · ${r.project}`, title: short(r.question) }; }

/** One task, in full, into `box` (cleared first). `redraw` is called after an action that changes it. */
export function renderAgent(box, task) {
  box.replaceChildren();
  box.append(el2("div", "age mono agentstatus", `${AGENT_STATUS[task.status] || task.status}${task.model ? " · " + task.model : ""}`));
  if (task.status === "running") {
    const stop = el2("button", "btn ghost", "停止这个任务"); stop.type = "button";
    stop.onclick = async () => { stop.disabled = true; await fetch("/api/agents/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: task.id }) }).catch(() => {}); };
    box.append(stop);
  }
  if (task.result) { const lead = el2("div", "lead findings agentresult"); lead.append(renderMarkdown(task.result.slice(0, 6000))); box.append(lead); }
  if (task.mode === "change" && task.diff) {
    if (!task.diff.files.length) box.append(el2("div", "age mono", "没有改动任何文件"));
    else {
      // PLAN_DEMO_FIXES Fix 3: tables as cells, generated files as one line; the raw diff behind a toggle
      const sum = el2("pre", "agentdiff");
      for (const l of (task.diff.summary || task.diff.files.map((f) => `${f.red ? "⚠ " : ""}${f.path}  +${f.add} −${f.del}`).join("\n")).split("\n")) sum.append(el2("span", l.startsWith("⚠") ? "red" : "", l + "\n"));
      box.append(sum);
      if (task.diff.text) {
        const raw = document.createElement("details"); raw.className = "agentraw";
        raw.append(el2("summary", "age mono", "看原始差异"), el2("pre", "", task.diff.text));
        box.append(raw);
      }
      if (task.build) box.append(el2("div", task.build.status === "ran" ? "age mono" : "warnline", task.build.detail));
      const state = task.merged ? "已合并进项目" : task.discarded ? "已放弃这些改动" : "改动在单独的副本里，等你在卡片上决定是否合并";
      box.append(el2("div", "age mono", state));
      if (!task.merged && !task.discarded && task.status !== "running") {
        const drop = el2("button", "btn ghost", "放弃这些改动"); drop.type = "button";
        drop.onclick = async () => { drop.disabled = true; const r = await termPost("/api/agents/discard", { id: task.id }); if (r.error) { drop.disabled = false; drop.after(warnLine(r.error)); } };
        box.append(drop);
      }
    }
  }
  if (task.error) box.append(el2("div", "warnline", task.error));
  // T2 「接手」 (PLAN_AGENTS §17i/§17j): the author continues this conversation in Terminal — the server decides where
  if (task.takeover) {
    const wrap = el2("div", "takeover");
    const go = el2("button", "btn ghost", "接手——在 Terminal 里接着这段对话"); go.type = "button";
    const opened = (r) => { wrap.querySelectorAll(".warnline, .mailnote, .billing").forEach((n) => n.remove()); wrap.append(r.error ? warnLine(r.error) : el2("div", "age mono mailnote", `已在 Terminal 里打开「${r.session.label}」——在里面输入 /exit 结束${task.mode === "change" ? "；开着的时候不能合并或放弃" : ""}`)); };
    go.onclick = async () => {
      go.disabled = true; const r = await takeoverPost(task.id); go.disabled = false;
      // 69a §1.5: Claude Code's settings bill an API account → the cost, a tick, 「按 API 计费接手」
      if (r.billing) { wrap.querySelectorAll(".warnline, .mailnote, .billing").forEach((n) => n.remove()); billingConfirm(wrap, r.billing, "按 API 计费接手", async () => opened(await takeoverPost(task.id, true))); return; }
      opened(r);
    };
    wrap.append(go, el2("div", "age mono", `这段对话读过外部内容（项目文件里别人写的内容、邮件等）——Claude Code 运行任何会改东西的命令前都会问你${task.mode === "change" ? "；只能改这个副本，改完回来合并时会给你新的差异" : ""}`));
    box.append(wrap);
  }
  if (task.progress?.length && task.status === "running") {
    const ol = el2("ol", "sources agentprog");
    for (const l of task.progress) ol.append(el2("li", "age mono", l));
    box.append(ol);
  }
  const quota = task.billing ? `按 API 计费（${task.billing}）` : "用你的订阅额度"; // 69a §1.3: what init reported
  box.append(el2("div", "foot mono", task.mode === "change" ? `Claude Code 只在单独的副本里改文件：不能运行命令、不能联网；你点了才合并 · ${quota}` : task.agent === "codex" ? "Codex 在你的项目里只读：只能读这个项目的文件和它在 Claude Code 里的记忆（如果有），不能改、不能联网，读不到你的其他文件 · 用你的 ChatGPT 额度" /* 70 A5 */ : `Claude Code 在你的项目里只读：只能读文件和搜索，不能改、不能联网 · ${quota}`));
}

// docs/gohan/16 §4A: a relay — one agent does the request, the other reviews it; both read-only, one card at the end
export function renderRelay(box, r) {
  box.replaceChildren();
  box.append(el2("div", "age mono agentstatus", `${RELAY_STATUS[r.status] || r.status}${r.waiting ? " · " + r.waiting : ""}`));
  const active = r.status === "queued" || r.status === "ready" || r.status === "running";
  // docs/gohan/69a §2.3–§2.4 (author D2/D3): the next step starts only on this button — it waits however long
  if (r.status === "ready") {
    const label = r.step === 2 ? "开始第二步" : "开始";
    const wrap = el2("div", "relayready");
    wrap.append(el2("div", "age mono", r.step === 2 ? `第一步做完了。点「开始第二步」，才会交给 ${WHO(r.second)} 审；不点就一直停着。` : "现在可以开始了。点「开始」才会开始；不点就一直停着。"));
    const go = el2("button", "btn amber", label); go.type = "button";
    const answer = (j) => {
      wrap.querySelectorAll(".warnline, .billing").forEach((n) => n.remove());
      if (j.needsBilling) { billingConfirm(wrap, j.needsBilling, `按 API 计费${label}`, async () => answer(await termPost("/api/relays/proceed", { id: r.id, billingOk: true }))); return; }
      if (j.error) { go.disabled = false; wrap.append(warnLine(j.error)); }
    };
    go.onclick = async () => { go.disabled = true; answer(await termPost("/api/relays/proceed", { id: r.id })); };
    wrap.append(go);
    box.append(wrap);
  }
  if (active) {
    const stop = el2("button", "btn ghost", "停止整条接力"); stop.type = "button";
    stop.onclick = async () => { stop.disabled = true; await fetch("/api/relays/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: r.id }) }).catch(() => {}); };
    box.append(stop);
  }
  const ol = el2("ol", "sources agentprog relaysteps");
  r.steps.forEach((st, i) => {
    ol.append(el2("li", "age mono", `${i === 0 ? "第一步" : "第二步"} · ${WHO(st.agent)}${st.role === "draft" ? " 做" : " 审"}：${STEP_STATUS[st.status] || st.status}`));
    for (const l of st.progress || []) ol.append(el2("li", "age mono relayprog", "　" + l));
  });
  box.append(ol);
  const section = (title, text) => { box.append(el2("h3", "relayhead", title)); const lead = el2("div", "lead findings agentresult"); lead.append(renderMarkdown(text)); box.append(lead); };
  if (r.draft) section(`${WHO(r.first)} 的结果`, r.draft.slice(0, 20000));
  if (r.review) section(`${WHO(r.second)} 的审查意见`, r.review.slice(0, 20000));
  if (r.review != null) section("分歧", r.divergence || "审查者没有写「分歧」这一段。");
  if (r.error) box.append(el2("div", "warnline", r.error));
  box.append(el2("div", "foot mono", `两步都只读。第一步做完会告诉你；你点「开始第二步」，${r.second === "codex" ? "方案才会交给 Codex（用你的 ChatGPT 额度）审查" : `结果才会交给 Claude Code（${r.billing ? "按 API 计费" : "用你的 Claude 订阅额度"}）审查`}，不点就一直停着：审查者只在 Gohan 的临时文件夹里看这份结果，读不到你的项目和其他文件。两步都不会自动修改任何东西。`));
}

// PLAN_AGENTS §17d T1: the author's tmux terminals — 「打开」 opens Terminal.app on the Mac; nothing here shows terminal output
export async function renderTerm(box, note) {
  box.replaceChildren();
  const j = await fetch("/api/term").then((r) => r.json()).catch(() => ({ error: "连不上助理" }));
  if (j.error) { box.append(warnLine(j.error)); return; }
  const bar = el2("div", "termnew");
  const sel = el2("select"); sel.setAttribute("aria-label", "新终端开在哪里");
  sel.append(new Option("主目录", ""), ...(j.projects || []).map((p) => new Option(p.label, p.id)));
  const add = el2("button", "btn", "新终端"); add.type = "button";
  add.onclick = async () => { add.disabled = true; const r = await termPost("/api/term/new", { project: sel.value }); renderTerm(box, r.error ? { warn: r.error } : { text: `已开好「${r.session.label}」——点「打开」在 Terminal 里用它` }); };
  bar.append(sel, add);
  box.append(bar);
  if (note?.warn) box.append(warnLine(note.warn));
  else if (note?.text) box.append(el2("div", "age mono mailnote", note.text));
  const ol = el2("ol", "sources terms");
  if (!j.sessions.length) ol.append(el2("li", "age mono", "还没有终端——选好位置，点「新终端」"));
  for (const t of j.sessions) {
    const li = el2("li");
    const who = el2("span", "who"); who.append(document.createTextNode(t.label), el2("span", "age mono", ` · ${t.project} · ${new Date(t.created).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}${t.attached ? " · 有窗口在用" : ""}`));
    const open = el2("button", "btn ghost", "打开"); open.type = "button";
    open.onclick = async () => { open.disabled = true; const r = await termPost("/api/term/open", { name: t.name }); renderTerm(box, r.error ? { warn: r.error } : { text: `已在 Terminal 里打开「${t.label}」` }); };
    li.append(who, open, el2("code", "manual", t.manual));
    ol.append(li);
  }
  box.append(ol, el2("div", "foot mono", "终端是你自己的 shell：助理不会往里面输入，也不会关掉它；在终端里输入 exit 就关掉了（Claude 那几行输入 /exit） · 关掉 Terminal 窗口，终端还在"));
}
