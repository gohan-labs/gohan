// Types for the browser-side daily-page helpers (wikiDays.js), so the unit tests can import it.
export interface DayLike {
  date?: string;
  summary?: string;
  items?: unknown[];
  answers?: { question: string; answer: string; at?: string; questionId?: string }[];
  [k: string]: unknown;
}
export function hasReview(d: DayLike | null | undefined): boolean;
export function pickLatest<T extends DayLike>(days: T[] | null | undefined, olderMax?: number): { latest: T | null; older: T[] };
export function answersHtml(d: DayLike | null | undefined): string;
