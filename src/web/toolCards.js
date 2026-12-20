// docs/gohan/52 (four-layer step 2, 「叫来工具」): a tool result no longer opens the panel by itself — a small card says
// what came back in a title line and at most three short lines (52 §5 table, coordinator 12-01), and 「打开详情」 opens
// the panel. Pure functions only (unit-tested): what the card SAYS, and which few fixed sentences the page understands
// by itself (52 §1.3). Everything here is made from the result already on the page — no server call. Titles, subjects
// and senders are other people's text: the page puts these strings in with textContent only.

/** the result kinds that become a card (practice still opens the panel; none / agent / relay are not results to show) */
export const CARD_KINDS = new Set(["wiki", "note", "sources", "place", "agenda", "mails", "mail", "web", "cloudhits", "relink", "quote", "week"]);

const LINE_MAX = 26;
export function cut(s, n = LINE_MAX) {
  const chars = [...String(s ?? "").replace(/\s+/g, " ").trim()];
  return chars.length > n ? chars.slice(0, n - 1).join("") + "…" : chars.join("");
}
const fmtDate = (d) => String(d ?? "").replace(/-/g, ".");
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
const localDay = (d = new Date()) => d.toLocaleDateString("sv-SE");
const hhmm = (d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const PAGE_TYPE = { project: "项目", topic: "主题", person: "人物", concept: "概念", story: "故事" };
const LINK_CAUSE = { calendar: "日历还没连上", mail: "Gmail 还没连上", drive: "云端硬盘还没连上" };
const SVC = { notion: "Notion", gdocs: "Google 文档" };

/** An agenda item is still ahead when it hasn't ended (「14:00–15:00」: its end; 全天: all day). */
function stillAhead(it, now) {
  const t = String(it.time ?? "");
  const end = /(\d{2}):(\d{2})\s*$/.exec(t), start = /^(\d{2}):(\d{2})/.exec(t);
  if (!end) return true; // 全天 / no time: it is today's
  const min = (m) => Number(m[1]) * 60 + Number(m[2]);
  if (start && min(end) <= min(start)) return true; // 23:00–01:00: ends after midnight — not over today (review 9)
  return min(end) > now.getHours() * 60 + now.getMinutes();
}
const startOf = (it) => (/^(\d{2}:\d{2})/.exec(String(it.time ?? ""))?.[1] ?? String(it.time ?? ""));

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/** 「周五」 for 2026-12-11 (the date's own weekday, in the page's time zone — the same as the server's) */
export const weekday = (d) => { const t = new Date(`${d}T12:00:00`); return isNaN(t) ? "" : WEEK[t.getDay()]; };
/** 「14:03」 from a words anchor (local HHMMSS, maybe with -2 …) */
export const anchorTime = (a) => (/^(\d{2})(\d{2})\d{2}/.exec(String(a ?? "")) ? `${String(a).slice(0, 2)}:${String(a).slice(2, 4)}` : "");

/** 「12 月 11 日」 — the one way a date is written on the card, the panel and the day page (61 step 6 B4, design F8) */
export const dayZh = (d) => `${Number(String(d).slice(5, 7))} 月 ${Number(String(d).slice(8, 10))} 日`;

/** 61 step 6 (B3, brief §3; B4 design F8): the 「原话」 card — 「原话 · 12 月 11 日」, 「周五 14:03」, her words in 「」 (never
 * cut: the page folds them to at most 3 lines; `quote` is that line's index), 「还有 1 句」 when the reply said two — with the
 * other day when it is another day: 「还有 1 句（12 月 10 日）」. Neutral, never ice. */
function quoteCard(show) {
  const qs = (show.quotes || []).filter((q) => q && q.date && q.text);
  if (!qs.length) return null;
  const q = qs[0], d = String(q.date);
  const lines = [[weekday(d), anchorTime(q.anchor)].filter(Boolean).join(" "), `「${String(q.text).replace(/\s+/g, " ").trim()}」`];
  const others = qs.slice(1), elsewhere = others.filter((x) => String(x.date) !== d);
  const days = [...new Set(elsewhere.map((x) => dayZh(x.date)))].join("、");
  if (others.length) lines.push(`还有 ${others.length} 句${!elsewhere.length ? "" : elsewhere.length === others.length ? `（${days}）` : `（${elsewhere.length} 句在 ${days}）`}`);
  return { title: `原话 · ${dayZh(d)}`, lines, full: [...lines], openable: true, quote: 1, go: { date: d, anchor: String(q.anchor ?? "") } };
}

/** 「12 月 7 日–13 日」, 「11 月 30 日–12 月 6 日」 across a month — as the 烂笔头's 「上周」 heading */
export const weekRangeZh = (from, to) => String(from).slice(0, 7) === String(to).slice(0, 7) ? `${dayZh(from)}–${Number(String(to).slice(8, 10))} 日` : `${dayZh(from)}–${dayZh(to)}`;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 61 step 7 (B2, brief §3; design 待定 2 = b; B3 §6.1: 上周, it is the week that ended): the 「上周」 card — 「上周 · 12 月 7 日–13 日」, the first line as the week_summary
 * tool gave it (no quote marks, never 「」: these are the review's words, not hers), its days 「周三、周五」, 「共 N 条」. Neutral. */
function weekCard(show) {
  const ls = (show.lines || []).filter((l) => l && String(l.text ?? "").trim());
  if (!ls.length || !DAY_RE.test(show.from || "") || !DAY_RE.test(show.to || "")) return null;
  const first = String(ls[0].text).replace(/\s+/g, " ").trim();
  const days = (ls[0].days || []).filter((d) => DAY_RE.test(d)).map(weekday).filter(Boolean);
  const full = [first, ...(days.length ? [days.join("、")] : []), `共 ${ls.length} 条`];
  const range = weekRangeZh(show.from, show.to); // B3 §6.9: the page keeps it on one line (the title's end)
  return { title: `上周 · ${range}`, range, lines: full.map((l) => cut(l)), full, openable: true };
}

/** { title, lines (≤3), openable, relink? } — the card for one result. `now` for tests. */
export function cardSummary(show, now = new Date()) {
  if (show?.kind === "quote") return quoteCard(show);
  if (show?.kind === "week") return weekCard(show);
  const one = (x) => String(x ?? "").replace(/\s+/g, " ").trim(); // cut once, at the end (`full` keeps the whole line: a tooltip)
  const k = show?.kind;
  const warns = new Set(); // lines that are warnings (ice): an unverified sender, someone else's writing
  const lines = [];
  let title = "";
  let openable = true;
  if (k === "wiki") {
    const pg = show.page || {};
    const entries = (pg.timeline || []).filter((e) => !e.deleted);
    if (pg.slug === "about") {
      title = "烂笔头 · 关于我";
      lines.push(`已确认 ${entries.length} 条`);
      if (entries[0]) lines.push(one(entries[0].text));
    } else {
      title = `烂笔头 · ${PAGE_TYPE[pg.type] || "页面"}`;
      lines.push(one(pg.title));
      if (pg.summary) lines.push(one(pg.summary));
      if (entries[0]) lines.push(one(`最近：${fmtDate(entries[0].date).slice(5)} ${entries[0].text}`));
    }
  } else if (k === "note") {
    title = "助理整理";
    const pts = show.points || [];
    lines.push(one(show.title), `${pts.length} 条要点`);
    if (pts[0]) lines.push(one(pts[0]));
  } else if (k === "sources") {
    title = "网页搜索";
    const src = show.sources || [];
    lines.push(one(show.query), `${src.length} 个来源`);
    const hosts = [...new Set(src.map((s) => hostOf(s.url)).filter(Boolean))];
    if (hosts.length) lines.push(one(hosts.slice(0, 3).join(" · ") + (hosts.length > 3 ? " · …" : "")));
  } else if (k === "place") {
    title = show.mode === "directions" ? "路线" : "地图";
    lines.push(one(show.place), `${(show.links || []).length} 个链接，在你自己的地图 App 里打开`);
  } else if (k === "agenda") {
    const d = String(show.date ?? "");
    title = `日程 · ${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;
    const items = show.items || [];
    if (d === localDay(now)) {
      // today: from what is still ahead — the first line counts what is listed below it (coordinator 12-01, 2)
      const ahead = items.filter((it) => stillAhead(it, now));
      lines.push(ahead.length ? `接下来还有 ${ahead.length} 个` : items.length ? "今天没有更多安排了" : "这一天没有安排");
      for (const it of ahead.slice(0, 2)) lines.push(one(`${startOf(it)} ${it.title}`));
    } else {
      lines.push(items.length ? `${items.length} 个安排` : "这一天没有安排");
      for (const it of items.slice(0, 2)) lines.push(one(`${startOf(it)} ${it.title}`));
    }
  } else if (k === "mails") {
    title = "邮件";
    const items = show.items || [];
    const head = show.query ? `「${show.query}」` : "最近的邮件";
    const sep = " · ";
    lines.push(one(items.length ? `${head}${sep}${items.length} 封${show.more ? "，还有更多" : ""}` : `${head}${sep}没有找到邮件`));
    const shown = items.slice(0, 2).map((it) => one(`${it.from || it.fromAddr} · ${it.subject}`));
    const unverified = items.filter((it) => it.unverified).length;
    if (unverified) { lines.push(...shown.slice(0, 1), `有 ${unverified} 封发件人未验证`); warns.add(lines.at(-1)); }
    else lines.push(...shown);
  } else if (k === "mail") {
    title = "邮件"; // no handle: it means nothing to the author (coordinator 12-01, 1)
    lines.push(one(show.subject || "（没有主题）"), one(`${show.from || show.fromAddr} · ${show.date}`));
    const warnText = show.unverified ? "发件人未验证" : show.replyToDiffers ? "回复地址和发件人不同" : "";
    lines.push(warnText || one(show.body || "（这封邮件没有文字内容）"));
    if (warnText) warns.add(warnText);
  } else if (k === "web") {
    const svc = SVC[show.service];
    title = svc || `网页${show.host ? ` · ${show.host}` : ""}`;
    lines.push(one(show.title || show.host || "网页"));
    if (show.error) lines.push(one(`没读到：${show.error}`));
    else {
      const when = show.readAt ? new Date(show.readAt) : null;
      lines.push(one(show.byline || (when && !isNaN(when) ? `读取于 ${fmtDate(localDay(when)).slice(5)} ${hhmm(when)}` : "")));
      // independent review 8: someone else wrote (part of) it — said, in ice, as for cloudhits
      const others = show.others ? "别人写的" : "";
      const third = [others, show.truncated ? "只读了前面一部分" : ""].filter(Boolean).join(" · ");
      if (third) { lines.push(third); if (others) warns.add(third); }
    }
  } else if (k === "cloudhits") {
    // 第 N 篇, not the n1/g1 handles: the model is never told to take those from the author, and nobody says them (12-01, 1)
    title = "Notion / Google 文档";
    const hits = show.hits || [];
    lines.push(hits.length ? `找到 ${hits.length} 篇` : "没有找到");
    // 别人写的 first: a long title is what gets cut, never the warning
    hits.slice(0, 2).forEach((h, i) => { lines.push(one(`第 ${i + 1} 篇 · ${h.others ? "别人写的 · " : ""}${h.title}（${SVC[h.service] || ""}）`)); if (h.others) warns.add(lines.at(-1)); });
  } else if (k === "relink") {
    title = "Google 需要重新连接";
    lines.push(LINK_CAUSE[show.service] || "Google 的授权需要更新");
    openable = false;
  } else return null;
  const kept = lines.filter(Boolean).slice(0, 3);
  // warn: the indexes of the lines that are warnings — shown in ice, like the panel's warnline (52 design review 1)
  const warn = kept.flatMap((l, i) => (warns.has(l) ? [i] : []));
  return { title, lines: kept.map((l) => cut(l)), full: kept, openable, ...(warn.length ? { warn } : {}), ...(k === "relink" ? { relink: show.service || "" } : {}) };
}

// ---- 52 §1.3: the few sentences the page understands by itself (only while a card or the panel is on screen) ----
export const LOCAL_PHRASES = {
  open: ["打开详情", "看看详情", "看详情", "展开", "打开看看", "详细看看"],
  // author 12-01 ⑤: no 「不用了」 (the answer to 「要我回复吗？」 must reach the model) and no 「关了吧」 (with its 吧
  // stripped it would be a bare 「关了」, which can answer a question too)
  close: ["关掉", "关上", "收起", "收起来"],
};
const EDGE = /^[啊呀吧哦呢嘛嗯那好]+|[啊呀吧哦呢嘛]+$/g;
/** punctuation and spaces out; the particles 啊呀吧哦呢嘛 at either end and a leading 嗯/那/好 (repeated) */
export function normalizePhrase(text) {
  let s = String(text ?? "").replace(/[\s\p{P}\p{S}]/gu, "");
  for (let prev = null; prev !== s; ) { prev = s; s = s.replace(EDGE, ""); }
  return s;
}
const TABLE = new Map(Object.entries(LOCAL_PHRASES).flatMap(([what, list]) => list.map((p) => [normalizePhrase(p), what])));
/** "open" | "close" | null — the WHOLE sentence must be one of the phrases; an empty one never is. */
export function localPhrase(text) {
  const s = normalizePhrase(text);
  return s ? TABLE.get(s) ?? null : null;
}
