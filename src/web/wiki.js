// "我的维基" — the author's personal wiki (PLAN_M4). A friendly reading/editing app over
// /api/wiki: the author never sees files or Markdown. Every edit autosaves and marks the text
// as theirs ("confirmed"), so the nightly re-summary can never overwrite it.

import { pickLatest, answersHtml } from "/wikiDays.js";

const $ = (id) => document.getElementById(id);
const view = $("view");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

const TYPE_ZH = { project: "项目", topic: "主题", person: "人物", concept: "概念", story: "故事线" };
const ITEM_ZH = { did: "做了", learned: "学到", stuck: "卡住", decided: "决定", next: "下一步", outcome: "结果", felt: "感受" };
const KIND_ZH = { goal: "目标", preference: "偏好", fact: "事实" }; // not 「关于我」: that is the whole section (21 §5.6)
const PROV_ZH = { observed: "来自记录", inferred: "助理推断", confirmed: "你已确认" };

async function api(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw Object.assign(new Error(j.error || `request failed (${r.status})`), { status: r.status });
  return j;
}

// ---- toast with optional undo ----
let toastTimer = null;
function toast(msg, undo) {
  $("toastMsg").textContent = msg;
  const btn = $("toastUndo");
  btn.hidden = !undo;
  btn.onclick = async () => { hide(); if (undo) { await undo(); refresh(); } };
  const hide = () => $("toast").classList.remove("show");
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, undo ? 6000 : 1800);
}

// ---- ui plan (docs/gohan/30-ui-plan.md) U8: a button that calls the server is disabled while the request runs; a failure
// leaves one line and 「重试」 beside it (nothing typed is lost); success is announced in the status region that is in the
// page from the start, and focus goes to the row that now shows the result.
let focusAfter = null; // 61 step 5: the column the action started in is searched first
const say = (msg) => { const l = $("live"); if (!l) return; l.textContent = ""; setTimeout(() => (l.textContent = msg), 30); }; // cleared first: the same words twice are read twice
async function press(btn, fn, okMsg, focusSel) {
  const row = btn.closest("[data-press]") || btn.parentElement;
  const btns = [...row.querySelectorAll("button")];
  btns.forEach((b) => (b.disabled = true));
  row.querySelector(":scope > .why")?.remove();
  try {
    await fn();
    say(okMsg); toast(okMsg);
    focusAfter = focusSel || null;
    await refresh(btn);
  } catch (e) {
    btns.forEach((b) => (b.disabled = false));
    const w = document.createElement("p"); w.className = "why";
    w.textContent = `没有成功：${e.message} `;
    const r = document.createElement("button"); r.className = "act"; r.type = "button"; r.textContent = "重试";
    r.onclick = () => press(btn, fn, okMsg, focusSel);
    w.append(r); row.append(w); say(`没有成功：${e.message}`); btn.focus();
  }
}
const STALE_ZH = { answered: "你回答了关于这里的问题", "step-removed": "你调整了这条故事线", merged: "你调整了这条故事线", split: "你调整了这条故事线", "record-gone": "它依据的记录被撤回或改写了" };
function staleLine(pg) {
  if (!pg.stale) return "";
  const next = pg.nightlyOn === false ? "每晚整理关着，概述不会自动重写。" : pg.summaryUserEdited ? "你改过这里的概述，不会被覆盖；要看一下吗？" : pg.stale.code === "answered" ? "下次整理时会按你的回答重写概述。" : "下次整理时会重写概述。";
  // 32 §2: on a project / topic page, merged / split mean the author merged two pages / undid that
  const why = pg.type !== "story" && pg.stale.code === "merged" ? "你把另一页合进了这里" : pg.type !== "story" && pg.stale.code === "split" ? "你撤销了一次合并" : STALE_ZH[pg.stale.code] || "依据有变化";
  return `<p class="stale">依据变了：${esc(why)}。${next}</p>`;
}
const MS_ZH = { decision: "决定", outcome: "结果", turn: "转折" };
const mdate = (d) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;

// ---- inline editing: click → edit in place; Enter/blur saves, Esc cancels ----
function editable(el, save, { multiline = false } = {}) {
  el.classList.add("ed");
  el.title = "点击编辑";
  el.addEventListener("click", () => {
    if (el.isContentEditable) return;
    const before = el.textContent;
    // plaintext-only keeps pasted text plain (Chrome/Safari); older browsers fall back to true.
    try { el.contentEditable = "plaintext-only"; } catch {}
    if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    let done = false;
    const finish = async (commit) => {
      if (done) return;
      done = true;
      el.contentEditable = "false";
      const after = el.textContent.trim();
      if (!commit || after === before.trim()) { el.textContent = before; return; }
      if (!after) { el.textContent = before; toast("内容不能为空"); return; }
      try { await save(after); toast("已保存"); refresh(el); } catch (e) { el.textContent = before; toast("保存失败：" + e.message); }
    };
    el.onkeydown = (e) => {
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
      else if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && (!multiline || !e.shiftKey)) { e.preventDefault(); finish(true); }
    };
    el.onblur = () => finish(true);
  });
}

