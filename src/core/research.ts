// D2 — research documents from this session's searches (PLAN_SEARCH v2 §3 + review #10). Pure:
// the validator decides what may be written; the Markdown is built here by code, never by the model.
//   - a finding without a known source id is dropped;
//   - every number in a finding (digits with their unit, Chinese numerals, 三成/一半/翻番-style words)
//     must appear VERBATIM in one of ITS cited quotes — no unit conversion — else the finding is dropped;
//   - a summary or title carrying a number no kept finding/quote has is replaced.

export interface ResearchSource { id: string; url: string; title: string; page_age: string | null; quotes: string[] }
export interface ResearchDraft { title: string; summary: string; findings: { text: string; sources: string[] }[] }
export interface ResearchDoc { title: string; question: string; summary: string; findings: { text: string; sources: string[] }[]; dropped: number; sources: ResearchSource[] }

const UNIT = "(?:%|％|‰|万亿|亿|万|千|百|k|K|m|M|bn|BN|million|billion|thousand|trillion|元|美元|英镑|欧元|镑|块|岁|年|个月|月|日|天|小时|分钟|次|倍|人|家|个|名|英里|公里|km|mi|°C|℃|度)?";
const CUR = "(?:£|\\$|€|¥|US\\$|HK\\$)?";
const DIGIT_TOKEN = new RegExp(`${CUR}\\s?\\d[\\d,，]*(?:\\.\\d+)?\\s?${UNIT}`, "g");
// Chinese numerals and number words: anything a reader would take as a quantity
const CJK_NUM = /(?:[零〇一二三四五六七八九十两几数][十百千万亿]+[零〇一二三四五六七八九十两]*[十百千万亿]*|[一二三四五六七八九十两几数]+[成倍]|一半|过半|大半|翻番|翻倍|上百|上千|上万|数十|几十|十几|半数)/g;

const squash = (s: string) => s.normalize("NFKC").replace(/[\s,，]/g, "").toLowerCase();

/** Every number-like token in a text (as written). */
export function numberTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(DIGIT_TOKEN)) out.push(m[0].trim());
  for (const m of text.normalize("NFKC").matchAll(CJK_NUM)) out.push(m[0]);
  return out;
}

/** A token is verified if it appears verbatim (spaces/thousand separators aside) in one of the quotes —
 * as a whole number: "5" must not match inside "15" or "5年" when the token is "5%". */
export function tokenInQuotes(token: string, quotes: string[]): boolean {
  const t = squash(token);
  return quotes.some((q) => {
    const s = squash(q);
    let i = s.indexOf(t);
    while (i >= 0) {
      const before = s[i - 1] ?? "";
      const after = s[i + t.length] ?? "";
      const digitEdge = /\d/.test(t[0]!) && /[\d.]/.test(before);
      const tailEdge = /\d$/.test(t) && /[\d.%％]/.test(after);
      if (!digitEdge && !tailEdge) return true;
      i = s.indexOf(t, i + 1);
    }
    return false;
  });
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Dates are written differently in Chinese and on English pages (10月31日 vs Oct 31): a date part is
 * verified when ITS number stands alone in a cited quote (or, for a month, the month's name does).
 * Quantities (°, %, £, 人, 次…) still need the verbatim number + unit. (Without this, every finding
 * with a date like 10月31日 was dropped.) */
export function dateTokenOk(token: string, quotes: string[]): boolean | null {
  const m = /^(\d{1,4})\s?(年|月|日|号)$/.exec(squash(token));
  if (!m) return null;
  const n = Number(m[1]);
  const hay = quotes.map((q) => q.normalize("NFKC").toLowerCase()).join(" \n ");
  if (new RegExp(`(?<![\\d.])0?${n}(?![\\d.%])`).test(hay)) return true;
  return m[2] === "月" && n >= 1 && n <= 12 && hay.includes(MONTHS[n - 1]!);
}
const SOURCE_REF = /[\[(（]?\b[sS]\d{1,2}\b[\])）]?/g; // the model naming its sources ("s1") isn't a number to check
const tokenOk = (tk: string, quotes: string[]) => dateTokenOk(tk, quotes) ?? tokenInQuotes(tk, quotes);

export function validateResearch(draft: ResearchDraft, question: string, sources: ResearchSource[]): ResearchDoc {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const kept: ResearchDoc["findings"] = [];
  let dropped = 0;
  for (const f of (draft.findings ?? []).slice(0, 12)) {
    const text = String(f.text ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
    const ids = [...new Set((f.sources ?? []).map(String))].filter((id) => byId.has(id));
    if (!text || !ids.length) { dropped++; continue; }
    const quotes = ids.flatMap((id) => byId.get(id)!.quotes);
    const clean = text.replace(SOURCE_REF, "").replace(/\s{2,}/g, " ").trim();
    if (!numberTokens(clean).every((tk) => tokenOk(tk, quotes))) { dropped++; continue; }
    kept.push({ text: clean, sources: ids });
  }
  const allQuotes = kept.flatMap((f) => f.sources.flatMap((id) => byId.get(id)!.quotes));
  const verified = (s: string) => numberTokens(s.replace(SOURCE_REF, "")).every((tk) => tokenOk(tk, allQuotes));
  const summary0 = String(draft.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 800);
  const title0 = String(draft.title ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 60);
  const used = new Set(kept.flatMap((f) => f.sources));
  return {
    title: title0 && verified(title0) ? title0 : question.slice(0, 60),
    question, // the stored query, never model text
    summary: summary0 && verified(summary0) ? summary0 : "",
    findings: kept,
    dropped,
    sources: sources.filter((s) => used.has(s.id)),
  };
}

const host = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
const mdText = (s: string) => s.replace(/([\\`*_[\]<>|#])/g, "\\$1"); // external text can't become Markdown/HTML structure

/** The document body, written by code. Footnotes point at the stored sources and their quotes. */
export function researchMarkdown(d: ResearchDoc, retrieved: string): string {
  const out = [`## 问题`, mdText(d.question), ""];
  if (d.summary) out.push(`## 摘要`, mdText(d.summary), "");
  out.push(`## 发现`);
  for (const f of d.findings) out.push(`- ${mdText(f.text)} ${f.sources.map((id) => `[^${id}]`).join("")}`);
  if (!d.findings.length) out.push("- （没有能和原文对上的发现）");
  if (d.dropped) out.push("", `> 已去掉 ${d.dropped} 条和原文对不上的内容。`);
  out.push("", `## 来源`, `检索于 ${retrieved}，网页内容属于外部资料。`, "");
  for (const s of d.sources) {
    const quote = s.quotes[0] ? ` 原文：「${mdText(s.quotes[0])}」` : "";
    out.push(`[^${s.id}]: [${mdText(s.title || host(s.url))}](${s.url}) — ${host(s.url)}${s.page_age ? `，${mdText(s.page_age)}` : ""}。${quote}`);
  }
  return out.join("\n");
}
