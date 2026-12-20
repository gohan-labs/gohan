// Types for the browser-side tool cards (toolCards.js, docs/gohan/52), so the unit tests can import it.
export const CARD_KINDS: Set<string>;
export function cut(s: unknown, n?: number): string;
/** quote (61 step 6, B3): the index of the line holding her words — not cut, folded to 3 lines by the page; go: where
 * 「去烂笔头看」 leads (/ink#/d/<date>/at/<anchor>); range (61 step 7 B3 §6.9): the title's date range, kept on one line */
export interface CardSummary { title: string; lines: string[]; full: string[]; openable: boolean; warn?: number[]; relink?: string; quote?: number; go?: { date: string; anchor: string }; range?: string }
export function weekday(d: string): string;
export function dayZh(d: string): string;
export function weekRangeZh(from: string, to: string): string;
export function anchorTime(a: unknown): string;
export function cardSummary(show: any, now?: Date): CardSummary | null;
export const LOCAL_PHRASES: { open: string[]; close: string[] };
export function normalizePhrase(text: unknown): string;
export function localPhrase(text: unknown): "open" | "close" | null;