const sourceLabel = (s) => {
  const parts = String(s).split(":");
  const [kind, id = ""] = parts;
  if (kind === "git") return `提交 ${parts[parts.length - 1].slice(0, 7)}`;
  if (kind === "cc") return "Claude Code";
  if (kind === "cx") return "Codex";
  if (kind === "agent") return parts[parts.length - 1] === "result" ? "任务回答" : "Gohan 派的任务";
  if (kind === "drive") return "团队文件";
  if (kind === "chat") return "对话";
  if (kind === "practice") return "一次练习";
  if (kind === "answer") return "你的回答";
  if (kind === "session") return "一次练习";
  if (kind === "brief") return "项目概览";
  if (kind === "cal") return "日历";
  return s;
};
// 61 step 6 (brief §3 来源跳转): the server's mark for each 「对话」 source of the view being drawn (GET /api/wiki/day and
// /api/wiki/page `marks`): {own, shown, why?, date?, anchor?, time?}. The page never builds an anchor from a chat: id.
let marks = {};
// Sources as a quiet footnote line (spec A4), not a row of badges. With a date, each source can
// be tapped to show the stored (redacted) record it came from — "你怎么知道的".
// 61 step 6: the author's own line that 「那天你说的话」 shows → a link 「对话 14:03」 to that line (more than 3: 「对话 14:03 等
// N 句」); her own line that can't be shown now → a link to that day, where one line on top says why; a Gohan reply →
// 「Gohan 的回答」, which still opens the stored record; anything else as before.
function chips(sources, max = 6, date = "") {
  if (!sources?.length) return "";
  // same label repeated (three Claude Code turns) → one chip "Claude Code ×3"; tapping it cycles through them
  const groups = new Map();
  const add = (key, s) => groups.set(key, [...(groups.get(key) || []), s]);
  for (const s of sources.slice(0, max)) {
    const m = String(s).startsWith("chat:") ? marks[s] : null;
    if (m?.own && m.shown && m.date && m.anchor) add("\u0001own", s);
    else if (m?.own && m.date) add("\u0001hidden", s);
    else if (m?.why === "gohan") add("Gohan 的回答", s);
    else add(sourceLabel(s), s);
  }
  const shown = [...groups].map(([label, ids]) => {
    if (label === "\u0001own") {
      const ms = ids.map((id) => marks[id]);
      const link = (m, text) => `<a class="srclink" href="#/d/${esc(m.date)}/at/${esc(m.anchor)}" data-jday="${esc(m.date)}" data-jump="${esc(m.anchor)}">${text}</a>`;
      return ms.length > 3 ? link(ms[0], `对话 ${esc(ms[0].time)} 等 ${ms.length} 句`) : ms.map((m) => link(m, `对话 ${esc(m.time)}`)).join(" · ");
    }
    if (label === "\u0001hidden") {
      const m = marks[ids[0]];
      return `<a class="srclink" href="#/d/${esc(m.date)}" data-jday="${esc(m.date)}" data-why="${esc(m.why || "")}">对话${ids.length > 1 ? ` ×${ids.length}` : ""}</a>`;
    }
    const text = esc(label) + (ids.length > 1 ? ` ×${ids.length}` : "");
    return date && /^(cc|cx|agent|drive|git|chat|practice|cal|answer):/.test(ids[0])
      ? `<button class="srcbtn" data-trace="${esc(ids[0])}" data-traces="${esc(ids.join("|"))}" data-date="${esc(date)}" title="看原始记录">${text}</button>`
      : `<span title="${esc(ids.join(", "))}">${text}</span>`;
  }).join(" · ");
  const more = sources.length > max ? ` · 另 ${sources.length - max} 个` : "";
  return `<div class="src">来源：${shown}${more}</div>`;
}
// 61 step 6: a stored 「对话」 record starts with the nightly's English words for who spoke — shown in plain Chinese
const speakerZh = (t) => String(t ?? "").replace(/^author said: /, "你说：").replace(/^assistant replied: /, "Gohan 说：");
function wireTraces(root = view) {
  // 61 step 6: a source link to a line of the day already in the middle scrolls there (the address stays); one that
  // can't be shown says why on top of that day
  root.querySelectorAll("a[data-jday]").forEach((a) => (a.onclick = (ev) => {
    ev.stopPropagation();
    const day = a.dataset.jday;
    const here = view.dataset.day === day && view.querySelector("section.words");
    if (a.dataset.jump) {
      if (!here) return; // the hash change opens that day at that line
      ev.preventDefault();
      jumpTo(a.dataset.jump);
    } else {
      if (!here) { pendingWhy = { date: day, why: a.dataset.why || "" }; return; }
      ev.preventDefault();
      clearHit();
      showWhy(a.dataset.why || "");
    }
  }));
  root.querySelectorAll("[data-trace]").forEach((b) => (b.onclick = async (ev) => {
    ev.stopPropagation();
    const host = b.closest(".src");
    const open = host.nextElementSibling?.classList.contains("tracebox") ? host.nextElementSibling : null;
    // a grouped chip ("Claude Code ×3") steps through its records; past the last one it closes
    const all = (b.dataset.traces || b.dataset.trace).split("|");
    let id = all[0];
    if (open && all.includes(open.dataset.id)) {
      const next = all.indexOf(open.dataset.id) + 1;
      open.remove();
      if (next >= all.length) return;
      id = all[next];
    } else open?.remove();
    const box = document.createElement("div");
    box.className = "tracebox";
    box.dataset.id = id;
    try {
      const t = await api(`/api/wiki/trace?date=${encodeURIComponent(b.dataset.date)}&id=${encodeURIComponent(id)}`);
      const pos = all.length > 1 ? ` · ${all.indexOf(id) + 1}/${all.length}` : "";
      box.innerHTML = `<div class="mono">${esc(sourceLabel(t.id))}${t.project ? " · " + esc(t.project) : ""} · ${esc(new Date(t.at).toLocaleString("zh-CN", { hour12: false }))}${pos}</div><div>${esc(speakerZh(t.text))}</div>`
        + (t.url && /^https:\/\/(docs|drive)\.google\.com\//.test(t.url) ? `<div><a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">在 Google 云端硬盘打开</a></div>` : "")
        + (t.hasFull ? `<div><button class="srcbtn" data-full>看完整回答</button></div>` : "");
      const fb = box.querySelector("[data-full]");
      if (fb) fb.onclick = async (e2) => {
        e2.stopPropagation();
        try {
          const r = await api(`/api/wiki/agent-result?date=${encodeURIComponent(b.dataset.date)}&id=${encodeURIComponent(id)}`);
          const pre = document.createElement("div");
          pre.style.whiteSpace = "pre-wrap"; pre.style.marginTop = "6px";
          pre.textContent = r.text; // the agents' words: text only, never HTML
          fb.replaceWith(pre);
        } catch { fb.textContent = "完整回答已不在本机"; }
      };
    } catch { box.textContent = "这条原始记录已不在本机（可能已被清理或撤回授权）。"; }
    host.after(box);
  }));
}

// ---- home ----
// docs/gohan/61 step 0: the hour comes from the job's own schedule (/api/nightly `next`: "YYYY-MM-DD HH:MM", or "HH:MM"
// before the first health check) — never written into the page; an hour that isn't in the evening → just 「今晚」
function nightAt(night) {
  const m = /(?:^|\s)(\d{1,2}):(\d{2})$/.exec(String(night?.next ?? ""));
  const h = m ? Number(m[1]) : NaN, min = m ? Number(m[2]) : NaN;
  if (!(h >= 18 && h <= 23) || !(min >= 0 && min <= 59)) return null;
  return { h, min, label: `${h - 12} 点${min ? ` ${min} 分` : ""}` };
}

// 61 step 4 (decision 4): the calendar day the buttons act on, from the server ("12 月 11 日")
const todayWords = (night) => night?.plain?.todayLabel || "今天";
/** 61 step 4: /api/nightly's plain lines — the same ones 设置 · 记忆 shows; 「详情」 leads to 设置 here */
function plainLinesHtml(night) {
  return (night?.plain?.lines || []).map((l) => {
    const href = l.link ? (l.link.href === "#details" ? "/connections#memory" : l.link.href) : "";
    const ext = /^https?:/.test(href) ? ` target="_blank" rel="noopener"` : "";
    return `<p class="pline${l.alert ? " why" : ""}" data-line="${esc(l.key)}"${l.alert ? ` role="status"` : ""}>${esc(l.text)}${l.link ? ` · <a href="${esc(href)}"${ext}>${esc(l.link.label)}</a>` : ""}</p>`;
  }).join("");
}

// docs/gohan/61 step 0 §2: no day to show yet → one big card that says what really happens next, from four facts: the
// nightly on or not (/api/nightly `on`), tonight skipped or its hour passed, a day page (pickLatest), and whether
// 「从你以前的记录生成」 would import anything (/api/wiki `seedable`, only sent while there is no day to show)
function firstPageCard(night, seedable, now = new Date()) {
  const at = nightAt(night);
  let big, line;
  if (!night) {
    big = "还没有日记";
    line = `到<a href="/connections#memory">设置</a>里打开「每晚帮你写日记」，Gohan 每晚把你当天说的话写成一页。`;
  } else if (!night.on) {
    big = "还没有日记";
    line = `打开「每晚帮你写日记」，Gohan 每晚${at ? ` ${esc(at.label)}` : ""}把你当天说的话写成一页。`;
  } else if (night.paused) {
    big = `明晚${at ? ` ${esc(at.label)}` : ""}写第一页`;
    line = `${esc(todayWords(night))}说的话不写进日记。明天和 Gohan 说几句，后天早上来这里看。`;
  } else if (night.plain?.configBroken) {
    big = "整理设置读不了";
    line = `修好之前每晚不整理。到<a href="/connections#memory">设置</a>里看看详情。`;
  } else if (at && now.getHours() * 60 + now.getMinutes() >= at.h * 60 + at.min) {
    // 61 step 4: past the hour, what /api/nightly's plain state says about TODAY (the run records, the day page,
    // lastPlainRun, the lock) — never a guess. A known cause is named with its one action; anything else: no promise.
    const st = night.plain?.todayState, bad = !!night.plain?.trouble;
    if (!bad && st === "running") {
      big = "今晚的日记正在写";
      line = "写好就会出现在这里。";
    } else if (!bad && st === "empty") {
      big = "今天没有要写进日记的话";
      line = "明天和 Gohan 说几句，后天早上来这里看。";
    } else if (bad || st === "failed") {
      const c = night.plain?.todayCause;
      big = "今晚的日记没写成";
      line = c ? `${esc(c.text)}<a href="${esc(c.link.href)}">${esc(c.link.label)}</a>` : `记录都还在。到<a href="/connections#memory">设置</a>里看看详情。`;
    } else {
      big = "今晚的日记还没写好";
      line = `${esc(at.label)}开始整理，写好就会出现在这里。明早来这里看。`;
    }
  } else {
    big = `今晚${at ? ` ${esc(at.label)}` : ""}写第一页`;
    line = "今天和 Gohan 说几句，明早来这里看。";
  }
  const seed = seedable ? `<div class="seedline"><button class="act" data-seed="1">从你以前的记录生成</button>
      <div class="dim">从口语练习记录和你在设置里关联的项目提交生成，不调用 AI，每一条注明来源。</div></div>` : "";
  return `<div class="card empty firstpage"><div class="big">${big}</div><div>${line}</div>${seed}</div>`;
}

// ---- 61 step 5: three columns. #days (left) and #side (right) come from one /api/wiki + /api/nightly read (loadSide);
// #view (middle) is the route. Choosing a day only fetches that day; an answer in the right column redraws the right
// column (and the middle only when what it shows depends on the answer). Each block is rendered once.
const ink = $("ink"), side = $("side"), daysEl = $("days");
let state = null; // { data: /api/wiki, night: /api/nightly | null }
let daysKey = "", loadedAt = 0;
const WEEK_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const weekday = (d) => WEEK_ZH[new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))).getUTCDay()]; // a calendar day: UTC, never the browser's zone
const dayTitle = (d) => `${mdate(d)} ${weekday(d)}`;
const dayBefore = (d) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) - 1)).toISOString().slice(0, 10);

async function loadSide() {
  // 61 step 7: the 「上周」 block has its own read (today's grants, checked afresh) — failing, only that block says so
  const [data, night, week] = await Promise.all([api("/api/wiki"), api("/api/nightly").catch(() => null), api("/api/wiki/week").catch(() => ({ state: "unreadable", lines: [] }))]);
  state = { data, night, week };
  loadedAt = Date.now();
  renderDays();
  renderTop();
  renderSide();
}

// the left column: the days Gohan really wrote, newest first. 「今天」 is the server's day (/api/nightly `today`). This
// year's days are listed; each earlier year is one closed fold. Rebuilt only when the list changes (its scroll stays).
function renderDays() {
  const list = state.data.dayList || [];
  const today = state.night?.today || "";
  const key = `${today}|${list.join(",")}`;
  if (key !== daysKey) {
    daysKey = key;
    if (!list.length) daysEl.innerHTML = `<div class="dayshead">每一天</div><p class="daysempty">第一页写好后，日期会出现在这里</p>`;
    else {
      const yesterday = today ? dayBefore(today) : "";
      const year = (today || new Date().toLocaleDateString("sv-SE")).slice(0, 4);
      const item = (d) => {
        const rel = d === today ? "今天" : d === yesterday ? "昨天" : "";
        return `<li><a href="#/d/${esc(d)}" data-day="${esc(d)}">${rel ? `<span class="rel">${rel}</span> · <time datetime="${esc(d)}">${esc(mdate(d))}</time>` : `<time datetime="${esc(d)}">${esc(dayTitle(d))}</time>`}</a></li>`;
      };
      // 61 step 5 B3 (brief §4.1): within a year, each month starts with a plain (not clickable) line 「12 月」
      const byMonth = (ds) => {
        const months = new Map();
        for (const d of ds) { const m = d.slice(0, 7); months.set(m, [...(months.get(m) || []), d]); }
        return [...months].map(([m, md]) => `<div class="daymonth" data-month="${esc(m)}">${Number(m.slice(5))} 月</div><ul class="daylist">${md.map(item).join("")}</ul>`).join("");
      };
      const years = new Map();
      for (const d of list) { const y = d.slice(0, 4); years.set(y, [...(years.get(y) || []), d]); }
      let html = `<div class="dayshead">每一天</div>`;
      for (const [y, ds] of years)
        html += y === year ? byMonth(ds)
          : `<details class="dayyear" data-year="${esc(y)}"><summary>${esc(y)} 年（${ds.length} 天）</summary>${byMonth(ds)}</details>`;
      daysEl.innerHTML = html;
    }
  }
  $("pickDay").hidden = !list.length; // nothing to pick yet → no button
  markDay();
}
// the day the middle shows is marked (aria-current). B4 (postreview S3-3): only a route change (reveal) opens its
// year's fold and scrolls it into the left column's own view — a redraw after an action leaves both as the person left them
function markDay(reveal = false) {
  if (!state) return;
  const h = hashRoute();
  const sel = h.startsWith("/d/") ? dayRoute(h).date : h === "/" || h === "/about" ? state.data.dayList?.[0] || "" : "";
  let cur = null;
  daysEl.querySelectorAll("a[data-day]").forEach((a) => {
    if (a.dataset.day === sel) { a.setAttribute("aria-current", "page"); cur = a; } else a.removeAttribute("aria-current");
  });
  if (!cur || !reveal) return;
  const fold = cur.closest("details");
  if (fold && !fold.open) fold.open = true;
  const r = cur.getBoundingClientRect(), c = daysEl.getBoundingClientRect();
  if (c.height && (r.top < c.top || r.bottom > c.bottom)) daysEl.scrollTop += r.top - c.top - c.height / 2;
}

// 61 step 5 (author 12-12, Q2=b): the nightly's alert line, when there is one, also sits on top of the middle column at
// every width (the same words as the nightly card's line); the broken-file line sits there too
function renderTop() {
  const { data, night } = state;
  const plain = night?.plain || {};
  const alerts = night && (night.on || plain.configBroken) ? (plain.lines || []).filter((l) => l.alert) : [];
  let html = "";
  // PLAN_IMPROVE 0.2: a broken file is named in one line; the rest of the wiki works (the file is untouched)
  if (data.brokenHint) html += `<p class="hint broken-hint" role="status">${esc(data.brokenHint)}</p>`;
  html += alerts.map((l) => {
    const href = l.link ? (l.link.href === "#details" ? "/connections#memory" : l.link.href) : "";
    const ext = /^https?:/.test(href) ? ` target="_blank" rel="noopener"` : "";
    return `<p class="why" data-topline="${esc(l.key)}">${esc(l.text)}${l.link ? ` · <a href="${esc(href)}"${ext}>${esc(l.link.label)}</a>` : ""}</p>`;
  }).join("");
  $("inkTop").innerHTML = html;
  // 61 step 5 (Q1=b; B3 brief §4.2): in one and two columns (main area <1040, the card under the diary), 「等你回 N」 jumps
  // to the card when something waits for an answer — CSS shows it there
  const n = data.pending.about.length + (data.pending.questions || []).filter((q) => !q.answered).length;
  const tp = $("toPending");
  tp.hidden = !n;
  tp.textContent = `等你回 ${n}`;
}

