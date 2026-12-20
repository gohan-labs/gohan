import type { DayIndex } from "./entryText";
import type { WikiPage } from "./wikiStore";

// 34 §3 (author 2026-11-26, option a): a page's 现状 / 概述 can lag behind its records — it is only rewritten on a night with
// a state change (30 §2.2, unchanged). Code adds one line under it: 「最后更新 4 月 6 日，之后还有 5 条记录」. Display only:
// computed by the server from the stored page, never sent to a model, never stored.
// Counted: the page's records dated after the summary's day — timeline entries the author hasn't deleted and related
// pointers — once per daily item. A pointer whose daily item can't be found (day removed, purged) is not counted; a purge
// deletes entries and pointers itself, so purged records drop out. Records held back from the model (memory off, reading
// on) ARE counted: the page still shows them, and the number should match what the author sees (coordinator 11-26).

/** The day the summary was last written. The author's (edited, or a summary conflict they decided — review S2): the day of
 * `summaryAt`, as `summaryOrigin` still names the night that wrote the text before. Otherwise the night that wrote it
 * (`nightly:D` — not `summaryAt`, the clock time of the run, which may be days later on a catch-up), else `summaryAt`'s
 * day (a seed). null = no summary, or no date to go by. */
export function summaryDay(pg: Pick<WikiPage, "summary" | "summaryOrigin" | "summaryAt" | "summaryUserEdited">): string | null {
  if (!pg.summary?.trim()) return null;
  const at = pg.summaryAt && !Number.isNaN(new Date(pg.summaryAt).getTime()) ? new Date(pg.summaryAt).toLocaleDateString("sv-SE") : null;
  if (pg.summaryUserEdited) return at;
  const m = /^nightly:(\d{4}-\d{2}-\d{2})$/.exec(pg.summaryOrigin ?? "");
  return m ? m[1]! : at;
}

/** { since, after } when at least one record is newer than the summary; null otherwise (N = 0 shows nothing). */
export function summaryAfter(pg: WikiPage, idx: DayIndex): { since: string; after: number } | null {
  const since = summaryDay(pg);
  if (!since) return null;
  const seen = new Set<string>();
  for (const e of pg.timeline) {
    if (e.deleted || e.date <= since) continue;
    if (e.itemRef) {
      if (idx(e.itemRef.date, e.itemRef.itemId) === undefined) continue; // the record behind it is gone
      seen.add(`${e.itemRef.date}|${e.itemRef.itemId}`);
    } else seen.add(`entry:${e.id}`);
  }
  for (const r of pg.related ?? []) if (r.date > since && idx(r.date, r.itemId) !== undefined) seen.add(`${r.date}|${r.itemId}`);
  return seen.size ? { since, after: seen.size } : null;
}
