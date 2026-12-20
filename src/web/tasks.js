// 任务 Tasks (docs/gohan/49 §1.3): the tasks, relays and terminals that used to open in the assistant page's panel, and
// the projects (names only — each links to its page in 烂笔头; the git-side view is step 4). Read and act on through the
// same routes as before; nothing new on the server. Agent output is untrusted: agentViews.js renders it safely.
import { el2, renderAgent, renderRelay, renderTerm, agentTitle, relayTitle, AGENT_STATUS, RELAY_STATUS, taskNeedsYou, relayNeedsYou } from "/agentViews.js";

const $ = (id) => document.getElementById(id);
const open = new Set(); // the items whose details are shown (kept across a refresh)

function item({ id, kind, head, statusLine, tone, render }) {
  const card = el2("article", `card task ${tone}`);
  card.dataset.task = id; card.dataset.kind = kind;
  card.append(el2("div", "kicker", head.kicker), el2("div", "title", head.title), el2("div", "age mono", statusLine));
  const more = el2("button", "btn ghost more", open.has(id) ? "收起" : "看详情"); more.type = "button";
  const body = el2("div", "body"); body.hidden = !open.has(id);
  more.setAttribute("aria-expanded", String(open.has(id)));
  if (open.has(id)) render(body);
  more.onclick = () => {
    const show = body.hidden;
    if (show) { open.add(id); render(body); } else open.delete(id);
    body.hidden = !show; more.textContent = show ? "收起" : "看详情"; more.setAttribute("aria-expanded", String(show));
  };
  card.append(more, body);
  return card;
}

async function loadTasks() {
  const [a, r] = await Promise.all([
    fetch("/api/agents").then((x) => (x.ok ? x.json() : null)).catch(() => null),
    fetch("/api/relays").then((x) => (x.ok ? x.json() : null)).catch(() => null),
  ]);
  // a list that couldn't be read says so — it never looks like 「暂无」 (49 design review S2)
  if (!a || !r) { for (const box of [$("colNeed"), $("colRun"), $("colDone")]) box.replaceChildren(el2("div", "warnline", "读不到任务列表，过一会儿再试")); return; }
  const cols = { need: [], run: [], done: [] };
  for (const rl of r.relays || []) {
    const running = rl.status === "queued" || rl.status === "running";
    // author 11-30: a failed relay needs a decision (retry or drop) — 等你看, ice
    const col = running ? "run" : relayNeedsYou(rl) ? "need" : "done";
    cols[col].push(item({ id: rl.id, kind: "relay", head: relayTitle(rl), statusLine: RELAY_STATUS[rl.status] || rl.status, tone: col === "need" ? "need" : running ? "work" : "", render: (b) => renderRelay(b, rl) }));
  }
  for (const t of a.tasks || []) {
    if (t.relay) continue; // a relay's step: shown inside its relay
    // author 11-30: a failed (or interrupted) task needs a decision too — 等你看, ice, not lost under 做完了
    const col = t.status === "running" ? "run" : taskNeedsYou(t) ? "need" : "done";
    cols[col].push(item({ id: t.id, kind: "agent", head: agentTitle(t), statusLine: AGENT_STATUS[t.status] || t.status, tone: col === "need" ? "need" : col === "run" ? "work" : "", render: (b) => renderAgent(b, t) }));
  }
  for (const [k, box] of [["need", $("colNeed")], ["run", $("colRun")], ["done", $("colDone")]]) {
    box.replaceChildren(...(cols[k].length ? cols[k] : [el2("div", "dim", "暂无")]));
  }
}

// whether Claude Code / Codex are set up: the same words as the 设置 cards (GET /api/connections/agents)
async function loadAgents() {
  const j = await fetch("/api/connections/agents").then((x) => (x.ok ? x.json() : null)).catch(() => null);
  const box = $("agents");
  box.replaceChildren();
  if (!j) { box.append(el2("div", "warnline", "读不到 Claude Code 和 Codex 的状态")); return; }
  const rows = j?.agents || [];
  if (rows.length && rows.every((x) => x.state === "ready")) { box.append(el2("div", "row", `${rows.map((x) => x.label).join("、")} 已接上`)); return; }
  for (const x of rows.filter((x) => x.state !== "ready")) {
    const row = el2("div", "row");
    row.append(el2("b", "", x.label), document.createTextNode("：" + x.message + " "));
    if (x.state !== "off") { const a = el2("a", "", "去设置"); a.href = "/connections#agents"; row.append(a); }
    box.append(row);
  }
}

// projects: names only, each to its 烂笔头 page (49 §5, coordinator 11-30: the card's 最近变化 stays in 烂笔头)
async function loadProjects() {
  const j = await fetch("/api/wiki").then((x) => (x.ok ? x.json() : null)).catch(() => null);
  const box = $("projects");
  if (!j) { box.replaceChildren(el2("div", "warnline", "读不到项目列表")); return; }
  const pages = (j?.pages || []).filter((p) => p.type === "project");
  box.replaceChildren(...(pages.length ? pages.map((p) => {
    const a = el2("a", "card");
    a.href = `/ink#/p/${encodeURIComponent(p.slug)}`;
    a.append(el2("div", "", p.title), el2("div", "age mono", "在烂笔头里看你做这个项目的经历"));
    return a;
  }) : [el2("div", "dim", "还没有项目页")]));
}

$("termBtn").onclick = () => {
  const box = $("termBox");
  box.hidden = !box.hidden;
  $("termBtn").setAttribute("aria-expanded", String(!box.hidden));
  if (!box.hidden) renderTerm(box);
};

let again = null;
const refresh = () => { clearTimeout(again); again = setTimeout(loadTasks, 150); };
try { new EventSource("/api/agents/events").onmessage = refresh; } catch {}
loadTasks(); loadAgents(); loadProjects();