// ---- 61 step 7 (brief §3, design review 1–10): 「上周」 on top of the right column — the last week that ended, at most 3
// lines (open / kept patterns that pass today's grants), each followed by its days (#/d/…); only 「不对」 (keep stays on the
// earlier week's card); a rejected one says 「已不再提类似的 · 撤销」 for 7 days. A state line otherwise; nothing when the
// nightly or the weekly patterns are off, or there is no diary at all.
// B3 (brief §6): 「上周」, not 「这一周」 (§6.1); the state line is the server's `say` (weekStateLine — the tool says the same;
// §6.7); no links in it (§6.4: after two tries nothing can be done; 「读不了」 has no one row in 设置 · 记忆 that matches —
// the nightly card in this column already names a broken config); in three columns with something waiting, 「等你回 N →」
// above it (§6.5); the range never wraps (§6.9).
/** only when /api/wiki/week itself can't be reached (the server's own failure already carries `say`); tests/inkStep7B3 checks
 * it is weekStateLine("unreadable") word for word */
const WEEK_UNREACHABLE = "授权或整理记录读不了，上周的小结先不显示。";
/** pid → the first words of a line she said 「不对」 to (this page only, never stored): the 撤销 button's name. The server
 * sends a rejected line without words (prereview-security S3-3). */
const rejectedWords = new Map();
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const first12 = (t) => [...String(t)].slice(0, 12).join("");
const weekRange = (from, to) => from.slice(0, 7) === to.slice(0, 7) ? `${mdate(from)}–${Number(to.slice(8, 10))} 日` : `${mdate(from)}–${mdate(to)}`;
const weekNeeds = (week) => week?.state === "failed" || week?.state === "unreadable";
function weekHtml(week, data, night) {
  if (!week || week.state === "off" || !data.dayList?.length || (night && !night.on)) return "";
  const range = DAY_RE.test(week.from || "") && DAY_RE.test(week.to || "") ? `<span class="wkrange"> · ${esc(weekRange(week.from, week.to))}</span>` : "";
  const n = data.pending.about.length + (data.pending.questions || []).filter((q) => !q.answered).length;
  let html = n ? `<p class="wkpending"><button type="button" data-topending>等你回 ${n} →</button></p>` : "";
  html += `<h2 id="weekHead">上周${range}</h2><div class="card thisweek">`;
  const lines = week.lines || [];
  const said = lines.filter((l) => !l.undoable);
  if (week.state !== "ready" || !said.length) {
    const line = week.say || WEEK_UNREACHABLE;
    html += `<p class="${weekNeeds(week) ? "wkneed" : "dim"}" data-wkstate="${esc(week.state)}">${esc(line)}</p>`;
  }
  for (const l of lines) {
    const pm = `data-week="${esc(week.week)}" data-pid="${esc(l.pid)}"`;
    if (l.undoable) { html += undoRow(l.pid, pm); continue; }
    const days = (l.days || []).filter((d) => DAY_RE.test(d));
    const links = days.map((d) => `<a href="#/d/${esc(d)}" aria-label="${esc(`${mdate(d)} ${weekday(d)}`)}">${esc(weekday(d))}</a>`).join(" · ");
    html += `<div class="pat" data-press><div class="wktext">${esc(l.text)}${links ? ` <span class="wkdays">${links}</span>` : ""}</div>
      <div class="qacts"><button class="act" ${pm} data-pat="reject" data-words="${esc(first12(l.text))}" aria-label="${esc(`这句不对：${first12(l.text)}`)}">不对</button></div></div>`;
  }
  return html + `</div>`;
}
/** 「已不再提类似的 · 撤销」 — B3 §6.9: 撤销 is named 「撤销：<its first 12 characters>」 (the words remembered on this page when
 * she said 不对; after a reload the server has none: 「撤销：已不再提类似的」) */
const undoRow = (pid, pm) => `<div class="pat" data-press><span class="answered" tabindex="-1" data-patdone="${esc(pid)}">已不再提类似的</span> <button class="act" ${pm} data-pat="undo" aria-label="${esc(`撤销：${rejectedWords.get(pid) || "已不再提类似的"}`)}">撤销</button></div>`;

