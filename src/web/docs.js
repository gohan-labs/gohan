// 「文档」 in 工具 (was 我的维基 until docs/gohan/49) (PLAN_DOCS §2, D1). Titles and bodies come from FILES (any tool can write
// them), so everything here is built with createElement/textContent — never innerHTML (review M2).
// The reader renders Markdown with the safe renderer (md.js); an open reader follows changes made in
// other editors through /api/docs/events; the in-app editor autosaves against the hash it last saw.
import { renderMarkdown } from "/md.js";

const KIND_ZH = { conversation: "对话", research: "调研", web: "网页", note: "笔记" };
const HOW_ZH = { reveal: "在 Finder 中显示", default: "用默认 App 打开", typora: "用 Typora 打开", vscode: "用 VS Code 打开" };

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
const day = (iso) => String(iso || "").slice(0, 10);

function badges(d) {
  const out = [];
  if (d.status === "unavailable") out.push(el("span", "badge amber", "暂不可用"));
  if (d.status === "too_large") out.push(el("span", "badge amber", "文件太大"));
  if (d.conflicts || d.conflictCopies?.length) out.push(el("span", "badge amber", "有冲突副本"));
  if (d.external) out.push(el("span", "badge", "外部资料"));
  if (d.editedOutside && !d.external) out.push(el("span", "badge", "在别处改过"));
  return out;
}

// ---- live updates (one EventSource for the page) ----
let events = null;
const listeners = new Set();
function onDocsChange(fn) {
  if (!events) {
    events = new EventSource("/api/docs/events");
    events.onmessage = (m) => { let ids = []; try { ids = JSON.parse(m.data).ids || []; } catch {} listeners.forEach((f) => f(ids)); };
  }
  listeners.add(fn);
  return () => listeners.delete(fn);
}
let unlisten = null;
export function leaveDocs() { unlisten?.(); unlisten = null; }

// ---- the list ----
export async function renderDocsList(view, { api, toast }) {
  leaveDocs();
  const data = await api("/api/docs");
  view.replaceChildren();
  view.append(el("a", "back", "← 工具")); view.lastChild.href = "#/";
  const head = el("div", "kicker mono");
  head.append(el("span", "", "DOCS · 文档"), el("span", "", "真实的 Markdown 文件，任何编辑器都能打开 · 你的修改优先"));
  view.append(head, el("h1", "ptitle", "文档"));

  const where = el("div", "docroot mono");
  where.append(el("span", "", "保存在 "), el("code", "", data.root));
  if (data.probe?.icloud) where.append(el("span", "dim", " · 会同步到 iCloud（iPhone「文件」里也能看到）"));
  view.append(where);

  if (data.probe && !data.probe.ok) {
    const warn = el("div", "card pending docwarn");
    warn.append(el("div", "", `这个文件夹现在读写不了（${data.probe.error || "未知原因"}）。可能是 macOS 还没允许访问「文稿」，或者 iCloud 还没准备好。`));
    const b = el("button", "act yes", `改用不同步的文件夹 ${data.fallback}`); b.type = "button";
    b.onclick = async () => { b.disabled = true; try { await api("/api/docs/setup", { fallback: true }); toast("已改用新文件夹"); } catch (e) { toast("没改成：" + e.message); } renderDocsList(view, { api, toast }); };
    warn.append(b);
    view.append(warn);
  } else if (data.unavailable) {
    view.append(el("div", "card pending docwarn", "文件夹暂时读不到（iCloud 可能在同步）。已有的文档不会被当成删除。"));
  }

  if (!data.docs.length) {
    const empty = el("div", "card empty");
    empty.append(el("div", "big", "还没有文档"), el("div", "", "在助理那里说「把刚才聊的存一下」，它会把对话整理成一份文档放在这里。你也可以直接把 .md 文件放进上面的文件夹。"));
    view.append(empty);
  } else {
    const list = el("div", "doclist");
    for (const d of data.docs) {
      const a = el("a", "card pagecard doccard");
      a.href = "#/doc/" + encodeURIComponent(d.id);
      const t = el("div", "t", d.title);
      t.append(el("span", "tag", KIND_ZH[d.kind] || d.kind), ...badges(d));
      a.append(t, el("div", "m", `${day(d.updated)} · ${d.file}${d.origin === "assistant" ? " · 助理整理" : ""}`));
      list.append(a);
    }
    view.append(list);
  }
  unlisten = onDocsChange(() => { if (location.hash === "#/docs") renderDocsList(view, { api, toast }); });
}

