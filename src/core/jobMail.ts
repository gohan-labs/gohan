import { promises as fs } from "node:fs";
import path from "node:path";
import { parseCsv } from "./tableDiff";
import type { JobRules } from "./jobTracker";

// PLAN_DEMO_FIXES Fix 1 (+ review §8 #2 #3, the author's §9): 「最近有什么求职邮件」 gives the SAME list every time.
//   The query is built here, in code, never from model text: ATS / job-board senders + job keywords in the subject +
//   the OPEN companies of the author's own tracker (from: or subject: only — never full text, so "Open" or "Fin"
//   don't match every mail), minus the author's own mail and the deny list. The tracker is read only when the author
//   allowed that project (the caller passes only allowed projects).

/** projects.json `tracker`: which file, which columns, which statuses are open (the author, 2026-10-30). */
export interface TrackerConfig { file: string; company: string; status: string; open: string[] }
export const OPEN_DEFAULT = ["Applied", "Interviewing", "No response", "Watch", "Pack drafted", "To review"];
export const JOBS_DAYS = 14;
export const JOBS_MAX = 30;
const QUERY_CAP = 1500, MAX_CALLS = 3;

/** Words too common to match on (a sender or subject containing them says nothing). */
const COMMON = new Set(["open", "fin", "team", "labs", "group", "global", "digital", "health", "capital", "tech", "data", "cloud", "systems", "solutions", "services", "partners", "ventures", "studio", "media", "works", "london", "home", "life", "first", "next", "plus", "one", "new", "the", "apply", "jobs", "careers", "hiring"]);

/** "Litware (Woodgrove)" → ["Litware", "Woodgrove"]; sanitised; < 4 chars or common words dropped; multi-word quoted. */
export function companyTerms(names: string[]): string[] {
  const out = new Map<string, string>();
  for (const raw of names) {
    const parts = String(raw ?? "").normalize("NFKC").split(/[()（）]/);
    for (const p of parts) {
      const t = p.replace(/[^\p{L}\p{N}&.'’ -]+/gu, " ").replace(/\s+/g, " ").replace(/^[\s.&'’-]+|[\s.&'’-]+$/g, "").trim();
      const acronym = /^[A-Z0-9]{3}$/.test(t); // QRX: an acronym, not a word (matched on from:/subject: only)
      if (([...t].length < 4 && !acronym) || COMMON.has(t.toLowerCase())) continue;
      if (/^(?:or|and|not)$/i.test(t)) continue;
      if (!out.has(t.toLowerCase())) out.set(t.toLowerCase(), /\s/.test(t) ? `"${t}"` : t); // the first spelling wins
    }
  }
  return [...out.values()].sort((a, b) => a.localeCompare(b));
}

export async function openCompanies(projectPath: string, cfg: TrackerConfig): Promise<string[]> {
  const file = path.resolve(projectPath, cfg.file);
  if (!file.startsWith(path.resolve(projectPath) + path.sep)) return []; // the config can't point outside the project
  const rows = parseCsv(await fs.readFile(file, "utf8"));
  const head = rows[0] ?? [], ci = head.indexOf(cfg.company), si = head.indexOf(cfg.status);
  if (ci < 0 || si < 0) return [];
  const open = new Set(cfg.open.map((s) => s.toLowerCase()));
  return rows.slice(1).filter((r) => open.has(String(r[si] ?? "").trim().toLowerCase())).map((r) => String(r[ci] ?? "").trim()).filter(Boolean);
}

const quote = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, "")}"` : s);
/** ≤ 3 queries of ≤ ~1,500 chars: the first carries the senders + keywords, all carry a slice of the companies. */
export function jobQueries(rules: JobRules, terms: string[], days = JOBS_DAYS): { queries: string[]; used: number; dropped: number } {
  const d = Math.max(1, Math.min(365, Math.round(days)));
  const tail = ` newer_than:${d}d -in:spam -in:trash -from:me${rules.deny.length ? ` -from:(${rules.deny.map(quote).join(" OR ")})` : ""}`;
  const base = `from:(${[...rules.atsDomains, ...rules.senders, ...rules.allow].map(quote).join(" OR ")}) OR subject:(${rules.keywords.map(quote).join(" OR ")})`;
  const wrap = (core: string) => `(${core})${tail}`;
  const comp = (ts: string[]) => `from:(${ts.join(" OR ")}) OR subject:(${ts.join(" OR ")})`;
  const queries: string[] = [];
  let i = 0;
  while (queries.length < MAX_CALLS) {
    const lead = queries.length === 0 ? base : "";
    const slice: string[] = [];
    while (i < terms.length) {
      const next = [...slice, terms[i]!];
      if (slice.length && wrap([lead, comp(next)].filter(Boolean).join(" OR ")).length > QUERY_CAP) break;
      slice.push(terms[i++]!);
    }
    if (!lead && !slice.length) break;
    queries.push(wrap([lead, slice.length ? comp(slice) : ""].filter(Boolean).join(" OR ")));
    if (i >= terms.length) break;
  }
  return { queries, used: i, dropped: terms.length - i };
}