function renderSide() {
  const { data, night, week } = state;
  const { pages, about, pending } = data;
  let html = weekHtml(week, data, night);
  const tw = $("toWeek");
  if (tw) tw.hidden = !html || !((week?.lines || []).some((l) => !l.undoable) || weekNeeds(week)); // B3 §6.9: failed / unreadable too

  // decisions first (conflicts, restore a deleted page), then follow-ups; newest first within each
  const rank = (q) => (q.kind === "conflict" ? 0 : q.kind === "tombstone" ? 1 : 2);
  const qs = [...(pending.questions || [])].sort((a, b) => rank(a) - rank(b) || b.date.localeCompare(a.date));
  if (pending.about.length || qs.length) {
    html += `<h2>等你回复</h2><div class="card pending">`;
    for (const a of pending.about)
      html += `<div class="row"><div class="txt">要记下这条吗？<br><b>${esc(a.text)}</b></div>
        <button class="act yes" data-confirm="${a.id}">记下</button><button class="act" data-forget="${a.id}">不用</button></div>`;
    const SHOW = 3; // a week of nights can leave many — the newest first, the rest folded
    qs.forEach((q, n) => {
      if (n === SHOW) html += `<details class="moreq"><summary class="mono">还有 ${qs.length - SHOW} 个问题</summary>`;
      const meta = `data-q="${esc(q.id)}" data-date="${esc(q.date)}" data-slug="${esc(q.slug || "")}" data-conflict="${esc(q.conflictId || "")}"`;
      // ui plan U1: answered today → the row stays and says what was decided (gone tomorrow)
      if (q.answered) {
        const shown = q.kind === "same" ? (q.answer === "不是同一件事" ? "好，以后不再问这两页" : q.answer.replace(/^合成一页/, "已合成一页")) : q.kind === "close" ? (q.answer === "收起" ? "已收起" : "30 天内不再提") : q.kind === "pending" ? (q.answer === "已完成" ? "已关掉" : q.answer === "已关掉（不用了）" ? "已关掉（不用了）" : "30 天内不再问") : `你的回答：${q.answer}`;
        html += `<div class="row"><div class="txt">${esc(q.text)}<div class="answered" tabindex="-1" data-done="${esc(q.id)}">${esc(shown)}</div></div></div>`;
      } else if (q.kind === "close")
        html += `<div class="row" data-press><div class="txt">${esc(q.text)}<div class="qacts"><button class="act yes" ${meta} data-closeq="1">收起这条线</button><button class="act" ${meta} data-closeq="0">先不收</button></div></div></div>`;
      else if (q.kind === "same") // 32 §2: the author picks which name stays; 不是 → never asked again
        html += `<div class="row" data-press><div class="txt">${esc(q.text)}<div class="qacts"><button class="act yes" ${meta} data-same="a">是，合成一页，叫「${esc(q.titleA || "")}」</button><button class="act yes" ${meta} data-same="b">是，叫「${esc(q.titleB || "")}」</button><button class="act" ${meta} data-same="no">不是</button></div></div></div>`;
      else if (q.kind === "pending")
        // 35 review S1: a question folded into this one, read live from its own day by the server (never copied into this one)
        html += `<div class="row" data-press><div class="txt">${esc(q.text)}${(q.foldedFrom || []).map((f) => `<div class="answered"><a href="#/d/${esc(f.date)}">${esc(mdate(f.date))}</a> 问过：${esc(f.text)}</div>`).join("")}<div class="qacts"><button class="act yes" ${meta} data-pdone="1">已完成</button><button class="act" ${meta} data-pdone="0">还没有</button></div></div></div>`;
      else if (q.kind === "conflict")
        html += `<div class="row"><div class="txt">${esc(q.text)}<div class="choices">
          <button class="act" ${meta} data-choice="keep">以原来为准</button><button class="act yes" ${meta} data-choice="take">以今天为准</button>
          <input ${meta} data-own="1" placeholder="或者自己写一句，回车保存" /></div></div></div>`;
      else if (q.kind === "tombstone")
        html += `<div class="row"><div class="txt">${esc(q.text)}</div><button class="act yes" ${meta} data-restore="1">恢复</button><button class="act" ${meta} data-dismiss="1">不用</button></div>`;
      else if (q.looks) // 33 §1: a later day's item looks like the answer — 「其实没有」 reopens it (never marked again)
        // 34 §1: or the question no longer needs asking (its premise is gone) — 「其实还要问」, never written as answered
        html += `<div class="row" data-press><div class="txt">${esc(q.text)}<div class="answered looks">${q.looks.kind === "moot" ? "看起来不用再问了：" : "看起来 "}<a href="#/d/${esc(q.looks.date)}">${esc(mdate(q.looks.date))}</a>${q.looks.kind === "moot" ? " " : " 已经有答案："}${esc(q.looks.text)}</div>
          <div class="qacts"><button class="act" ${meta} data-notyet="1">${q.looks.kind === "moot" ? "其实还要问" : "其实没有"}</button></div><input data-answer="${esc(q.id)}" data-date="${esc(q.date)}" data-slug="${esc(q.slug || "")}" placeholder="或者写一句，回车保存" /></div></div>`;
      else html += `<div class="row"><div class="txt">${esc(q.text)}<input data-answer="${esc(q.id)}" data-date="${esc(q.date)}" data-slug="${esc(q.slug || "")}" placeholder="写一句就行，回车保存" /></div></div>`;
    });
    if (qs.length > SHOW) html += `</details>`;
    html += `</div>`;
  }

  // M4.2 phase D, reworked by docs/gohan/47 review S2-5 (gohan-dd 11-27): the same meaning as the 设置 switch — on = the
  // switch is on AND the job is really there (/api/nightly `on`). The switch itself lives only in 设置 (one switch, one
  // place); here: the state, 「今晚先别写」 while it's on, and the way to the switch.
  if (night) {
    const on = !!night.on, at = nightAt(night);
    const plain = night.plain || {}, day = todayWords(night);
    // 61 step 4 3a (decision 4): the button's day is written out — that day's words never go into the diary
    const st = !on ? "没有打开。" : plain.configBroken ? "" : night.paused ? "开着" : `开着 · 今晚${at ? ` ${at.label}` : ""}写`;
    const btns = !on || plain.configBroken ? "" // the one way in is the link below, to the switch
      : night.paused ? `<button class="act" data-night="resume">今晚还是写吧</button>`
      // decision 2: today's page is already written — no 「今晚先别写」 (it couldn't keep its promise); undo stays in the terminal
      : plain.todayState === "written" ? `<span class="why" data-written>今天的日记已经写好了。要撤回，见<a href="/connections#memory">详情</a></span>`
      : `<span class="why">今天说了不想写进日记的话？点「今晚先别写」，${esc(day)}说的话就不会写进日记，以后也不会。</span><button class="act" data-night="skip_tonight">今晚先别写</button>`;
    const healthLine = on || plain.configBroken ? plainLinesHtml(night) : "";
    html += `<h2>每晚帮你写日记 <span class="dim">· 每天晚上${at ? ` ${esc(at.label)}` : ""}，把你说过的话整理到烂笔头</span></h2><div class="card nightly">${st ? `<div class="nstate">${st}</div>` : ""}${healthLine}<div class="nbtns">${btns}</div>
      <details class="nsrc"><summary class="mono">今晚会读的来源（${night.sources.length}）</summary><div>${night.sources.map(esc).join(" · ") || "—"}</div></details>
      <a class="more mono" href="/connections#memory">${on ? "在设置里管理 →" : "到设置里打开 →"}</a></div>`;
  }

  // ui plan U2: the weekly patterns — the last weeks that ended, each pattern answerable (keep / not right, undo 7 days)
  // 61 step 5: with no diary at all the block isn't shown (no week can end without one)
  // 61 step 7 (design 1=b): the last week that ended is the 「上周」 block above; this card keeps only the week before it,
  // checked the same way (weeklyView → summarizeWeek); not shown when that week has no record
  const wk = data.weekly;
  const shown = wk && wk.enabled && data.dayList?.length ? wk.weeks.slice(1).filter((w) => w.state !== "not-yet" && w.state !== "no-diary" && w.state !== "off") : [];
  if (shown.length) {
    html += `<h2>每周规律</h2><div class="card weekly">`;
    for (const w of shown) {
      html += `<div class="mono dim">${esc(mdate(w.from))} – ${esc(mdate(w.to))}</div>`;
      const live = w.patterns.filter((p) => p.status !== "rejected" || p.undoable);
      // B3 §6.6: the server's sentence for 「那一周」; unreadable / failed in the same ice blue as the 「上周」 block
      if (w.state !== "ready" || !live.length) html += `<p class="${weekNeeds(w) ? "wkneed" : "dim"}" data-wkstate="${esc(w.state)}">${esc(w.say || WEEK_UNREACHABLE.replace("上周", "那一周"))}</p>`;
      for (const pt of live) {
        const pm = `data-week="${esc(w.week)}" data-pid="${esc(pt.id)}"`;
        if (pt.status === "rejected") { html += undoRow(pt.id, pm); continue; }
        html += `<div class="pat" data-press><div>${esc(pt.text)}</div>
          <div class="ev">依据：${pt.evidence.map((e) => `<a href="#/d/${esc(e.date)}">${esc(e.date.slice(5))}</a>`).join(" · ")}</div>
          ${pt.question ? `<div class="q">${esc(pt.question)}</div>` : ""}
          ${pt.status === "kept" ? `<div class="answered" tabindex="-1" data-patdone="${esc(pt.id)}">已留意</div>` : `<div class="qacts"><button class="act yes" ${pm} data-pat="keep">对，继续留意</button><button class="act" ${pm} data-pat="reject" data-words="${esc(first12(pt.text))}">不对</button></div>`}</div>`;
      }
    }
    html += `<p class="foot">每周整理一次：把这一周的日页条目（包括你说过的心情和你的回答）、故事线的目标，以及前 3 周你没否认过的规律送给模型，都按你现在的授权核对；你否认过的规律不送。<a href="/connections#memory">可以在设置里关掉</a></p></div>`;
  }

  const stories = data.stories || [];
  if (stories.length) {
    html += `<h2>故事线</h2><div class="cards">${stories.map((st) => `<a class="card pagecard story" href="#/p/${encodeURIComponent(st.slug)}">
      <div class="t">${esc(st.title)} <span class="tag">故事线</span></div>
      ${st.goal ? `<div class="goal">${esc(st.goal)}</div>` : ""}
      ${st.last ? `<div class="s"><span class="mono">${esc(st.last.date.slice(5))}</span> ${esc(st.last.text)}</div>` : ""}
      <div class="m">${st.beats} 步${st.first ? ` · 从 ${esc(st.first)}` : ""}${st.inferred ? ` · ${st.inferred} 步待你确认` : ""}</div></a>`).join("")}</div>`;
  }

  // 30 §2.5 / direction ④: mood and life — only the person's own words, only when they chose to see it here
  const life = data.lifeSide;
  if (life) {
    // each part says whose words it is (design check 11-24): your own words / the assistant's weekly reading / story lines
    html += `<h2>心情和生活</h2><div class="card life">`;
    if (!life.felt.length && !life.patterns.length) html += `<p class="dim">最近 7 天没有记下你说过的心情。</p>`;
    if (life.felt.length) html += `<div class="lk">最近 7 天你自己说的</div><ul class="lifelist">${life.felt.map((f) => `<li><a class="d" href="#/d/${esc(f.date)}">${esc(f.date.slice(5))}</a> ${esc(f.text)}</li>`).join("")}</ul>`;
    if (life.patterns.length) html += `<div class="lk">跨天的心情规律（助理整理）</div>${life.patterns.map((p) => `<p class="lifepat">${esc(p.text)}</p>`).join("")}`;
    html += `<p class="foot">只在这台电脑上显示，不额外发送任何内容。<a href="/connections#memory">在设置里关掉</a></p></div>`;
  }

  html += `<h2>关于我</h2><div class="card about">`;
  const confirmed = about.filter((a) => a.status === "confirmed");
  if (!confirmed.length) html += `<div style="color:var(--ink2);font-size:14px">还没有内容。写下你的目标或偏好，助理会记住。</div>`;
  for (const kind of ["goal", "preference", "fact"]) {
    const items = confirmed.filter((a) => a.kind === kind);
    if (!items.length) continue;
    html += `<div class="grp"><div class="k">${KIND_ZH[kind]}</div>`;
    for (const a of items)
      html += `<div class="item"><div class="txt" data-about-edit="${a.id}">${esc(a.text)}</div>
        <div class="tools"><button class="icon" data-edit-about="${a.id}">编辑</button><button class="icon" data-forget="${a.id}" title="忘掉">删除</button></div></div>`;
    html += `</div>`;
  }
  html += `<div class="add"><select id="aboutKind"><option value="goal">目标</option><option value="preference">偏好</option><option value="fact">事实</option></select>
    <input id="aboutText" placeholder="比如：每周一上午不安排会议" /><button class="act yes" id="aboutAdd">添加</button></div></div>`;

  // 61 step 0: no topic page yet → no section (the first-page card says what comes next)
  if (pages.length) {
    html += `<h2>页面</h2>`;
    const card = (p) => `<a class="card pagecard" href="#/p/${encodeURIComponent(p.slug)}">
      <div class="t">${esc(p.title)} <span class="tag">${TYPE_ZH[p.type] || p.type}</span></div>
      ${p.goal ? `<div class="goal">目标：${esc(p.goal)}</div>` : ""}
      ${p.summary ? `<div class="s">${esc(p.summary)}</div>` : ""}
      <div class="m">${p.pending ? `<span class="amber">${p.pending} 件等你处理</span> · ` : ""}${p.entries} 条记录${p.lastDate ? ` · 最近 ${esc(p.lastDate)}` : ""}${p.conflicts ? ` · <span class="amber">${p.conflicts} 处待你决定</span>` : ""}</div></a>`;
    // 33 §2: pages with no summary and at most one record are folded (never deleted)
    const full = pages.filter((p) => !p.thin), thin = pages.filter((p) => p.thin);
    if (full.length) html += `<div class="cards">${full.map(card).join("")}</div>`;
    if (thin.length) html += `<details class="thinpages"><summary class="mono">还很薄的页面（${thin.length}）</summary><div class="cards">${thin.map(card).join("")}</div></details>`;
    html += `<div style="margin-top:14px"><button class="act" data-seed="1">用最新记录更新</button></div>`;
  }
  const kept = keepSide();
  side.innerHTML = html;
  kept();

  side.querySelectorAll("[data-confirm]").forEach((b) => (b.onclick = async () => { await api("/api/wiki/about", { action: "confirm", id: b.dataset.confirm }); toast("已记下"); refresh(b); }));
  side.querySelectorAll("[data-forget]").forEach((b) => (b.onclick = async () => {
    const { forgotten } = await api("/api/wiki/about", { action: "forget", id: b.dataset.forget });
    refresh(b);
    toast("已删除", forgotten ? () => api("/api/wiki/about", { action: "restore", item: forgotten }) : null);
  }));
  side.querySelectorAll("[data-about-edit]").forEach((el) => editable(el, (text) => api("/api/wiki/about", { action: "edit", id: el.dataset.aboutEdit, text })));
  // a visible, keyboard-reachable way into the same edit (17 §3: editing was mouse-only)
  side.querySelectorAll("[data-edit-about]").forEach((b) => (b.onclick = () => side.querySelector(`[data-about-edit="${b.dataset.editAbout}"]`)?.click()));
  wireTraces(side);
  side.querySelectorAll("[data-night]").forEach((b) => (b.onclick = async () => {
    // postreview S2-1: the day the page showed goes along; the toast says what the SERVER did (its own day), and a refusal
    // (past midnight, or today already written) is shown as the server put it, after the page redraws
    let msg;
    try {
      const r = await api("/api/nightly", { action: b.dataset.night, day: night.today });
      const day = r.plain?.todayLabel || "今天";
      msg = { resume: `${day}的话今晚照常写`, skip_tonight: `${day}说的话不写进日记` }[b.dataset.night];
    } catch (e) { msg = e.message; }
    await refresh(b);
    toast(msg);
  }));
  const answered = async (el, answer) => api("/api/wiki/answer", { date: el.dataset.date, questionId: el.dataset.q, answer });
  side.querySelectorAll("[data-choice]").forEach((b) => (b.onclick = async () => {
    await api("/api/wiki/conflict", { slug: b.dataset.slug, conflictId: b.dataset.conflict, choice: b.dataset.choice });
    await answered(b, b.dataset.choice === "keep" ? "以原来为准" : "以今天为准");
    toast("已更新"); refresh(b);
  }));
  side.querySelectorAll("[data-own]").forEach((inp) => (inp.onkeydown = async (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !inp.value.trim()) return;
    await api("/api/wiki/conflict", { slug: inp.dataset.slug, conflictId: inp.dataset.conflict, choice: "own", text: inp.value });
    await answered(inp, inp.value);
    inp.value = "";
    toast("已保存"); refresh(inp);
  }));
  side.querySelectorAll("[data-closeq]").forEach((b) => (b.onclick = () => press(b, () => api("/api/wiki/close", { date: b.dataset.date, questionId: b.dataset.q, accept: b.dataset.closeq === "1" }),
    b.dataset.closeq === "1" ? "已收起这条线" : "好，30 天内不再提", `[data-done="${CSS.escape(b.dataset.q)}"]`)));
  side.querySelectorAll("[data-same]").forEach((b) => (b.onclick = () => press(b, () => api("/api/wiki/same", { date: b.dataset.date, questionId: b.dataset.q, choice: b.dataset.same }),
    b.dataset.same === "no" ? "好，以后不再问这两页" : "已合成一页", `[data-done="${CSS.escape(b.dataset.q)}"]`)));
  side.querySelectorAll("[data-pdone]").forEach((b) => (b.onclick = () => press(b, () => api("/api/wiki/pending-done", { date: b.dataset.date, questionId: b.dataset.q, accept: b.dataset.pdone === "1" }),
    b.dataset.pdone === "1" ? "已关掉这条待办" : "好，30 天内不再问", `[data-done="${CSS.escape(b.dataset.q)}"]`)));
  side.querySelectorAll("[data-topending]").forEach((b) => (b.onclick = () => $("toPending").onclick())); // B3 §6.5: the same focus
  side.querySelectorAll("[data-pat]").forEach((b) => (b.onclick = () => (b.dataset.words && rejectedWords.set(b.dataset.pid, b.dataset.words), press(b, () => api("/api/wiki/pattern", { week: b.dataset.week, id: b.dataset.pid, answer: b.dataset.pat }),
    { keep: "好，会继续留意", reject: "好，不再提类似的", undo: "已撤销" }[b.dataset.pat], b.dataset.pat === "undo" ? `[data-pid="${CSS.escape(b.dataset.pid)}"][data-pat="keep"]` : `[data-patdone="${CSS.escape(b.dataset.pid)}"]`))));
  side.querySelectorAll("[data-notyet]").forEach((b) => (b.onclick = async () => { await api("/api/wiki/answered/not", { date: b.dataset.date, questionId: b.dataset.q }); toast("好，这个问题还挂着"); refresh(b); }));
  side.querySelectorAll("[data-restore]").forEach((b) => (b.onclick = async () => { await api("/api/wiki/page/restore", { slug: b.dataset.slug }); await answered(b, "恢复"); toast("已恢复"); refresh(b); }));
  side.querySelectorAll("[data-dismiss]").forEach((b) => (b.onclick = async () => { await answered(b, "不用"); refresh(b); }));
  side.querySelectorAll("[data-answer]").forEach((inp) => (inp.onkeydown = async (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !inp.value.trim()) return;
    await api("/api/wiki/answer", { date: inp.dataset.date, questionId: inp.dataset.answer, answer: inp.value });
    inp.value = "";
    toast("已保存");
    refresh(inp);
  }));
  const add = async () => {
    const text = $("aboutText").value.trim();
    if (!text) return;
    await api("/api/wiki/about", { action: "add", kind: $("aboutKind").value, text });
    $("aboutText").value = "";
    toast("已添加");
    refresh($("aboutAdd"));
  };
  $("aboutAdd").onclick = add;
  $("aboutText").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) add(); };
  wireSeed(side);
}
// B4 (postreview S3-4, ui plan U8 「打的字不丢」): the right column is rebuilt after an action anywhere on the page — the
// words typed but not sent and the folds opened come back, matched by a stable key (the question id, the field's id, the
// fold's class); a field that was sent is emptied by its own handler first. Focus is not touched here.
function keepSide() {
  const key = (el) => el.id ? `#${el.id}` : el.dataset.answer ? `answer:${el.dataset.answer}` : el.dataset.own ? `own:${el.dataset.q}`
    : el.tagName === "DETAILS" ? `details:${el.className}` : "";
  const vals = new Map(), open = new Set();
  side.querySelectorAll("input, select").forEach((el) => { const k = key(el); if (k && el.value) vals.set(k, el.value); });
  side.querySelectorAll("details[open]").forEach((el) => { const k = key(el); if (k) open.add(k); });
  return () => {
    side.querySelectorAll("input, select").forEach((el) => { const k = key(el); if (vals.has(k)) el.value = vals.get(k); });
    side.querySelectorAll("details").forEach((el) => { if (open.has(key(el))) el.open = true; });
  };
}
function wireSeed(root) {
  const seed = root.querySelector("[data-seed]");
  if (seed) seed.onclick = async () => {
    seed.disabled = true;
    seed.textContent = "正在整理你的记录…";
    try { const r = await api("/api/wiki/seed", {}); toast(r.pages.length ? `已更新 ${r.pages.length} 个页面` : "没有找到可用的记录"); } catch (e) { toast("生成失败：" + e.message); }
    refresh();
  };
}