// ---- one document: reader + editor ----
export async function renderDoc(view, id, { api, toast }) {
  leaveDocs();
  let d;
  try { d = await api(`/api/docs/doc?id=${encodeURIComponent(id)}`); } catch {
    view.replaceChildren();
    const back = el("a", "back", "← 文档"); back.href = "#/docs";
    const empty = el("div", "card empty"); empty.append(el("div", "big", "没有这份文档"), el("div", "", "它可能已经被删除或移到废纸篓。"));
    view.append(back, empty);
    return;
  }
  const draftKey = `gohan.docDraft.${d.id}`;
  let editing = false;
  let baseHash = d.hash;
  let saveTimer = null;
  let dirty = false;
  let apps = ["reveal", "default"];
  api("/api/docs").then((x) => { apps = x.apps || apps; paintTools(); }).catch(() => {});

  view.replaceChildren();
  const back = el("a", "back", "← 文档"); back.href = "#/docs";
  const grid = el("div", "pagegrid");
  const art = el("article", "doc");
  const kicker = el("div", "kicker mono");
  kicker.append(el("span", "", `DOC · ${KIND_ZH[d.kind] || d.kind}`), el("span", "", d.origin === "assistant" ? "助理整理 · 你改过的不会被覆盖" : "你放进来的文件"));
  const title = el("h1", "ptitle", d.title);
  const notice = el("div", "docnotice"); notice.hidden = true;
  const body = el("div", "mdbody");
  const editor = el("div", "doceditor"); editor.hidden = true;
  const ta = el("textarea"); ta.setAttribute("aria-label", "编辑文档（Markdown）"); ta.spellcheck = false;
  const preview = el("div", "mdbody preview");
  const status = el("div", "mono dim savestate", "");
  editor.append(ta, preview);
  art.append(kicker, title, notice, body, editor, status);

  const info = el("aside", "info"); info.setAttribute("aria-label", "文档信息");
  const dl = el("dl");
  const row = (k, v, cls) => dl.append(el("dt", "", k), el("dd", cls || "", v));
  row("类型", KIND_ZH[d.kind] || d.kind);
  row("创建", day(d.created), "mono small");
  const upd = el("dd", "mono small", day(d.updated)); dl.append(el("dt", "", "更新"), upd);
  row("文件", d.path, "path");
  const bwrap = el("div", "badges"); bwrap.append(...badges(d));
  const tools = el("div", "doctools");
  const editBtn = el("button", "act yes", "编辑"); editBtn.type = "button";
  info.append(dl, bwrap, el("hr"), editBtn, tools);
  if (d.sources?.length) {
    const src = el("div", "src");
    src.append(el("span", "", "来源：" + d.sources.join(" · ")));
    info.append(el("hr"), src);
  }
  if (d.external) info.append(el("div", "help", "这份文档含有外部内容。助理读它时会更谨慎：之后的操作都要你确认。"));
  // PLAN_CLOUD_DOCS P2: where this doc was exported (links only to the services' own pages)
  const EXP = { notion: ["Notion", /^https:\/\/((www\.)?notion\.so|app\.notion\.com)\//], gdocs: ["Google 文档", /^https:\/\/docs\.google\.com\//] };
  for (const [svc, url] of Object.entries(d.exports || {})) {
    const m = EXP[svc]; if (!m || !m[1].test(String(url))) continue;
    const a = el("a", "act", `已在 ${m[0]} · 打开`); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
    info.append(a);
  }
  grid.append(art, info);
  view.append(back, grid);

  function paintTools() {
    tools.replaceChildren();
    for (const how of apps) {
      const b = el("button", "act", HOW_ZH[how] || how); b.type = "button";
      b.onclick = async () => { try { await api("/api/docs/open", { id: d.id, how }); toast(HOW_ZH[how]); } catch (e) { toast("打不开：" + e.message); } };
      tools.append(b);
    }
  }
  paintTools();

  function paintBody(text) {
    if (d.status !== "ok") { body.replaceChildren(el("p", "dim", d.status === "unavailable" ? "这份文档现在读不到（可能还在从 iCloud 下载）。稍后再看。" : "文件太大，不在这里显示。可以用别的 App 打开。")); return; }
    body.replaceChildren(renderMarkdown(text));
  }
  paintBody(d.body);
  editBtn.disabled = d.status !== "ok";

  const showNotice = (msg, action) => {
    notice.replaceChildren(el("span", "", msg));
    if (action) { const b = el("button", "act yes", action.label); b.type = "button"; b.onclick = action.run; notice.append(b); }
    notice.hidden = false;
  };

  async function reload() {
    const fresh = await api(`/api/docs/doc?id=${encodeURIComponent(d.id)}`).catch(() => null);
    if (!fresh) { showNotice("这份文档已被删除或移走了。"); return; }
    d = fresh; baseHash = d.hash;
    title.textContent = d.title; upd.textContent = day(d.updated);
    bwrap.replaceChildren(...badges(d));
    notice.hidden = true;
    if (editing) { ta.value = d.body; preview.replaceChildren(renderMarkdown(d.body)); dirty = false; dropDraft(); }
    paintBody(d.body);
  }

  // Edits still unsaved when the page goes away (a failed save leaves them dirty) survive a reload of this tab.
  function keepDraft() { try { sessionStorage.setItem(draftKey, ta.value); } catch {} }
  function dropDraft() { try { sessionStorage.removeItem(draftKey); } catch {} }
  let saveFailed = false;
  let saving = Promise.resolve();
  function save() { saving = saving.then(doSave); return saving; }
  // true = nothing left to save
  async function doSave() {
    if (!dirty) return true;
    const sent = ta.value;
    dirty = false;
    status.textContent = "正在保存…";
    try {
      const r = await api("/api/docs/edit", { id: d.id, body: sent, baseHash });
      baseHash = r.hash; d.hash = r.hash; d.body = sent; upd.textContent = day(r.updated);
      if (saveFailed) { saveFailed = false; notice.hidden = true; }
      if (ta.value === sent) { status.textContent = "已保存"; dropDraft(); }
      else status.textContent = "未保存"; // typed while this save was on its way
      return true;
    } catch (e) {
      dirty = true; saveFailed = true;
      status.textContent = "未保存";
      if (/changed_outside/.test(e.message)) showNotice("这份文档刚在别的地方被改过。你的修改还在编辑框里，没有保存。", { label: "放弃我的修改，载入最新版本", run: reload });
      else showNotice("保存失败：" + e.message + "。你的修改还在编辑框里。", { label: "再试一次", run: () => save() });
      return false;
    }
  }
  ta.addEventListener("input", () => {
    dirty = true;
    status.textContent = "未保存";
    preview.replaceChildren(renderMarkdown(ta.value));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 1000);
  });
  ta.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); clearTimeout(saveTimer); save(); } });
  editBtn.onclick = async () => {
    if (editing) { clearTimeout(saveTimer); if (!(await save())) return; editing = false; editor.hidden = true; body.hidden = false; editBtn.textContent = "编辑"; paintBody(d.body); return; }
    editing = true; ta.value = d.body; preview.replaceChildren(renderMarkdown(d.body));
    editor.hidden = false; body.hidden = true; editBtn.textContent = "完成"; ta.focus();
  };

  // an edit in Typora / VS Code shows up here (watcher → rescan → push); never over unsaved typing
  let draft = null;
  try { draft = sessionStorage.getItem(draftKey); } catch {}
  if (draft !== null && draft !== d.body && d.status === "ok") {
    showNotice("这份文档有一份上次没保存成功的修改。", { label: "放回编辑框", run: () => {
      editing = true; ta.value = draft; preview.replaceChildren(renderMarkdown(draft));
      editor.hidden = false; body.hidden = true; editBtn.textContent = "完成"; notice.hidden = true;
      dirty = true; status.textContent = "未保存"; ta.focus();
      clearTimeout(saveTimer); saveTimer = setTimeout(save, 1000);
    } });
  } else if (draft !== null) dropDraft();

  const onHide = () => { if (dirty) keepDraft(); };
  addEventListener("pagehide", onHide);
  const offDocs = onDocsChange(async (ids) => {
    if (!ids.includes(d.id)) return;
    const fresh = await api(`/api/docs/doc?id=${encodeURIComponent(d.id)}`).catch(() => null);
    if (!fresh) { showNotice("这份文档已被删除或移走了。"); return; }
    await saving; // the push can arrive before our own save's answer
    if (fresh.hash === baseHash || (editing && fresh.body === ta.value)) return; // our own save
    if (editing && dirty) { showNotice("这份文档在别的地方被改过了。", { label: "载入最新版本", run: reload }); return; }
    await reload();
    toast("文档在别处更新了，已载入最新内容");
  });
  unlisten = () => { offDocs(); removeEventListener("pagehide", onHide); onHide(); };
}