// the middle column at #/ (and #/about): the newest day Gohan really wrote, in full — the same view as #/d/ — or, with
// none yet, the first-page card. The hash stays #/.
async function renderHome() {
  if (!state) await loadSide();
  const { data, night } = state;
  const { latest } = pickLatest(data.days); // 26: a day left holding only answers after an undo is not a day to show
  const first = data.dayList?.[0];
  if (!first) {
    view.innerHTML = firstPageCard(night, data.seedable === true && !data.pages.length);
    wireSeed(view);
    return;
  }
  // 61 step 6: the day's own read carries the source marks (/api/wiki's days don't)
  const d = await api(`/api/wiki/day?date=${encodeURIComponent(first)}`).catch(() => (latest?.date === first ? latest : null));
  if (!d) throw new Error("这一天没读出来");
  await showDay(first, d, false);
}

// ---- project card (S6: 16 §4.3 / §13 B13) ----
const BY_ZH = { author: "你", assistant: "助理整理", records: "来自记录" };
const CHANGE_ZH = { entry: "", summary: "现状更新：", pending: "新的待处理：" };
const originDay = (o) => (/^nightly:(\d{4}-\d{2}-\d{2})$/.exec(o || "") || [])[1] || "";
const when = (iso) => new Date(iso).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
// 「最近变化」 is counted from the last visit: this visit keeps the list it opened with, so confirming or editing
// on the page doesn't empty it. Leaving the page ends the visit.
let visit = null;
function cardGoal(pg, card) {
  const prov = (p) => `<span class="prov ${p}">${PROV_ZH[p] || p}</span>`;
  const g = card.goal;
  let h = `<div class="cardgoal" style="margin-bottom:28px"><div class="leadhead"><span class="mono">目标</span>${g ? prov(g.provenance) : ""}
      ${g && g.provenance === "inferred" ? `<button class="act yes" id="confirmGoal">没错，确认</button>` : ""}</div>
    <p class="goal big ${g?.provenance === "inferred" ? "inferred-text" : ""}" id="goal" data-empty="${g ? "" : "1"}">${g ? esc(g.text) : "暂无（点这里写一句这个项目要做成什么）"}</p>
    ${g ? chips(g.sources, 6, originDay(pg.goalOrigin)) : ""}</div>`;
  return h;
}
function cardRest(card) {
  const none = `<span class="dim">暂无</span>`;
  let h = "";
  const since = card.changesSince.kind === "seen" ? `上次看过之后 · ${esc(when(card.changesSince.at))}` : "最近 7 天";
  h += `<h2 class="sec" id="changes">最近变化 <span class="dim">· ${since}</span></h2>`;
  if (!card.changes.length) h += `<div class="timeline">${none}</div>`;
  else h += `<div class="timeline">${card.changes.map((c) => `<div class="entry change"><div class="d">${esc(c.date.replace(/-/g, "."))}</div><div class="body">
      <div class="text">${esc(CHANGE_ZH[c.kind] || "")}${esc(c.text)}</div>
      <div class="src">${esc(BY_ZH[c.by] || c.by)}</div>${chips(c.sources, 4, c.date)}</div></div>`).join("")}
      ${card.changesMore ? `<div class="dim">还有 ${card.changesMore} 条，见下面的经历</div>` : ""}</div>`;
  h += `<h2 class="sec" id="pendingHead">等我处理</h2>`;
  if (!card.pending.length) h += `<div>${none}</div>`;
  else h += `<div class="card pending">${card.pending.map((q) => q.looks // 33 §2: looks done — still open until the author says so
    ? `<div class="row"><div class="txt"><div class="inferred-text">${esc(q.text)}</div><div class="answered">看起来已完成（<a href="#/d/${esc(q.looks.date)}">${esc(mdate(q.looks.date))}</a>）：${esc(q.looks.text)}</div>${chips(q.sources, 4, q.date)}</div>
      <button class="act yes" data-pending="${esc(q.id)}" data-op="done">关掉</button><button class="act" data-pending="${esc(q.id)}" data-op="notyet">其实没有</button></div>`
    : `<div class="row"><div class="txt"><div class="inferred-text">${esc(q.text)}</div>${chips(q.sources, 4, q.date)}</div>
      <button class="act yes" data-pending="${esc(q.id)}" data-op="done">处理好了</button><button class="act" data-pending="${esc(q.id)}" data-op="dismiss">不用</button></div>`).join("")}</div>`;
  h += `<h2 class="sec">故事线</h2><div class="links">${card.stories.length ? card.stories.map((st) => `<a href="#/p/${encodeURIComponent(st.slug)}">${esc(st.title)}</a>`).join(" · ") : none}</div>`;
  return h;
}

// ---- one page ----
async function renderPage(slug) {
  let pg;
  try { pg = await api(`/api/wiki/page?slug=${encodeURIComponent(slug)}`); } catch (e) {
    // 0.2: a broken file says so in one line (the file is untouched) — not "no such page"
    view.innerHTML = `<a class="back" href="#/">← 返回</a><div class="card empty"><div class="big">${/读不了/.test(e.message) ? esc(e.message) : "没有这个页面"}</div></div>`;
    return;
  }
  countView(pg.type === "story" ? "story" : "page");
  marks = pg.marks || {}; // 61 step 6: the 「对话」 sources of its entries, steps and questions
  if (pg.type === "story") return renderStory(pg);
  const prov = (p) => `<span class="prov ${p}">${PROV_ZH[p] || p}</span>`;
  const live = pg.timeline.filter((e) => !e.deleted);
  let card = pg.card || null;
  if (card) {
    if (visit?.slug === pg.slug) Object.assign(card, { changes: visit.changes, changesMore: visit.changesMore, changesSince: visit.changesSince });
    else {
      visit = { slug: pg.slug, changes: card.changes, changesMore: card.changesMore, changesSince: card.changesSince };
      api("/api/wiki/seen", { slug: pg.slug }).catch(() => {});
    }
  }
  const isCard = !!card;
  const inferred = (p) => (p === "inferred" ? "inferred-text" : "");
  let html = `<a class="back" href="#/">← 烂笔头</a>
    <div class="pagegrid"><article>
      <div class="kicker mono"><span>WIKI · ${esc(TYPE_ZH[pg.type] || pg.type)}</span><span>助理整理 · 你改过的不会被覆盖</span></div>
      <h1 class="ptitle" id="ptitle">${esc(pg.title)}</h1>
      ${pg.redirectedFrom ? `<p class="stale">你打开的旧页面已经合进了这一页。</p>` : ""}
      ${(pg.merges || []).map((m) => `<p class="stale merged-note" data-press>由「${esc(m.title)}」合并而来（${esc(m.at.slice(0, 10))}）${m.canUndo ? ` <button class="act" data-unmerge="${esc(m.id)}">撤销合并</button>` : ""}</p>`).join("")}
      ${isCard ? cardGoal(pg, card) : ""}
      <div class="leadhead"><span class="mono">${isCard ? "现状" : "概述"}</span>${prov(pg.summaryProvenance)}${isCard && card.status?.updatedAt && !pg.summaryAfter ? `<span class="mono">更新于 ${esc(card.status.updatedAt.slice(0, 10))}</span>` : ""}
        ${pg.summaryProvenance === "inferred" ? `<button class="act yes" id="confirmSummary">没错，确认</button>` : ""}</div>
      <p class="lead ${inferred(pg.summaryProvenance)}" id="summary">${esc(pg.summary || (isCard ? "暂无（点这里写一句最新进展）" : "（还没有概述，点这里写一句）"))}</p>
      ${pg.summaryAfter ? `<p class="mono dim summary-after">最后更新 ${esc(mdate(pg.summaryAfter.since))}，之后还有 ${Number(pg.summaryAfter.after)} 条记录</p>` : ""}
      ${staleLine(pg)}
      ${chips(pg.summarySources, 6, isCard ? originDay(pg.summaryOrigin) : "")}
      ${isCard ? cardRest(card) : ""}
      <h2 class="sec">经历</h2><div class="timeline">`;
  if (!live.length) html += `<div style="color:var(--ink2)">还没有记录。</div>`;
  for (const e of live)
    // ui plan U4: a story-ref row is a link of its own kind — never editable, never deletable
    html += e.storyRef ? `<div class="entry ref"><div class="d">${esc(e.date.replace(/-/g, "."))}</div><div class="body">
      <div class="text">${esc(e.storyRef.text)}</div><a href="#/p/${encodeURIComponent(e.storyRef.slug)}">在故事线「${esc(e.storyRef.title)}」${e.storyRef.count > 1 ? `，共 ${e.storyRef.count} 条` : ""}</a></div></div>`
    : `<div class="entry"><div class="d">${esc(e.date.replace(/-/g, "."))}</div><div class="body">
      <div class="text ${inferred(e.provenance)}" data-entry="${e.id}">${esc(e.text)}</div>
      ${e.itemGone && (e.userEdited || e.provenance === "confirmed") ? `<div class="mono dim">原始记录找不到了</div>` : ""}
      ${chips(e.sources, 4, e.date)}
      <div class="tools">${e.provenance === "inferred" ? `<button class="icon" data-confirm-entry="${e.id}">确认</button>` : ""}
        <button class="icon" data-del-entry="${e.id}">删除</button></div></div></div>`;
  const rel = pg.relatedItems || [];
  if (rel.length) html += `<details class="related"><summary>还有 ${rel.length} 条相关记录</summary><ul>${rel.map((r) => `<li><a class="mono" href="#/d/${esc(r.date)}">${esc(r.date.slice(5))}</a> ${esc(r.text)}</li>`).join("")}</ul></details>`;
  html += `</div></article>
    <aside class="info" aria-label="词条信息">
      <dl><dt>分类</dt><dd>${esc(TYPE_ZH[pg.type] || pg.type)}</dd><dt>记录</dt><dd>${live.length} 条</dd>
        <dt>最早记录</dt><dd class="mono" style="font-size:13px">${esc(live.length ? live[live.length - 1].date : "—")}</dd>
        <dt>最近更新</dt><dd class="mono" style="font-size:13px">${esc(pg.updated_at.slice(0, 10))}</dd></dl>
      ${pg.links.length ? `<hr><div class="links"><span class="mono" style="color:var(--ink3)">相关词条</span>${pg.links.map((l) => `<a href="#/p/${encodeURIComponent(l)}">${esc(l)}</a>`).join("")}</div>` : ""}
      <hr><div class="help"><span class="inferred-text" style="color:var(--ink)">虚线下划线</span> = 助理推断，点「确认」或直接改掉。任何文字都可以点开编辑。</div>
      <button class="danger" id="delPage">删除这个词条</button>
    </aside></div>`;
  view.innerHTML = html;
  wireTraces();

  editable($("ptitle"), (title) => api("/api/wiki/edit", { slug: pg.slug, title }));
  editable($("summary"), (summary) => api("/api/wiki/edit", { slug: pg.slug, summary }), { multiline: true });
  view.querySelectorAll("[data-entry]").forEach((el) => editable(el, (entryText) => api("/api/wiki/edit", { slug: pg.slug, entryId: el.dataset.entry, entryText })));
  if (isCard) {
    editable($("goal"), (goal) => api("/api/wiki/edit", { slug: pg.slug, goal }), { multiline: true });
    const cg = $("confirmGoal");
    if (cg) cg.onclick = async () => { await api("/api/wiki/confirm", { slug: pg.slug, target: "goal" }); toast("已确认"); refresh(); };
    view.querySelectorAll("[data-pending]").forEach((b) => (b.onclick = async () => {
      const id = b.dataset.pending;
      await api("/api/wiki/pending", { slug: pg.slug, pendingId: id, op: b.dataset.op });
      refresh();
      if (b.dataset.op === "notyet") return toast("好，这条还挂着，30 天内不再问");
      toast(b.dataset.op === "done" ? "已标为处理好了" : "已移走，以后不会再提", () => api("/api/wiki/pending", { slug: pg.slug, pendingId: id, op: "reopen" }));
    }));
  }
  if (pg.redirectedFrom) history.replaceState(null, "", `#/p/${encodeURIComponent(pg.slug)}`);
  view.querySelectorAll("[data-unmerge]").forEach((b) => (b.onclick = () => press(b, () => api("/api/wiki/same/undo", { id: b.dataset.unmerge }), "已撤销合并，两页分开了")));
  const cs = $("confirmSummary");
  if (cs) cs.onclick = async () => { await api("/api/wiki/confirm", { slug: pg.slug }); toast("已确认"); refresh(); };
  view.querySelectorAll("[data-confirm-entry]").forEach((b) => (b.onclick = async () => { await api("/api/wiki/confirm", { slug: pg.slug, entryId: b.dataset.confirmEntry }); toast("已确认"); refresh(); }));
  view.querySelectorAll("[data-del-entry]").forEach((b) => (b.onclick = async () => {
    await api("/api/wiki/entry", { slug: pg.slug, entryId: b.dataset.delEntry, action: "delete" });
    refresh();
    toast("已删除这条记录", () => api("/api/wiki/entry", { slug: pg.slug, entryId: b.dataset.delEntry, action: "restore" }));
  }));
  $("delPage").onclick = async () => {
    await api("/api/wiki/page/delete", { slug: pg.slug });
    await loadSide().catch(() => {}); // 61 step 5: the right column lists pages and story lines
    location.hash = "#/";
    toast(`已删除「${pg.title}」`, () => api("/api/wiki/page/restore", { slug: pg.slug }));
  };
}

// ---- one day ----
function dayBody(d, maxItems = 99) {
  let h = d.summary ? `<p class="daysum">${esc(d.summary)}</p>` : "";
  const items = d.items.slice(0, maxItems);
  if (items.length) h += `<ul class="items">${items.map((i) => `<li><span class="kind ${i.kind}">${ITEM_ZH[i.kind] || i.kind}</span><div><div class="inferred-text">${esc(i.text)}</div>${chips(i.sources, 3, d.date)}</div></li>`).join("")}</ul>`;
  if (d.items.length > items.length) h += `<div class="mono dim">还有 ${d.items.length - items.length} 条</div>`;
  if (d.observed?.length) h += `<div class="observed mono">${d.observed.map((o) => esc(o.text)).join(" · ")}</div>`;
  h += answersHtml(d); // 26: the author's own answers (they stay on the page after an undo)
  return h;
}
async function renderDay(date, anchor = "") {
  let d;
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error("not a date"), { status: 404 }); // a broken link: no such day
    d = await api(`/api/wiki/day?date=${encodeURIComponent(date)}`);
  } catch (e) {
    // B4 (design review 5): only a 404 is 「no review」; anything else says it could not be read, with one way to retry
    const missing = e.status === 404;
    view.innerHTML = `<a class="back dayback" href="#/">← 最新一天</a><div class="card empty"><div class="big">${missing ? "这一天没有复盘" : "这一天没读出来，再试一次"}</div>${missing ? "" : `<button class="act" type="button" data-retryday>再试一次</button>`}</div>`;
    const r = view.querySelector("[data-retryday]");
    if (r) r.onclick = () => renderMain();
    // B4 (post-review S3-13): a source that can't be shown, clicked for a day with no review — said here, and used up (it
    // must not turn up later on another visit to that day)
    const why = pendingWhy?.date === date ? pendingWhy.why : null;
    pendingWhy = null;
    if (why !== null) showWhy(why);
    return;
  }
  await showDay(date, d, true, anchor);
}
// 61 step 5: one day in the middle column — #/d/ and the default day at #/ are the same view; the title is the left
// column's words (「12 月 3 日 周三」), with the year for an earlier year (design-reviewer 12-12: the line above the
// title repeated it and is gone; each item still says its source)
// 61 step 6 (6a): under the diary, 「那天你说的话」 (GET /api/wiki/words). A redraw after an action keeps the lines already
// read and the line marked; a new address reads them again.
function showDay(date, d, back, anchor = "") {
  const year = (state?.night?.today || new Date().toLocaleDateString("sv-SE")).slice(0, 4);
  const title = date.slice(0, 4) === year ? dayTitle(date) : `${date.slice(0, 4)} 年 ${dayTitle(date)}`;
  marks = d.marks || {};
  view.dataset.day = date;
  view.innerHTML = `${back ? `<a class="back dayback" href="#/">← 最新一天</a>` : ""}
    <h1 class="ptitle" tabindex="-1"><time datetime="${esc(date)}">${esc(title)}</time></h1><div class="card review">${dayBody(d)}</div>
    <section class="words" aria-labelledby="wordsH"><h2 id="wordsH">那天你说的话</h2><p class="dim wordsmsg">正在读…</p></section>`;
  wireTraces();
  if (!routing && words?.date === date) { drawWords(); return Promise.resolve(); }
  return loadWords(date, anchor);
}

// ---- 61 step 6: 「那天你说的话」 ----
const WORDS_FIRST = 8; // design 待定 2 = b: the first 8, then 「展开全部 N 句」; later pages of 50
const ANCHOR = /^\d{6}(?:-\d{1,4})?$/;
const WHY_ZH = { excluded: "那天你选了「今晚先别写」", unreadable: "那天的对话记录现在读不了", gone: "那天的对话记录已不在这台电脑上" };
// B4 (design F1): the day's record is here, only this one line is no longer in it — not 「整天不在」
const WHY_MISSING = "这一句不在了：那天的记录里已经没有它。";
let words = null; // {date, anchor, total, lines, next, state, open, hit, failed}
let pendingWhy = null; // a source that can't be shown was clicked on another view: {date, why}
async function loadWords(date, anchor = "") {
  const valid = ANCHOR.test(anchor);
  let w;
  try { w = await api(`/api/wiki/words?date=${encodeURIComponent(date)}${valid ? `&around=${encodeURIComponent(anchor)}` : ""}`); }
  catch { w = null; }
  if (view.dataset.day !== date || !view.querySelector("section.words")) return; // the middle moved on
  words = w ? { date, anchor, total: w.total, lines: w.lines, next: w.next || "", state: w.state || "", open: false, hit: "" } : { date, anchor, total: 0, lines: [], next: "", state: "", failed: true, open: false, hit: "" };
  const i = valid ? words.lines.findIndex((l) => l.anchor === anchor) : -1;
  if (i >= WORDS_FIRST) words.open = true;
  drawWords();
  const why = pendingWhy?.date === date ? pendingWhy.why : null;
  pendingWhy = null;
  if (why !== null) showWhy(why);
  else if (anchor && i >= 0) markHit(anchor, true);
  else if (anchor) showWhy(WHY_ZH[words.state] ? words.state : words.failed || !valid ? "" : "missing"); // an old link to a line that isn't there now: say so, mark nothing
}
function drawWords() {
  const sec = view.querySelector("section.words");
  if (!sec || !words) return;
  const w = words;
  const shown = w.open ? w.lines : w.lines.slice(0, WORDS_FIRST);
  let h = `<h2 id="wordsH">那天你说的话${w.total ? ` · ${w.total} 句` : ""}</h2>`;
  if (w.failed || w.state === "unreadable") h += `<p class="dim wordsmsg">那天的原话没读出来。 <button class="act" type="button" data-words-retry>再试一次</button></p>`;
  else if (w.state === "excluded") h += `<p class="dim wordsmsg">那天你选了「今晚先别写」，原话不在这里显示。</p>`;
  else if (w.state === "gone") h += `<p class="dim wordsmsg">那天的对话记录已不在这台电脑上。</p>`;
  else if (!w.total) h += `<p class="dim wordsmsg">那天你没在对话里说话。</p>`;
  else {
    h += `<ol class="wordlist">${shown.map((l) => `<li data-anchor="${esc(l.anchor)}" tabindex="-1"><time datetime="${esc(l.time)}">${esc(l.time)}</time><span class="w">${esc(l.text)}</span></li>`).join("")}</ol>`;
    if (!w.open && w.lines.length > WORDS_FIRST) h += `<button class="act wordsmore" type="button" data-words-open>展开全部 ${w.total} 句</button>`;
    else if (w.next) h += `<button class="act wordsmore" type="button" data-words-next>再看 ${Math.min(50, w.total - w.lines.length)} 句</button>`;
  }
  sec.innerHTML = h;
  const retry = sec.querySelector("[data-words-retry]");
  // B4 (post-review S3-13): 再试一次 keeps the line the address asked for
  if (retry) retry.onclick = () => { sec.querySelector(".wordsmsg").textContent = "正在读…"; loadWords(w.date, w.anchor || ""); };
  const open = sec.querySelector("[data-words-open]");
  if (open) open.onclick = () => { w.open = true; drawWords(); focusLine(w.lines[WORDS_FIRST]?.anchor); };
  const next = sec.querySelector("[data-words-next]");
  if (next) next.onclick = async () => {
    next.disabled = true;
    try {
      const r = await api(`/api/wiki/words?date=${encodeURIComponent(w.date)}&after=${encodeURIComponent(w.next)}`);
      if (words !== w) return;
      const first = r.lines[0]?.anchor;
      w.lines = [...w.lines, ...r.lines]; w.next = r.next || ""; w.total = r.total;
      drawWords(); focusLine(first);
    } catch { next.disabled = false; say("没读出来，再试一次"); }
  };
  if (w.hit) markHit(w.hit, false, false);
}
const lineEl = (anchor) => [...view.querySelectorAll("section.words li[data-anchor]")].find((li) => li.dataset.anchor === anchor) || null;
function focusLine(anchor) { const li = anchor && lineEl(anchor); if (li) li.focus(); }
function clearHit(keepWhy = false) {
  if (!keepWhy) view.querySelector(".wordswhy")?.remove();
  if (words) words.hit = "";
  view.querySelectorAll("section.words li.wordhit").forEach((li) => { li.classList.remove("wordhit"); li.removeAttribute("aria-current"); li.querySelector(".sr-live")?.remove(); });
}
// the line found: a neutral bar (design 待定 1 = b), kept until the next jump; focus + 「你找的这句」 for a screen reader
function markHit(anchor, focus, fresh = true) {
  clearHit(!fresh);
  const li = lineEl(anchor);
  if (!li) return;
  words.hit = anchor;
  li.classList.add("wordhit");
  li.setAttribute("aria-current", "true");
  li.querySelector(".w").insertAdjacentHTML("afterbegin", `<span class="sr-live">你找的这句：</span>`);
  if (focus) { li.scrollIntoView({ block: "center" }); li.focus({ preventScroll: true }); }
}
// one ice line on top of the middle column; no line is marked in its place
function showWhy(why) {
  view.querySelector(".wordswhy")?.remove();
  const p = document.createElement("p");
  p.className = "wordswhy"; p.setAttribute("role", "status"); p.tabIndex = -1;
  p.textContent = why === "missing" ? WHY_MISSING : WHY_ZH[why] ? `这句现在不能显示：${WHY_ZH[why]}。` : "这句现在不能显示。";
  view.prepend(p);
  p.focus();
}
// a source on the same day: scroll to the line (reading the page that holds it when it isn't read yet)
async function jumpTo(anchor) {
  if (!words || words.date !== view.dataset.day) return;
  let i = words.lines.findIndex((l) => l.anchor === anchor);
  if (i < 0) {
    try {
      const r = await api(`/api/wiki/words?date=${encodeURIComponent(words.date)}&around=${encodeURIComponent(anchor)}`);
      Object.assign(words, { lines: r.lines, next: r.next || "", total: r.total, state: r.state || "" });
    } catch {}
    i = words.lines.findIndex((l) => l.anchor === anchor);
  }
  if (i < 0) { clearHit(); drawWords(); showWhy(""); return; }
  if (i >= WORDS_FIRST) words.open = true;
  drawWords();
  markHit(anchor, true);
}

// ---- a story line ----
// ui plan U3: an open close proposal at the head of the story, worded by its kind, with the same two answers as U1
function closeBar(pg) {
  const c = pg.closeProposal;
  // answered today: the decision stays where the question was (state table), focus lands on it
  if (c && c.status !== "open" && c.closedAt === new Date().toLocaleDateString("sv-SE"))
    return `<div class="closebar answered" tabindex="-1" id="closeDone">${c.status === "accepted" ? "已收起这条线" : "好，30 天内不再提"}</div>`;
  if (!c || c.status !== "open" || pg.status === "done") return "";
  const line = c.kind === "reached" ? `看起来有结果了：${c.reason}` : c.kind === "ended" ? `看起来结束了：${c.reason}` : c.reason;
  return `<div class="closebar" data-press><div>${esc(line)}</div><div class="qacts"><button class="act yes" data-closes="1">收起这条线</button><button class="act" data-closes="0">先不收</button></div></div>`;
}
function renderStory(pg) {
  const live = (pg.beats || []).filter((b) => !b.deleted);
  let html = `<a class="back" href="#/">← 烂笔头</a>
    <div class="kicker mono"><span>STORY · 故事线</span><span>助理把跨天的事串起来 · 虚线 = 推断，等你确认</span></div>
    <h1 class="ptitle" id="ptitle">${esc(pg.title)}</h1>
    ${pg.goal ? `<div class="goal big">目标：${esc(pg.goal)}</div>` : ""}
    ${closeBar(pg)}
    <p class="lead ${pg.summaryProvenance === "inferred" ? "inferred-text" : ""}" id="summary">${esc(pg.summary || "（还没有概述，点这里写一句）")}</p>
    ${staleLine(pg)}
    <div class="beats">`;
  const beat = (b) => `<div class="beat ${b.provenance} ${b.orphaned || b.itemGone ? "orphan" : ""}"><div class="d mono"><a href="#/d/${esc(b.date)}">${esc(b.date.replace(/-/g, "."))}</a></div>
      <div class="dot" aria-hidden="true"></div><div class="body">
      <label class="pick" hidden><input type="checkbox" data-pick="${b.id}"></label>
      <div class="${b.provenance === "inferred" ? "inferred-text" : ""}">${b.milestone ? `<span class="ms">${MS_ZH[b.milestone]}</span>` : ""}${esc(b.text)}</div>
      ${(b.context || []).map((c) => `<div class="ctx"><span class="mono dim">${{ stuck: "卡在", learned: "发现", next: "接下来" }[c.kind] || "背景"}</span> ${esc(c.text)}</div>`).join("")}
      ${b.orphaned || b.itemGone ? `<div class="mono dim">原始记录找不到了</div>` : ""}
      ${chips(b.sources, 3, b.date)}
      <div class="beattools">${b.provenance === "inferred" ? `<button class="act yes" data-beat-ok="${b.id}">✓ 属于这条线</button>` : `<span class="mono dim">你已确认</span>`}
        <button class="act" data-beat-no="${b.id}">✕ 不相关</button></div></div></div>`;
  // ui plan U3: each run of routine steps (folded by the migration) is one closed <details>
  for (let i = 0; i < live.length; ) {
    if (!live[i].folded) { html += beat(live[i++]); continue; }
    const run = [];
    while (i < live.length && live[i].folded) run.push(live[i++]);
    html += `<details class="folded"><summary>还有 ${run.length} 个日常步骤</summary>${run.map(beat).join("")}</details>`;
  }
  html += `</div><div class="storytools">
      <button class="act" id="splitBtn">拆分…</button>
      <span id="splitBar" hidden><input id="splitTitle" placeholder="新故事线的名字" /><button class="act yes" id="splitGo">把勾选的拆出去</button></span>
      <select id="mergeInto"><option value="">合并到…</option></select>
      <button class="act" id="doneBtn">${pg.status === "done" ? "重新打开" : "收起这条线"}</button>
      <button class="danger" id="delPage">删除这条故事线</button></div>`;
  view.innerHTML = html;
  wireTraces();
  editable($("ptitle"), (title) => api("/api/wiki/edit", { slug: pg.slug, title }));
  editable($("summary"), (summary) => api("/api/wiki/edit", { slug: pg.slug, summary }), { multiline: true });
  const act = (action) => api("/api/wiki/story", { slug: pg.slug, action });
  view.querySelectorAll("[data-beat-ok]").forEach((b) => (b.onclick = async () => { await act({ op: "confirm", beatId: b.dataset.beatOk }); toast("已确认"); refresh(); }));
  view.querySelectorAll("[data-beat-no]").forEach((b) => (b.onclick = async () => { await act({ op: "remove", beatId: b.dataset.beatNo }); toast("已移出，以后不会再串进来"); refresh(); }));
  // ui plan U1/U3: putting a story away goes through the one close path (it also answers its open close question)
  $("doneBtn").onclick = () => press($("doneBtn"), () => (pg.status === "done" ? act({ op: "reopen" }) : api("/api/wiki/close", { slug: pg.slug, accept: true })), pg.status === "done" ? "已重新打开" : "已收起这条线", "#doneBtn");
  view.querySelectorAll("[data-closes]").forEach((b) => (b.onclick = () => press(b, () => api("/api/wiki/close", { slug: pg.slug, accept: b.dataset.closes === "1" }),
    b.dataset.closes === "1" ? "已收起这条线" : "好，30 天内不再提", "#closeDone")));
  $("splitBtn").onclick = () => { view.querySelectorAll(".pick").forEach((l) => (l.hidden = !l.hidden)); $("splitBar").hidden = !$("splitBar").hidden; };
  $("splitGo").onclick = async () => {
    const beatIds = [...view.querySelectorAll("[data-pick]:checked")].map((c) => c.dataset.pick);
    const title = $("splitTitle").value.trim();
    if (!beatIds.length || !title) return toast("先勾选几步，再写个名字");
    await act({ op: "split", beatIds, title }); toast("已拆分"); refresh();
  };
  (state ? Promise.resolve(state.data) : api("/api/wiki")).then(({ stories }) => {
    const sel = $("mergeInto");
    if (!sel) return;
    for (const st of stories.filter((x) => x.slug !== pg.slug)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(st.slug)}">${esc(st.title)}</option>`);
    sel.onchange = async () => { if (!sel.value) return; const into = await act({ op: "merge", into: sel.value }); toast("已合并"); await loadSide().catch(() => {}); location.hash = "#/p/" + encodeURIComponent(into.slug); };
  });
  $("delPage").onclick = async () => {
    await api("/api/wiki/page/delete", { slug: pg.slug });
    await loadSide().catch(() => {}); // 61 step 5: the right column lists pages and story lines
    location.hash = "#/";
    toast(`已删除「${pg.title}」`, () => api("/api/wiki/page/restore", { slug: pg.slug }));
  };
}

// ---- search ----
async function renderSearch(q) {
  const [{ hits }, docHits] = await Promise.all([api(`/api/wiki/search?q=${encodeURIComponent(q)}`), api(`/api/docs/search?q=${encodeURIComponent(q)}`).then((r) => r.hits).catch(() => [])]);
  const all = [
    // 61 step 1: a day result (slug day:YYYY-MM-DD) opens that day
    ...hits.map((h) => ({ href: h.slug === "about" ? "#/about" : /^day:\d{4}-\d{2}-\d{2}$/.test(h.slug) ? "#/d/" + h.slug.slice(4) : "#/p/" + encodeURIComponent(h.slug), title: h.title, snippet: h.snippet, tag: "" })),
    ...docHits.map((h) => ({ href: "/tools#/doc/" + encodeURIComponent(h.id), title: h.title, snippet: h.snippet, tag: "文档" })),
  ];
  view.innerHTML = `<a class="back" href="#/">← 烂笔头</a><h2>「${esc(q)}」的搜索结果</h2>` +
    (all.length
      ? `<div class="card">${all.map((h) => `<a class="hit" href="${esc(h.href)}"><div class="t">${esc(h.title)}${h.tag ? ` <span class="tag">${h.tag}</span>` : ""}</div><div class="s">${esc(h.snippet)}</div></a>`).join("")}</div>`
      : `<div class="card empty">没有找到相关内容</div>`);
}

// PLAN_IMPROVE 0.7: wiki opens are counted per route kind (home / page / day / story / search) — never a slug
const countView = (kind) => fetch("/api/wiki/view", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind }) }).catch(() => {});
// a hash with a broken % escape is read as written, never thrown (the page would stay empty)
// 61 step 6: a day's address, with or without the line to show: #/d/D or #/d/D/at/<anchor> (the anchor is the server's)
function dayRoute(h) {
  const rest = h.slice(3);
  const m = /^(\d{4}-\d{2}-\d{2})\/at\/(.*)$/.exec(rest);
  return m ? { date: m[1], anchor: m[2] } : { date: rest, anchor: "" };
}
function hashRoute() {
  const raw = location.hash.slice(1) || "/";
  try { return decodeURIComponent(raw); } catch { return raw; }
}
// the middle column for the current hash (no count: route() counts a visit, a redraw after an action doesn't)
async function renderMain() {
  const h = hashRoute();
  marks = {}; delete view.dataset.day; // 61 step 6: set again by the view that shows a day / a page
  try {
    if (h.startsWith("/p/")) await renderPage(h.slice(3)); // counts page / story itself
    else if (h.startsWith("/d/")) { const r = dayRoute(h); await renderDay(r.date, r.anchor); }
    else if (h.startsWith("/s/")) { $("q").value = h.slice(3); await renderSearch(h.slice(3)); }
    else await renderHome();
  } catch (e) {
    view.innerHTML = `<div class="card empty">出错了：${esc(e.message)}</div>`;
  }
  markDay();
}
// 61 step 5: after an action, the right column (and the left, when the days changed) is read again; the middle is
// redrawn when the action started there, or when what it shows depends on it (#/ shows the newest day or the first-page
// card; a day shows its answers; a page shows its questions)
function mainDependsOn(el) {
  const h = hashRoute();
  if (!h.startsWith("/p/") && !h.startsWith("/d/") && !h.startsWith("/s/")) return true;
  const ds = el?.dataset || {};
  if (h.startsWith("/d/")) return !!ds.date && ds.date === dayRoute(h).date;
  if (h.startsWith("/p/")) return (!!ds.slug && ds.slug === h.slice(3)) || "same" in ds || "restore" in ds;
  return false;
}
async function refresh(origin) {
  const from = origin?.closest?.("#days, #view, #side") || null;
  try { await loadSide(); } catch (e) { side.innerHTML = `<div class="card empty">出错了：${esc(e.message)}</div>`; }
  if (from !== side || mainDependsOn(origin)) await renderMain();
  else markDay();
  // ui plan U8: after an answer the page is redrawn — focus lands on the row that shows the result, not on <body>
  // (when the result row is gone, focus the section that held it — never <body>). 61 step 5: the column the action
  // started in first, then the whole page; the fallback is that column's section, then the middle column's title.
  if (focusAfter) {
    const col = from && document.contains(from) ? from : null;
    let el = null;
    try { el = col?.querySelector(focusAfter) ?? ink.querySelector(focusAfter); } catch {}
    el ??= col?.querySelector(".pending, .thisweek, .weekly, .closebar, h1") ?? view.querySelector("h1");
    focusAfter = null;
    if (el) { if (!el.hasAttribute("tabindex") && !/^(BUTTON|A|INPUT)$/.test(el.tagName)) el.tabIndex = -1; el.focus(); }
  }
}

// 61 step 5 (Q1=b): in one column the days fold behind 「选日期」 (opens in place, never over the page, not in the
// browser history); a day picked there closes the list and puts focus on the day's title
let daysOpen = false, focusViewNext = false;
function setDaysOpen(open) {
  daysOpen = open;
  ink.classList.toggle("daysopen", open);
  $("pickDay").setAttribute("aria-expanded", String(open));
}
$("pickDay").onclick = () => setDaysOpen(!daysOpen);
const focusTitle = () => { const t = view.querySelector("h1") || view; if (!t.hasAttribute("tabindex")) t.tabIndex = -1; t.focus(); };
daysEl.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-day]");
  if (!a || !daysOpen) return;
  if (a.getAttribute("href") === location.hash) { e.preventDefault(); setDaysOpen(false); focusTitle(); } // the same day: no hashchange
  else focusViewNext = true;
});
daysEl.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !daysOpen || e.target.isContentEditable) return;
  setDaysOpen(false); $("pickDay").focus();
});
// focus goes to the card's heading (a screen reader reads the heading, not the whole card)
// 61 step 7 (design 7): 「上周」 in one and two columns — focus on the block's heading
$("toWeek").onclick = () => { const h = side.querySelector("#weekHead"); if (!h) return; h.tabIndex = -1; h.scrollIntoView({ block: "start" }); h.focus(); };
$("toPending").onclick = () => { const h = side.querySelector(".card.pending")?.previousElementSibling; if (!h) return; h.tabIndex = -1; h.focus(); };
// 「跳到日记」 comes before the long list of days (and before the rail, which nav.js put first)
const skip = $("skip");
document.body.prepend(skip);
skip.onclick = focusTitle;

let booted = false;
let routing = false; // 61 step 6: the middle is drawn for a new address (not a redraw after an action)
async function route() {
  const h = hashRoute();
  if (visit && h !== "/p/" + visit.slug) visit = null;
  // 49 §1.3: 「文档」 moved to 工具 — an old #/docs or #/doc/… link goes there
  if (h === "/docs" || h.startsWith("/doc/")) { location.replace("/tools#" + h); return; }
  if (h.startsWith("/d/")) countView("day");
  else if (h.startsWith("/s/")) countView("search");
  else if (!h.startsWith("/p/")) countView("home");
  if (daysOpen) setDaysOpen(false);
  // B4 (postreview S3-2): coming back to #/ or #/about reads /api/wiki again (a tab left open overnight shows the new
  // day); not on the first route, which follows the first read
  if (booted && (h === "/" || h === "/about")) await loadSide().catch(() => {});
  booted = true;
  routing = true;
  try { await renderMain(); } finally { routing = false; }
  markDay(true);
  if (focusViewNext) { focusViewNext = false; focusTitle(); }
  // design-reviewer 12-12: a day picked in the wide left column keeps focus on its link; the status region says it opened
  else if (h.startsWith("/d/") && daysEl.contains(document.activeElement)) say(`已打开 ${view.querySelector("h1")?.textContent.trim() || ""}`);
  // 61 step 5: #/about (search, the 对话 panel, 设置) opens on 「关于我」 in the right column
  if (h === "/about") { const c = side.querySelector(".card.about"); if (c) { c.tabIndex = -1; c.focus(); } }
}

let qTimer = null;
$("q").addEventListener("input", () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    const q = $("q").value.trim();
    location.hash = q ? "#/s/" + encodeURIComponent(q) : "#/";
  }, 250);
});
window.addEventListener("hashchange", route);
// B4 (postreview S3-5): the first read failing leaves one line in the right column, not two empty columns
loadSide().catch((e) => { side.innerHTML = `<div class="card empty" role="status">出错了：${esc(e.message)}。刷新页面再试一次。</div>`; }).then(route);
// B4 (postreview S3-2): a tab shown again after a while (at most once a minute) reads /api/wiki again; on #/ the middle
// follows the newest day
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !state || Date.now() - loadedAt < 60_000) return;
  const first = state.data.dayList?.[0];
  try { await loadSide(); } catch { return; }
  const h = hashRoute();
  if ((h === "/" || h === "/about") && state.data.dayList?.[0] !== first) await renderMain();
});
