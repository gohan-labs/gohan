import { promises as fs, constants as fsConstants } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readJsonStrict, withFileLock, writeJsonAtomic } from "./jsonFile";
import { dayIndex, resolvePage } from "./entryText";
import { answerTraceId, questionHash } from "./traces";

// M4 PERSONAL WIKI — the author's own Wikipedia, grown from their days (PLAN_M4.md).
// A three-layer model turned on the author's life: traces (Dots) → daily review (Lines) → wiki
// pages (Stories). Local JSON records behind a `WikiStore` interface, so a cloud database
// can replace it later (PLAN_M4 "Road to remote / cloud") without touching callers.
//
// The integrity rule of the whole project carries over (never confidently wrong):
//   - every summary / timeline entry carries its sources (trace ids) and a provenance:
//       observed  = derived deterministically from traces (counts, commit subjects, …)
//       inferred  = written by the model from traces
//       confirmed = written or vouched for by the author
//   - the AUTHOR'S EDITS ALWAYS WIN: a pipeline re-summary never overwrites an edited
//     summary/entry, and never resurrects an entry the author deleted.
//
// Layout (data/wiki/):
//   pages/<slug>.json   days/<YYYY-MM-DD>.json   about.json   trash/…   audit.jsonl   .lock
//
// M4.2 phase C hardening (PLAN_M4_2 §6): writes are atomic and serialised by one lock shared
// with the nightly job; a corrupt file throws (never "missing → overwrite"); a page in trash is
// a TOMBSTONE the pipeline can't recreate; pipeline writes carry an `origin` ("nightly:D") so a
// night can be retracted without touching anything the author edited, confirmed or deleted.

export type PageType = "project" | "topic" | "person" | "concept" | "story";
export type Provenance = "observed" | "inferred" | "confirmed";

export interface TimelineEntry {
  id: string;
  date: string; // YYYY-MM-DD
  text: string;
  provenance: Provenance;
  sources: string[]; // trace ids, e.g. "git:6d1d013f", "session:ses_…", "cal:…"
  userEdited?: boolean;
  deleted?: boolean; // soft delete — the author removed it; never resurrected
  origin?: string; // "seed" | "nightly:YYYY-MM-DD" — what wrote it (retraction key)
  derivedFrom?: "untrusted"; // cites transcript/calendar text (D3 taint groundwork)
  addedAt?: string; // ISO time the store first wrote it (S6 「最近变化」); legacy entries fall back to `date`
  /** 30 §2.2: the daily item this entry stands for — shown with that item's current words (entryText.ts); `text` is the
   * snapshot taken when it was written */
  itemRef?: { date: string; itemId: string };
  /** 30 §2.2: what changed (only state changes go on a page's timeline) */
  change?: "decision" | "outcome" | "blocker" | "unblocked" | "goal";
  /** set on RESOLVED copies only (never stored): the daily item behind `itemRef` is gone */
  itemGone?: boolean;
  /** set on RESOLVED display copies only: the item(s) are steps of this story line, shown there (entryText.ts) */
  storyRef?: { slug: string; title: string; count: number; text: string; date: string };
}

/** S6 (16 §13 B13): something on a project that needs the author — a decision or a review. Always cited;
 * once the author marks it done or dismisses it, the pipeline never proposes it again. */
export interface PendingItem {
  id: string;
  date: string; // the day the records raised it
  text: string;
  sources: string[];
  status: "open" | "done" | "dismissed";
  addedAt: string;
  origin?: string;
  closedAt?: string;
  derivedFrom?: "untrusted";
  /** 30 (coordinator 11-24): "this looks done — close it?" asked once; the author answers. dismissed → not asked again
   * for 30 days. The night that asked takes the open ask back on undo. */
  doneAsk?: { at: string; origin: string; status: "open" | "dismissed"; /** 33 §2: the daily item that looks like it was done (shown 「看起来已完成」) */ item?: { date: string; itemId: string } };
}

/** One step of a story line: a snapshot of a daily item (text + sources) plus a pointer to it. */
export interface Beat {
  id: string;
  date: string;
  itemId: string;
  text: string;
  sources: string[];
  origin?: string;
  provenance: "inferred" | "confirmed"; // membership is the model's guess until the author confirms
  userEdited?: boolean;
  deleted?: boolean; // the author said "not part of this story"
  orphaned?: boolean; // its daily item no longer exists (day undone / re-run changed it)
  /** 30 §2.3: what kind of step this is (decision / outcome / turn); absent on beats written before 30 */
  milestone?: "decision" | "outcome" | "turn";
  /** blind pick 11-24: the same day's reason / finding / next step that goes with this step (≤2), shown under it —
   * not steps of their own. Snapshots of daily items, cited. */
  context?: { itemId: string; kind: "stuck" | "learned" | "next"; text: string; sources: string[] }[];
  /** 30 §6: a routine (`did`) step from before 30, folded by the migration — shown collapsed, never deleted */
  folded?: boolean;
  /** set on RESOLVED copies only (never stored): the daily item is gone (entryText.ts) */
  itemGone?: boolean;
}

export interface Conflict {
  id: string;
  target: "summary" | string; // "summary" or an entry id
  was: string;
  now: string;
  sources: string[];
  date: string;
  origin?: string;
  status: "open" | "resolved";
  /** 34 §2b: the same night's conflict on this page that says the same thing (same records, or similar words) — asked as
   * one question (that one's); resolved with it, the same choice */
  foldedInto?: string;
}

export interface WikiPage {
  slug: string;
  title: string;
  type: PageType;
  summary: string;
  summaryProvenance: Provenance;
  summarySources: string[];
  summaryUserEdited?: boolean;
  timeline: TimelineEntry[]; // newest first
  links: string[]; // related page slugs
  created_at: string;
  updated_at: string;
  createdBy?: string; // origin that created the page
  authorTouched?: boolean; // the author edited/confirmed/deleted something here — undo never trashes it
  summaryOrigin?: string;
  summaryHistory?: { text: string; sources: string[]; provenance: Provenance; origin?: string; /** 34 review S2: its summaryAt */ at?: string }[]; // previous pipeline summaries (≤5)
  linkOrigins?: Record<string, string>;
  conflicts?: Conflict[];
  // story lines (type "story", PLAN_M4_2 §14)
  goal?: string;
  status?: "active" | "done";
  beats?: Beat[]; // oldest first
  notRelated?: string[]; // source-set keys the author removed — never proposed again
  // project cards (S6, 16 §13 B13). `goal` above is shared with story lines; on a project it is the card's 目标.
  goalSources?: string[];
  goalProvenance?: Provenance;
  goalUserEdited?: boolean;
  goalOrigin?: string;
  goalHistory?: { text: string; sources: string[]; provenance: Provenance; origin?: string }[]; // previous pipeline goals (≤5)
  summaryAt?: string; // ISO time the summary (现状) last changed
  pending?: PendingItem[];
  lastSeenAt?: string; // ISO time the author last opened the card — 「最近变化」 counts from here
  /** 30 §2.2: today's items linked to this page that are NOT a state change — pointers only ("还有 N 条相关记录") */
  related?: { date: string; itemId: string; origin?: string }[];
  /** 30 §5.2: what this page / story said may no longer hold (its evidence was taken back, the author removed a step,
   * answered a question about it…). The next night offers its summary for a rewrite (once), then clears it. */
  stale?: { since: string; code: StaleCode; why: string };
  /** review S2-2: the gone daily items (date|itemId) this page was already marked stale for — the same ones never mark it
   * again (one rewrite per reason, not one every night) */
  goneSeen?: string[];
  /** 30 §2.3 (stories): a proposal to put the line away — only ever a proposal; the author decides */
  closeProposal?: CloseProposal;
  closeHistory?: CloseProposal[]; // earlier proposals (≤10), for the cooldown after a dismissal
  /** 32 §2: titles of pages merged into this one (the author said "same thing") — the nightly finds this page by them */
  aliases?: string[];
  /** 32 §2: merges into this page; each can be undone for 7 days (wiki/merged/<id>.json keeps both pages as they were) */
  merges?: { id: string; from: string; title: string; at: string }[];
}

/** 32 §2: a pair of pages that may be the same thing — asked once; "no" is never asked again. wiki/same.json */
export interface SamePair {
  a: string; // the page shown first (more entries)
  b: string;
  status: "open" | "no" | "merged" | "undone";
  why: string[];
  date: string; // the night that asked
  expiresAt?: string;
  origin?: string;
  questionId?: string;
  mergeId?: string;
}
export interface SameFile { pairs: SamePair[]; redirects: Record<string, string> }
/** 32 §2: what a merge changed, to undo it (7 days). wiki/merged/<id>.json */
export interface MergeRecord {
  id: string;
  at: string; // ISO
  date: string; // YYYY-MM-DD
  from: WikiPage; // as it was
  into: WikiPage; // as it was
  intoAfter: { summary: string; goal?: string };
  moved: { timeline: string[]; related: string[]; pending: string[]; conflicts: string[]; links: string[] };
  linkEdits: { slug: string; hadInto: boolean }[];
  questionEdits: { date: string; id: string }[];
  redirectEdits: string[]; // older redirects that pointed at `from` and now point at `into`
  /** review S3-8: ids of `into` entries a moved one replaced (undo puts them back) */
  replaced?: string[];
  aliasesAdded: string[];
}
export const SAME_UNDO_DAYS = 7;
/** review S2-2: what a purge leaves of a page's slug in same.json (its title must not stay readable) */
export const PURGED_SLUG = (slug: string) => "purged-" + createHash("sha1").update(slug).digest("hex").slice(0, 10);

/** 30 §5.2: why a page / story is stale — a CODE (the page shows Chinese from it; ui plan §3). `why` is the English line
 * the models are shown; it never quotes the author. */
export type StaleCode = "answered" | "step-removed" | "merged" | "split" | "record-gone";
export const STALE_WHY: Record<StaleCode, string> = {
  answered: "the author answered a question about it", "step-removed": "the author removed a step",
  merged: "the author merged another story into it", split: "the author split steps off",
  "record-gone": "a daily record it rests on was taken back or rewritten",
};
const staleMark = (code: StaleCode) => ({ since: now(), code, why: STALE_WHY[code] });

/** 30 §2.3: reached / ended come from call C (cited, the author's own words among them); dormant from code. */
export interface CloseProposal {
  kind: "reached" | "ended" | "dormant";
  reason: string;
  items: string[]; // cited daily item ids (reached / ended); [] for dormant
  proposedAt: string; // YYYY-MM-DD (the night)
  status: "open" | "accepted" | "dismissed";
  origin: string;
  closedAt?: string; // YYYY-MM-DD, when accepted / dismissed
  /** review S2-4: the records the reason rests on (the story's cited steps; all its steps for dormant) — purged with them */
  sources?: string[];
}

export const beatKey = (sources: string[]) => [...sources].sort().join(",");

export type AboutKind = "goal" | "preference" | "fact";
export interface AboutItem {
  id: string;
  kind: AboutKind;
  text: string;
  status: "proposed" | "confirmed";
  source?: string;
  /** PLAN_IMPROVE 0.5: the author added (own words, clean session), confirmed or edited it. Only these reach the turn;
   * legacy items without it are treated as outside text until the author confirms them. */
  confirmedBy?: "author";
  created_at: string;
  updated_at: string;
}

/** 0.5: what the turn may treat as the author's facts — ≤ 20, newest first, ≤ 120 chars each. One selector for the
 * turn block and the synthetic 「关于我」 page. */
export function aboutForTurn(items: AboutItem[], max = 20, len = 120): AboutItem[] {
  return items
    .filter((a) => a.status === "confirmed" && a.confirmedBy === "author" && typeof a.text === "string" && a.text.trim())
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    .slice(0, max)
    .map((a) => ({ ...a, text: a.text.length > len ? a.text.slice(0, len - 1) + "…" : a.text }));
}
export const ABOUT_KIND: Record<string, string> = { goal: "目标", preference: "偏好", fact: "关于我" };
/** 0.5: show_wiki_page("about") — the same selector, the wiki page renderer's contract. */
export function aboutPage(items: AboutItem[]): WikiPage {
  const sel = aboutForTurn(items);
  const t = sel[0]?.updated_at ?? new Date(0).toISOString();
  return { slug: "about", title: "关于我", type: "topic", summary: sel.length ? "你自己确认过的关于你的事。" : "还没有你确认过的条目。", summaryProvenance: "confirmed", summarySources: [],
    timeline: sel.map((a) => ({ id: a.id, date: a.updated_at.slice(0, 10), text: `（${ABOUT_KIND[a.kind] ?? "关于我"}）${a.text}`, provenance: "confirmed" as const, sources: [] })),
    links: [], created_at: t, updated_at: t };
}

export interface Question {
  id: string;
  date: string;
  text: string;
  kind: "conflict" | "tombstone" | "open" | "close" | "pending" | "same"; // close: 30 §4 rule 8; pending: a 等我处理 that looks done; same: 32 §2
  pendingId?: string;
  slug?: string;
  /** 32 §2 (kind "same"): the other page of the pair */
  other?: string;
  conflictId?: string;
  expiresAt?: string; // YYYY-MM-DD — unanswered questions stop being asked (never nag)
  /** review S2/S3: the records the question's text quotes. Its answer carries them, so an answer about a project whose
   * memory is off is never sent; a question without them (open, tombstone, older) can't say → held while any is read-only */
  sources?: string[];
  /** 33 §1: a later day's item that looks like the answer (kind "open" only) — proposed by B, checked by code, shown as
   * 「看起来 D 已经有答案」. Never an answer: the author's 「其实没有」 dismisses it (never marked again). A pointer, not a copy
   * of the item's words (they are read from that day's page when shown). `origin` = the night that marked it. */
  answeredBy?: AnsweredBy;
  /** 35 §1: asked once with the 「看起来已经完成了」 question `questionId` of `date` (a 等我处理 about the same thing): not
   * listed while that one is there; answered with it. `origin` = the night that folded it (undone with it). */
  foldedInto?: { date: string; questionId: string; origin: string; at: string };
  /** 35 review S1: (listing only, never stored) the questions folded into this one, as they stand now on their days */
  foldedFrom?: { date: string; questionId: string; text: string }[];
}
export interface AnsweredBy { date: string; itemId: string; origin: string; status: "open" | "dismissed"; at: string; /** 34 §1: 「看起来不用再问了」 (the premise is gone) — absent = 「看起来已有答案」 */ kind?: "moot" }

export type ItemKind = "did" | "learned" | "stuck" | "decided" | "next" | "outcome" | "felt";
export interface DayReview {
  date: string;
  summary: string;
  summarySources?: string[];
  items: { id: string; text: string; kind: ItemKind; sources: string[]; verbatim?: boolean }[];
  observed?: { text: string; sources: string[] }[];
  questions: (string | Question)[]; // legacy rows hold plain strings — normalised on read
  answers: { questionId?: string; question: string; answer: string; at: string; sources?: string[]; qHash?: string }[];
  status?: "draft" | "done";
  runId?: string;
  model?: string;
  created_at: string;
}

/** What undo did with a daily page (docs/gohan/26); `trash` = the copy's file name under trash/days. */
export interface DayRemoval { action: "none" | "removed" | "kept-answers"; answers: number; trash?: string }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** review r3-3: the answer recorded on a 「看起来已经完成了」 question when the author removes the 等我处理 with 「不用」 */
export const PENDING_DISMISSED = "已关掉（不用了）";
export const PURGED_QUESTION = "（这个问题引用的项目已撤销授权，问题已删除）";
export const questionId = (date: string, text: string) => "q_" + createHash("sha1").update(date + "|" + text).digest("hex").slice(0, 10);
export function normaliseQuestions(d: DayReview): Question[] {
  return d.questions.map((q) => (typeof q === "string" ? { id: questionId(d.date, q), date: d.date, text: q, kind: "open" as const } : q));
}

/** 35 §1: a fold holds while the question it was folded into is still on its day (not removed, not purged) */
export function foldActive(q: Question, into: DayReview | null | undefined): boolean {
  const f = q.foldedInto;
  return !!f && !!into && normaliseQuestions(into).some((x) => x.id === f.questionId && x.text !== PURGED_QUESTION);
}
export const conflictIdFor = (target: string, now: string) => "c_" + createHash("sha1").update(target + "|" + normText(now)).digest("hex").slice(0, 10);

/** PLAN_IMPROVE §11 0.2 — a wiki file that can't be read (parse / schema / read error). Readers skip it; every write
 * to it is refused; its bytes are never touched. `slugs` = the file name as-is (never an absolute path). */
export class BrokenPage extends Error {
  constructor(readonly slugs: string[], readonly kind: BrokenFile["kind"] = "page", readonly why: BrokenFile["why"] = "parse") {
    super(`corrupt or unreadable wiki file: ${slugs.join(", ")} — left untouched`);
    this.name = "BrokenPage";
  }
}
export interface BrokenFile { kind: "page" | "about" | "day"; slug: string; why: "parse" | "schema" | "read" }
/** The one-line hint (no promise of a repair tool). */
export const brokenHint = (names: string[]) => `有 ${names.length} 页读不了：${names.join("、")}（文件没动）`;

const isStr = (x: unknown): x is string => typeof x === "string";
const isStrs = (x: unknown) => Array.isArray(x) && x.every(isStr);
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const isEntry = (e: unknown) => isObj(e) && isStr(e.id) && isStr(e.date) && isStr(e.text) && isStrs(e.sources);
const isPending = (p: unknown) => isObj(p) && isStr(p.id) && isStr(p.text) && isStrs(p.sources) && isStr(p.status);
const isBeat = (b: unknown) => isObj(b) && isStr(b.id) && isStr(b.date) && isStr(b.itemId) && isStr(b.text) && isStrs(b.sources);
export function validPage(x: unknown): x is WikiPage {
  return isObj(x) && isStr(x.slug) && isStr(x.title) && isStr(x.type) && isStr(x.summary) && Array.isArray(x.timeline) && x.timeline.every(isEntry)
    && isStrs(x.links) && (x.summarySources === undefined || isStrs(x.summarySources)) && (x.beats === undefined || (Array.isArray(x.beats) && x.beats.every(isBeat)))
    && (x.pending === undefined || (Array.isArray(x.pending) && x.pending.every(isPending)))
    && (x.conflicts === undefined || (Array.isArray(x.conflicts) && x.conflicts.every((c: unknown) => isObj(c) && isStr(c.id) && isStrs(c.sources))));
}
export const validAbout = (x: unknown): x is AboutItem[] => Array.isArray(x) && x.every((a) => isObj(a) && isStr(a.id) && isStr(a.kind) && isStr(a.text) && isStr(a.status));
export const validDay = (x: unknown): x is DayReview => isObj(x) && isStr(x.date) && Array.isArray(x.items) && x.items.every((i: unknown) => isObj(i) && isStr(i.id) && isStr(i.text) && isStrs(i.sources))
  && Array.isArray(x.answers) && Array.isArray(x.questions);

/** D4 (30 §1.1): a story write aimed at a page of another type — skipped by the nightly, never fatal to the night. */
export class NotAStory extends Error {
  constructor(readonly slug: string) {
    super(`"${slug}" is not a story`);
    this.name = "NotAStory";
  }
}

export class TombstoneError extends Error {
  constructor(readonly slug: string) {
    super(`page "${slug}" was deleted by the author — not recreated`);
  }
}

/** What a pipeline (seed / nightly review) hands the store for one page. */
export interface PageInput {
  slug?: string;
  title: string;
  type: PageType;
  summary?: string;
  summaryProvenance?: Provenance;
  summarySources?: string[];
  links?: string[];
  timeline?: Omit<TimelineEntry, "id">[];
  /** Pipeline origin for everything this write adds ("seed", "nightly:D"). */
  origin?: string;
  conflicts?: Omit<Conflict, "id" | "status">[];
  /** S6: the project's 目标 — never replaces one the author wrote or confirmed. */
  goal?: { text: string; sources: string[]; provenance?: Provenance };
  /** S6: 等我处理 — deduplicated; never re-adds one the author closed. */
  pending?: { date: string; text: string; sources: string[]; derivedFrom?: "untrusted" }[];
  /** 30 §2.2: pointers to today's items that belong here but are not a state change */
  related?: { date: string; itemId: string }[];
}

export interface SearchHit {
  slug: string;
  title: string;
  /** what the search box shows (for a day: its sent entries, one per line) */
  snippet: string;
  /** 57 §8.2 review S2-1 (internal, never sent to the model): the snippet holds text from an entry derived from transcripts */
  untrusted?: true;
  /** 61 step 1 (model only): a day result's entries, each checked by daySendable — never the summary */
  items?: SearchItem[];
  /** 61-ink-step1-brief §3 #6 (internal, never sent anywhere): projects cited by the records behind the sent text — the
   * caller adds them to the turn's `read`, so a reply retelling it is held once that project's memory is off */
  projects?: string[];
}
/** 61 step 1: one entry of a day result as the model gets it. `ref` = 「日期#条目 id」 (never a conversation id). */
export interface SearchItem { ref: string; kind: ItemKind | "qa"; text: string; note?: typeof NOT_VERBATIM }
/** 61-ink-step1-brief §3 #1 (the shape of src/core/daySendable.ts — injected by the caller, never built here) */
export interface DaySendableCheck {
  /** 61 step 4: resolves once `excluded()` knows the excluded days (until then it says true for every day) */
  ready?(): Promise<void>;
  excluded(day: string): boolean;
  item(day: string, item: { sources?: unknown }): Promise<boolean>;
  question(day: string, q: Pick<Question, "text" | "sources"> | string): Promise<boolean>;
  answer(day: string, a: { sources?: unknown }): Promise<boolean>;
  projects(day: string, sources: unknown): Promise<string[]>;
  /** 68 (1c, author 12-20 c1): a topic entry WITHOUT `itemRef` cites a stored record that can't be sent now — the
   * nightly's own rule for page entries (nightly.ts heldSources: only while some project is read-only). Not given → not
   * held (as before). Anything unreadable → held. */
  held?(sources: unknown): Promise<boolean>;
}
export interface SearchOptions {
  /** the caller's local day: date words find that day (57 §8.2) */
  today?: string;
  /** 61 step 1: what of a daily page may be sent — without it NO daily text is returned (day items, Q/A, and topic entries
   * that show a day item's words); topic pages otherwise as before */
  sendable?: DaySendableCheck;
  /** 61 step 4 (「今晚先别写」): days that give nothing — their items, entries dated that day, entries pointing at them */
  excludeDays?: ReadonlySet<string>;
}

// ---- 57 §8.2 (1d): date words in a wiki search ----
// 61-ink-step1-brief §3 #8: caps on what daily pages send (to the model and the search box alike)
/** one entry: the window around the first matched word — this many characters before it, after it, at most in all */
export const DAY_ITEM_BEFORE = 40;
export const DAY_ITEM_AFTER = 80;
export const DAY_ITEM_MAX_CHARS = 140;
/** per day: at most this many items and Q/A pairs */
export const DAY_MAX_ITEMS = 5;
export const DAY_MAX_QA = 3;
/** all daily text of one search (items + Q/A, every day) */
export const DAY_TEXT_MAX_CHARS = 1200;
/** day results found by words alone (no date word) among the results */
export const WORDED_DAYS_MAX = 3;
/** post-review S3-f: candidate days checked at most when looking for those (more → stop; stopping only sends less) */
export const WORDED_DAYS_CHECKED_MAX = 30;
/** results the model gets (assistant.ts search_wiki) */
export const SEARCH_MAX_HITS = 6;
/** a felt item the nightly wrote in its own words (verbatim: false) — so it is never read out as the author's */
export const NOT_VERBATIM = "概括，不是原话";
/** Shown before an answer sent without its question (the question's text may quote what can't be sent) — 61 §3 #3. */
export const ANSWER_ALONE = "（你回答过一个问题）";
/** One question/answer pair as it may be sent, or undefined when neither may be sent. */
export function qaText(question: string, questionOk: boolean, answer: string | undefined, answerOk: boolean): string | undefined {
  const a = answer && answerOk ? answer : undefined;
  if (questionOk) return a ? `问：${question} 答：${a}` : `问：${question}`;
  return a ? `${ANSWER_ALONE}${a}` : undefined;
}
const ENTRY_HIT_CHARS = 100;
const MAX_QUERY_DATES = 3;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
/** Calendar arithmetic on YYYY-MM-DD strings (UTC dates — no time zone, no DST: never minus 86400000 on a local clock). */
function shiftDay(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
/** A real calendar date (2026-02-30 → null). */
function calendarDay(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}
/** A month-day without a year: the latest one not after `today` (on 2027-01-02, 12月31日 is 2026-12-31). */
function monthDay(today: string, m: number, d: number): string | null {
  const y = Number(today.slice(0, 4));
  const here = calendarDay(y, m, d);
  if (here && here <= today) return here;
  return calendarDay(y - 1, m, d);
}
/** Date words in a query, relative to the caller's local `today` (YYYY-MM-DD). Returns at most 3 distinct dates and the
 * query with ONLY the parsed date words removed. Words: 大前天/前天/昨天/今天, today/yesterday (word boundary),
 * [YYYY年]M月D日|号, YYYY-MM-DD, MM-DD (two digits each, not part of a longer string: v1.12-01 and 2026-12-01T10:00 don't count). */
export function parseDateWords(q: string, today: string): { dates: string[]; rest: string } {
  const dates: string[] = [];
  // true = the word is taken out of the keywords; a 4th+ date dropped by the cap stays a keyword (review S3)
  const add = (d: string | null) => !!d && (dates.includes(d) || (dates.length < MAX_QUERY_DATES && dates.push(d) > 0));
  let rest = q;
  const take = (re: RegExp, toDay: (m: RegExpExecArray) => string | null) => {
    rest = rest.replace(re, (...a) => {
      const m = a.slice(0, -2) as unknown as RegExpExecArray; // match + groups (drop offset, input)
      return add(toDay(m)) ? CUT : (m[0] as string);
    });
  };
  // ISO first, so its MM-DD part is never read as a second date; then the forms that contain shorter ones (大前天 ⊃ 前天)
  // a trailing full stop is punctuation ("2026-12-01."), a dot before a digit is a longer string (review S3)
  take(/(?<![\w.\-:/])(\d{4})-(\d{2})-(\d{2})(?![\w\-:]|\.\d)/g, (m) => calendarDay(+m[1]!, +m[2]!, +m[3]!));
  take(/(?<!\d)(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, (m) => (m[1] ? calendarDay(+m[1], +m[2]!, +m[3]!) : monthDay(today, +m[2]!, +m[3]!)));
  take(/(?<![\w.\-:/])(\d{2})-(\d{2})(?![\w\-:]|\.\d)/g, (m) => monthDay(today, +m[1]!, +m[2]!));
  take(/大前天/g, () => shiftDay(today, -3));
  // review S2-2: 前 that ends another word is not 前天 (目前天津, 以前天气, 提前天数 …)
  take(/(?<![目以眼之当提面向空从])前天/g, () => shiftDay(today, -2));
  take(/昨天/g, () => shiftDay(today, -1));
  take(/今天/g, () => today);
  take(/\byesterday\b/gi, () => shiftDay(today, -1));
  take(/\btoday\b/gi, () => today);
  // a 的 left right after a removed date word goes with it (昨天的会议 → 会议; review S3)
  return { dates, rest: rest.replace(/\u0000的?/g, " ") };
}
const CUT = "\u0000";
/** The words of a query (lower case, split on spaces and punctuation), as the keyword search has always split them. */
const searchTerms = (q: string) => [...new Set(q.toLowerCase().split(/[\s,，。、;；:：/|()（）"'“”]+/).filter(Boolean))];
/** 61 §3 #8: a sendable text cut to the window around `term` (no term / not found: its start), ≤ DAY_ITEM_MAX_CHARS. */
function around(text: string, term?: string): string {
  const t = text.trim();
  const i = term ? t.toLowerCase().indexOf(term) : -1;
  if (i < 0) return clip(t, DAY_ITEM_MAX_CHARS);
  const from = Math.max(0, i - DAY_ITEM_BEFORE), to = Math.min(t.length, i + term!.length + DAY_ITEM_AFTER);
  return clip((from > 0 ? "…" : "") + t.slice(from, to) + (to < t.length ? "…" : ""), DAY_ITEM_MAX_CHARS);
}

/** 68: a topic entry (resolved) — may its words reach the model? null = no; else the projects behind them. The ONE rule
 * for search_wiki and show_wiki_page (never 「关于我」: its items are the author's own, already in every turn).
 *   · deleted, `itemGone`, dated on an excluded day → no; a team-file line (`origin: drive:`, F7 / S3-C: file names others
 *     choose — the nightly never shows them to the model either, wikiMerge toCandidate) → no;
 *   · pointing at a day item (`itemRef`, review Q8-1): it shows that item's words, so it goes only when the item would —
 *     its own `sources` say nothing (purge drops ids from topic entries). Without `sendable`, never;
 *   · no `itemRef` (older entries, seeds, the author's own): held back when it cites a stored record that can't be sent
 *     now (`sendable.held` — the nightly's rule, 1c/c1); otherwise sent. Without `sendable`: sent, as before.
 * `excluded` must be judged after `sendable.ready()` (until then every day is excluded). Never throws. */
export function topicEntryCheck(days: ReadonlyMap<string, DayReview>, s: DaySendableCheck | undefined, excluded: (day: string) => boolean): (e: TimelineEntry) => Promise<string[] | null> {
  const refs = new Map<string, Promise<string[] | null>>();
  return (e) => {
    if (e.deleted || e.itemGone || excluded(e.date) || e.origin?.startsWith("drive:")) return Promise.resolve(null);
    const r = e.itemRef;
    if (!r) {
      if (!s) return Promise.resolve([]);
      return (async () => ((s.held && (await s.held(e.sources))) ? null : s.projects(e.date, e.sources)))().catch(() => null);
    }
    const key = `${r.date}#${r.itemId}`;
    let hit = refs.get(key);
    if (!hit) {
      hit = (async () => {
        if (!s || excluded(r.date)) return null;
        const item = days.get(r.date)?.items.find((i) => i.id === r.itemId);
        if (!item || !(await s.item(r.date, item))) return null;
        return s.projects(r.date, item.sources);
      })().catch(() => null);
      refs.set(key, hit);
    }
    return hit;
  };
}
/** show_wiki_page: entries sent at most, and entries checked at most to find them (stopping only sends less) */
export const PAGE_MAX_ENTRIES = 8;
export const PAGE_CHECKED_MAX = 30;
/** 68 (S1): a topic page as the model may get it — resolved (each pointed entry shows its item's CURRENT words, never the
 * snapshot), then the newest entries that pass `topicEntryCheck`, filtered before the 8 are taken. `page` is the resolved,
 * UNFILTERED copy (the screen: the author's own data). Not for 「关于我」. */
export async function pageEntriesForModel(pg: WikiPage, readableDays: DayReview[], sendable?: DaySendableCheck): Promise<{ page: WikiPage; entries: TimelineEntry[]; projects: string[] }> {
  const page = resolvePage(pg, dayIndex(readableDays));
  await sendable?.ready?.(); // the excluded days are read before anything is judged
  const days = new Map(readableDays.filter((d) => d.status !== "draft").map((d) => [d.date, d] as const));
  const check = topicEntryCheck(days, sendable, (d) => !!sendable?.excluded(d));
  const entries: TimelineEntry[] = [];
  const projects = new Set<string>();
  let checked = 0;
  for (const e of page.timeline) {
    if (e.deleted) continue;
    if (entries.length >= PAGE_MAX_ENTRIES || checked >= PAGE_CHECKED_MAX) break;
    checked++;
    const p = await check(e);
    if (!p) continue;
    entries.push(e);
    for (const x of p) projects.add(x);
  }
  return { page, entries, projects: [...projects] };
}

type DaySearch = ReturnType<typeof daySearch>;
/** 61 step 1: one search's view of the daily pages — what `opts.sendable` lets through, and the shared text budget. */
function daySearch(days: ReadonlyMap<string, DayReview>, opts: SearchOptions) {
  const s = opts.sendable;
  const excluded = (d: string) => !!opts.excludeDays?.has(d) || !!s?.excluded(d);
  let left = DAY_TEXT_MAX_CHARS;
  const entry = topicEntryCheck(days, s, excluded);
  /** a day's result: its items (and Q/A) that may be sent — for a dated day the ones with the query's words first, then
   * the rest; found by words, only the ones with a word. null when nothing may be sent. */
  const day = async (d: DayReview | undefined, words: string[], byWords: boolean): Promise<SearchHit | null> => {
    if (!d || !s || excluded(d.date) || left <= 0) return null;
    const found = (t: string) => words.filter((w) => t.toLowerCase().includes(w));
    const items: SearchItem[] = [];
    const projects = new Set<string>();
    const take = (text: string, term: string | undefined) => {
      const t = around(text, term);
      if (t.length > left) { left = 0; return undefined; }
      left -= t.length;
      return t;
    };
    const ranked = d.items.map((it, i) => ({ it, i, n: found(it.text).length })).filter((x) => !byWords || x.n > 0).sort((a, b) => b.n - a.n || a.i - b.i);
    let n = 0;
    for (const { it } of ranked) {
      if (n >= DAY_MAX_ITEMS || left <= 0) break;
      if (!(await s.item(d.date, it))) continue;
      const text = take(it.text, found(it.text)[0]);
      if (text === undefined) break;
      items.push({ ref: `${d.date}#${it.id}`, kind: it.kind, text, ...(it.kind === "felt" && it.verbatim === false ? { note: NOT_VERBATIM } : {}) });
      for (const p of await s.projects(d.date, it.sources)) projects.add(p);
      n++;
    }
    // Q/A (§3 #3): the author's answer; its question only when the question's sources all pass
    const qs = normaliseQuestions(d);
    let qa = 0;
    for (const a of d.answers) {
      if (qa >= DAY_MAX_QA || left <= 0) break;
      if (!a.answer?.trim() || (byWords && !found(`${a.question}\n${a.answer}`).length)) continue;
      const id = a.questionId ?? questionId(d.date, a.question);
      const row = qs.find((x) => x.id === id);
      const qOk = !!row && (await s.question(d.date, row));
      const aOk = await s.answer(d.date, a);
      // post-review S3-a: the question's words are the row that was checked, never the copy kept on the answer
      const t = qaText(qOk ? row!.text.trim() : "", qOk, a.answer.trim(), aOk);
      if (!t) continue;
      const w = found(t);
      if (byWords && !w.length) continue; // matched on what may be sent, never on what may not
      const text = take(t, w[0]);
      if (text === undefined) break;
      items.push({ ref: `${d.date}#${id}`, kind: "qa", text });
      if (qOk) for (const p of await s.projects(d.date, row!.sources)) projects.add(p);
      // post-review S3-d: the answer's own sources found on this day join `read` too (sources on other days are not looked up)
      if (aOk) for (const p of await s.projects(d.date, a.sources)) projects.add(p);
      qa++;
    }
    if (!items.length) return null;
    return { slug: `day:${d.date}`, title: `${d.date} 的一天`, snippet: items.map((x) => x.text).join("\n"), items, ...(projects.size ? { projects: [...projects] } : {}) };
  };
  return { excluded, entry, day, left: () => left };
}

export interface WikiStore {
  /** STRICT (writers): a broken page throws BrokenPage. */
  listPages(): Promise<WikiPage[]>;
  /** Readers (turn prompt, search, stories, merge candidates, nightly read, /wiki): broken pages skipped. */
  listReadablePages(): Promise<WikiPage[]>;
  /** 30 §2.2: readable pages with pointed entries / beats showing their daily item's current words — for readers only. */
  resolvedReadablePages(): Promise<WikiPage[]>;
  /** Scans the directory itself (several store instances exist): every unreadable page / about / day file. */
  listBroken(): Promise<BrokenFile[]>;
  readableAbout(): Promise<AboutItem[]>;
  listReadableDays(): Promise<DayReview[]>;
  getPage(slug: string): Promise<WikiPage | null>;
  /** Pipeline write: merges into an existing page, PRESERVING every author edit/deletion. */
  upsertPage(input: PageInput, why: string): Promise<WikiPage>;
  /** Remove everything a pipeline run wrote that the author hasn't touched (undo / re-run). */
  retractOrigin(origin: string): Promise<{ entries: number; pages: string[]; skipped: string[] }>;
  isTombstoned(slug: string): Promise<boolean>;
  removeDay(date: string): Promise<DayRemoval>;
  /** 32 §2: same-page questions, merges, redirects */
  listSame(): Promise<SameFile>;
  redirectOf(slug: string): Promise<string | null>;
  askSame(day: string, origin: string, hints: { a: string; b: string }[], maxQuestions: number, pick: (pages: WikiPage[], hints: { a: string; b: string }[], blocked: Set<string>) => { a: string; b: string; why: string[] }[]): Promise<Question | null>;
  answerSame(date: string, qid: string, choice: "a" | "b" | "no"): Promise<{ into?: string }>;
  undoMerge(id: string, today: string): Promise<WikiPage>;
  /** Pipeline: create a story or add beats (dedup by item; removed/not-related never re-added). */
  upsertStory(input: { slug?: string; title: string; goal: string; summary?: string; summarySources?: string[]; beats: Omit<Beat, "id" | "provenance">[]; origin: string; rewrite?: boolean }, why: string): Promise<WikiPage>;
  /** After a day is (re)written or removed: re-point that day's beats to its current items, or mark them orphaned. */
  reconcileBeats(date: string, items: { id: string; text: string; sources: string[] }[]): Promise<{ touched: number; skipped: string[] }>;
  storyAction(slug: string, a: { op: "confirm" | "remove"; beatId: string } | { op: "done" | "reopen" | "keep-open" } | { op: "merge"; into: string } | { op: "split"; beatIds: string[]; title: string }): Promise<WikiPage>;
  /** 30 §2.3: put a close proposal on an active story — refused (null) while one is open or the story is done. */
  proposeClose(slug: string, p: CloseProposal): Promise<WikiPage | null>;
  /** 30 §5.2: mark / clear stale; staleGone marks every page or story pointing at a daily item that no longer exists. */
  markStale(slug: string, code: StaleCode): Promise<void>;
  clearStale(slugs: string[]): Promise<void>;
  staleGone(): Promise<string[]>;
  /** 30 §5.4: the author answers a close question — accept puts the story away now, otherwise it stays (cooldown). */
  answerClose(date: string, questionId: string, accept: boolean): Promise<WikiPage>;
  /** ui plan U1/U3: ONE way to put a story away (or keep it) — answers its open close question, if any, at the same time */
  closeStory(slug: string, accept: boolean, today: string): Promise<WikiPage>;
  /** an open 等我处理 that looks done: ask (false when already asked, or "not yet" within 30 days), and the answer */
  askPendingDone(slug: string, pendingId: string, date: string, origin: string, item?: { date: string; itemId: string }): Promise<boolean>;
  answerPendingDone(date: string, questionId: string, accept: boolean): Promise<WikiPage>;
  resolveConflict(slug: string, conflictId: string, choice: "keep" | "take" | { text: string }): Promise<WikiPage>;
  openQuestions(today: string): Promise<(Question & { answered: boolean })[]>;
  /** Author edits (provenance → confirmed). Omitted fields are untouched. */
  editPage(slug: string, edit: { title?: string; summary?: string; goal?: string; entryId?: string; entryText?: string }): Promise<WikiPage>;
  /** S6: the author closes (done / dismissed) or reopens an 等我处理 item. */
  pendingAction(slug: string, pendingId: string, op: "done" | "dismiss" | "reopen" | "notyet"): Promise<WikiPage>;
  /** S6: the author opened the card — 「最近变化」 counts from here. Not an edit (no updated_at, no authorTouched). */
  markSeen(slug: string, at?: string): Promise<WikiPage>;
  /** Author vouches for a model-written summary/entry without changing it. */
  confirm(slug: string, target: "summary" | "goal" | { entryId: string }): Promise<WikiPage>;
  deleteEntry(slug: string, entryId: string): Promise<WikiPage>;
  restoreEntry(slug: string, entryId: string): Promise<WikiPage>;
  deletePage(slug: string): Promise<void>;
  restorePage(slug: string): Promise<WikiPage | null>;
  /** 57 §8.2: with `today` (the author's local day), date words also find that day's page and entries dated that day.
   * 61 step 1: daily items are found by words too — only what `sendable` lets through (none without it). */
  search(q: string, opts?: SearchOptions): Promise<SearchHit[]>;
  listAbout(): Promise<AboutItem[]>;
  proposeAbout(kind: AboutKind, text: string, source?: string): Promise<AboutItem>;
  addAbout(kind: AboutKind, text: string): Promise<AboutItem>;
  confirmAbout(id: string): Promise<AboutItem>;
  editAbout(id: string, text: string): Promise<AboutItem>;
  forgetAbout(id: string): Promise<AboutItem | null>;
  restoreAbout(item: AboutItem): Promise<void>;
  saveDay(d: DayReview): Promise<void>;
  getDay(date: string): Promise<DayReview | null>;
  answerDay(date: string, question: string, answer: string): Promise<DayReview>;
  /** 33 §1: mark open questions as looking answered by a later day's item (code-checked marks from planMerge), and the
   * author's 「其实没有」 */
  markAnswered(marks: { date: string; questionId: string; item: { date: string; itemId: string }; kind?: "moot" }[], origin: string): Promise<number>;
  markFolded(folds: { date: string; questionId: string; into: string }[], into: string, origin: string): Promise<number>;
  dismissAnswered(date: string, questionId: string): Promise<DayReview>;
  listDays(): Promise<DayReview[]>;
  exportMarkdown(): Promise<string>;
}

const now = () => new Date().toISOString();
const shortHash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 10);
/** 32 §2: the page types that can be merged as "the same thing" (stories have their own merge) */
export const SAME_PAGE_TYPES = new Set<PageType>(["project", "topic", "concept"]);
function addDaysLocal(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("sv-SE");
}
const daysBetweenLocal = (a: string, b: string) => Math.round((new Date(`${b}T12:00:00`).getTime() - new Date(`${a}T12:00:00`).getTime()) / 86_400_000);

/** URL/file-safe slug that keeps CJK titles readable ("英语口语" stays "英语口语"). */
export function slugify(title: string): string {
  const s = title
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return s || "page-" + shortHash(title);
}

export const normText = (t: string) => t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

/** Stable entry id: date + sources + normalised TEXT — two facts citing the same traces on the
 * same day stay two entries (review M1). Seed entries keep their legacy ids (see upsertPage). */
export function entryId(date: string, sources: string[], text: string): string {
  return "e_" + shortHash(date + "|" + [...sources].sort().join(",") + "|" + normText(text));
}
export const pendingId = (slug: string, text: string) => "p_" + shortHash(slug + "|" + normText(text));
const similar = (a: string, b: string) => { const x = normText(a), y = normText(b); return x === y || x.includes(y) || y.includes(x); };
const legacyEntryId = (date: string, sources: string[], text: string) => "e_" + shortHash(date + "|" + (sources.length ? [...sources].sort().join(",") : text));

/** Would `e` re-state an entry the author deleted? Same day, overlapping sources, similar text. */
function resurrects(e: { date: string; sources: string[]; text: string }, dead: TimelineEntry): boolean {
  if (dead.date !== e.date || !e.sources.some((s) => dead.sources.includes(s))) return false;
  const a = normText(e.text), b = normText(dead.text);
  return a === b || a.includes(b) || b.includes(a) || [...e.sources].sort().join() === [...dead.sources].sort().join();
}

export class JsonWikiStore implements WikiStore {
  constructor(private readonly root: string) {}

  private p(...parts: string[]) {
    return path.join(this.root, ...parts);
  }
  /** merge re-review S3-5: a day file is named by its date and nothing else — "../../x" never becomes a path (the GET
   * /api/wiki/day route read any JSON file under the data folder before; the new answer routes share this path) */
  private dayFile(date: string) {
    if (!DAY_RE.test(date)) throw new Error("not a date (YYYY-MM-DD)");
    return this.p("days", `${date}.json`);
  }
  private readJson<T>(file: string): Promise<T | null> {
    return readJsonStrict<T>(file); // corrupt → throws, so nothing overwrites it
  }
  private writeJson(file: string, data: unknown) {
    return writeJsonAtomic(file, data);
  }
  /** ENOENT → null; read / parse / schema error → BrokenPage (the bytes are never touched). */
  private async readChecked<T>(file: string, kind: BrokenFile["kind"], slug: string, valid: (x: unknown) => boolean): Promise<T | null> {
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (e: any) {
      if (e?.code === "ENOENT") return null;
      throw new BrokenPage([slug], kind, "read");
    }
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      throw new BrokenPage([slug], kind, "parse");
    }
    if (!valid(v)) throw new BrokenPage([slug], kind, "schema");
    return v as T;
  }
  private readPage(slug: string) {
    const s = slugify(slug);
    return this.readChecked<WikiPage>(this.p("pages", `${s}.json`), "page", s, validPage);
  }
  private async pageNames(): Promise<string[]> {
    try {
      return (await fs.readdir(this.p("pages"))).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
    } catch {
      return [];
    }
  }
  /** Re-validate a destination right before a write (under the lock): an unreadable file there → refused. */
  private async assertWritable(slug: string) {
    await this.readChecked(this.p("pages", `${slug}.json`), "page", slug, validPage);
  }
  /** Every write runs under the store's lock — shared with the nightly job (another process). */
  locked<T>(fn: () => Promise<T>): Promise<T> {
    return withFileLock(this.p(".lock"), fn);
  }
  private async audit(action: string, detail: Record<string, unknown>) {
    await fs.mkdir(this.root, { recursive: true });
    await fs.appendFile(this.p("audit.jsonl"), JSON.stringify({ at: now(), action, ...detail }) + "\n");
  }
  private pageFile(slug: string) {
    return this.p("pages", `${slugify(slug)}.json`);
  }
  private async mustPage(slug: string): Promise<WikiPage> {
    const pg = await this.getPage(slug);
    if (!pg) throw new Error(`unknown wiki page: ${slug}`);
    return pg;
  }
  private async savePage(pg: WikiPage, { touch = true } = {}) {
    await this.assertWritable(pg.slug);
    pg.timeline.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    if (touch) pg.updated_at = now();
    await this.writeJson(this.pageFile(pg.slug), pg);
  }

  private async readAllPages(): Promise<{ pages: WikiPage[]; broken: BrokenFile[] }> {
    const names = await this.pageNames();
    const pages: WikiPage[] = [];
    const broken: BrokenFile[] = [];
    await Promise.all(names.map(async (n) => {
      try {
        const pg = await this.readChecked<WikiPage>(this.p("pages", `${n}.json`), "page", n, validPage);
        if (pg) pages.push(pg);
      } catch (e) {
        if (e instanceof BrokenPage) broken.push({ kind: "page", slug: n, why: e.why });
        else throw e;
      }
    }));
    pages.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    broken.sort((a, b) => a.slug.localeCompare(b.slug));
    return { pages, broken };
  }
  async listPages(): Promise<WikiPage[]> {
    const { pages, broken } = await this.readAllPages();
    if (broken.length) throw new BrokenPage(broken.map((b) => b.slug));
    return pages;
  }
  async listReadablePages(): Promise<WikiPage[]> {
    return (await this.readAllPages()).pages;
  }
  async listBroken(): Promise<BrokenFile[]> {
    const out = (await this.readAllPages()).broken;
    try { await this.listAbout(); } catch (e) { if (e instanceof BrokenPage) out.push({ kind: "about", slug: "about", why: e.why }); else throw e; }
    out.push(...(await this.readAllDays()).broken);
    return out;
  }

  /** STRICT: a broken page throws BrokenPage (a reader shows the hint; a writer is refused). */
  getPage(slug: string) {
    return this.readPage(slug);
  }

  upsertStory(input: { slug?: string; title: string; goal: string; summary?: string; summarySources?: string[]; beats: Omit<Beat, "id" | "provenance">[]; origin: string; rewrite?: boolean }, why: string): Promise<WikiPage> {
    return this.locked(async () => {
      const slug = slugify(input.slug ?? input.title);
      const existing = await this.getPage(slug);
      if (!existing && (await this.isTombstoned(slug))) throw new TombstoneError(slug);
      if (existing && existing.type !== "story") throw new NotAStory(slug);
      const t = now();
      const pg: WikiPage = existing ?? {
        slug, title: input.title, type: "story", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [],
        created_at: t, updated_at: t, createdBy: input.origin, goal: input.goal, status: "active", beats: [],
      };
      pg.beats ??= [];
      let added = 0;
      for (const b of input.beats) {
        if (pg.beats.some((x) => x.itemId === b.itemId) || pg.notRelated?.includes(beatKey(b.sources))) continue;
        if (pg.beats.some((x) => x.deleted && x.date === b.date && b.sources.some((s) => x.sources.includes(s)))) continue;
        pg.beats.push({ ...b, id: "b_" + shortHash(slug + "|" + b.itemId), provenance: "inferred" });
        added++;
      }
      pg.beats.sort((a, b) => a.date.localeCompare(b.date));
      if (input.summary !== undefined && (added || input.rewrite)) { // rewrite: a stale story's summary (30 §5.2)
        if (pg.summaryUserEdited) {
          const id = conflictIdFor("summary", input.summary);
          if (!(pg.conflicts ??= []).some((c) => c.id === id))
            pg.conflicts.push({ id, target: "summary", was: pg.summary, now: input.summary, sources: input.summarySources ?? [], date: input.beats[input.beats.length - 1]?.date ?? "", origin: input.origin, status: "open" });
        } else {
          if (pg.summary) pg.summaryHistory = [{ text: pg.summary, sources: pg.summarySources, provenance: pg.summaryProvenance, ...(pg.summaryOrigin ? { origin: pg.summaryOrigin } : {}), ...(pg.summaryAt ? { at: pg.summaryAt } : {}) }, ...(pg.summaryHistory ?? [])].slice(0, 5);
          pg.summary = input.summary;
          pg.summarySources = input.summarySources ?? [];
          pg.summaryProvenance = "inferred";
          pg.summaryOrigin = input.origin;
        }
      }
      await this.savePage(pg);
      await this.audit(existing ? "story.update" : "story.create", { slug, why, beatsAdded: added, origin: input.origin });
      return pg;
    });
  }

  reconcileBeats(date: string, items: { id: string; text: string; sources: string[] }[]): Promise<{ touched: number; skipped: string[] }> {
    return this.locked(async () => {
      let touched = 0;
      const all = await this.readAllPages();
      for (const pg of all.pages) {
        if (pg.type !== "story" || !pg.beats?.some((b) => b.date === date)) continue;
        let changed = false;
        for (const b of pg.beats.filter((x) => x.date === date)) {
          if (items.some((i) => i.id === b.itemId)) {
            if (b.orphaned) (b.orphaned = false), (changed = true);
            continue;
          }
          // D1 (30 §1.1): re-point only to the ONE item sharing a source — two candidates ("decided to apply" and "got the
          // rejection" from one session) would be a guess; and a beat the author confirmed or edited is never re-pointed
          const cands = items.filter((i) => i.sources.some((s) => b.sources.includes(s)));
          const match = cands.length === 1 && b.provenance !== "confirmed" && !b.userEdited ? cands[0]! : null;
          if (match) {
            b.itemId = match.id;
            b.text = match.text;
            b.sources = match.sources;
            b.orphaned = false;
          } else b.orphaned = true;
          changed = true;
          touched++;
        }
        if (changed) await this.savePage(pg);
      }
      return { touched, skipped: all.broken.map((b) => b.slug) };
    });
  }

  storyAction(slug: string, a: { op: "confirm" | "remove"; beatId: string } | { op: "done" | "reopen" | "keep-open" } | { op: "merge"; into: string } | { op: "split"; beatIds: string[]; title: string }): Promise<WikiPage> {
    return this.locked(async () => {
      const pg = await this.mustPage(slug);
      if (pg.type !== "story") throw new Error(`"${slug}" is not a story`);
      pg.beats ??= [];
      pg.authorTouched = true;
      if (a.op === "confirm" || a.op === "remove") {
        const b = pg.beats.find((x) => x.id === a.beatId);
        if (!b) throw new Error(`unknown beat: ${a.beatId}`);
        if (a.op === "confirm") (b.provenance = "confirmed"), (b.deleted = false);
        else {
          b.deleted = true;
          (pg.notRelated ??= []).push(beatKey(b.sources));
          pg.stale = staleMark("step-removed"); // 30 §5.2
        }
      } else if (a.op === "done" || a.op === "reopen" || a.op === "keep-open") {
        // 30 §2.3: answering a close proposal — done accepts it; keep-open dismisses it (cooldown, weeklyPatterns.ts)
        if (a.op !== "keep-open") pg.status = a.op === "done" ? "done" : "active";
        if (pg.closeProposal?.status === "open" && a.op !== "reopen") Object.assign(pg.closeProposal, { status: a.op === "done" ? "accepted" : "dismissed", closedAt: new Date().toLocaleDateString("sv-SE") });
      }
      else if (a.op === "merge") {
        const into = await this.mustPage(a.into);
        if (into.type !== "story" || into.slug === pg.slug) throw new Error("merge target must be another story");
        into.beats ??= [];
        for (const b of pg.beats) if (!into.beats.some((x) => x.itemId === b.itemId)) into.beats.push({ ...b, id: "b_" + shortHash(into.slug + "|" + b.itemId) });
        into.beats.sort((x, y) => x.date.localeCompare(y.date));
        into.notRelated = [...new Set([...(into.notRelated ?? []), ...(pg.notRelated ?? [])])];
        into.authorTouched = true;
        into.stale = staleMark("merged"); // 30 §5.2
        await this.savePage(into);
        await fs.rm(this.pageFile(pg.slug), { force: true }); // merged away — not a tombstone
        await this.audit("story.merge", { from: pg.slug, into: into.slug });
        return into;
      } else {
        const sp = a as { op: "split"; beatIds: string[]; title: string };
        const moving = pg.beats.filter((b) => sp.beatIds.includes(b.id));
        if (!moving.length || !sp.title.trim()) throw new Error("split needs beats and a title");
        const ns = slugify(sp.title);
        if (await this.getPage(ns)) throw new Error(`a page "${ns}" already exists`);
        const t = now();
        await this.savePage({ slug: ns, title: sp.title.trim(), type: "story", summary: "", summaryProvenance: "confirmed", summarySources: [], timeline: [], links: [], created_at: t, updated_at: t,
          goal: sp.title.trim(), status: "active", authorTouched: true, beats: moving.map((b) => ({ ...b, id: "b_" + shortHash(ns + "|" + b.itemId), provenance: "confirmed" as const })) });
        pg.beats = pg.beats.filter((b) => !sp.beatIds.includes(b.id));
        (pg.notRelated ??= []).push(...moving.map((b) => beatKey(b.sources)));
        pg.stale = staleMark("split"); // 30 §5.2
      }
      await this.savePage(pg);
      await this.audit("story." + a.op, { slug });
      return pg;
    });
  }

  proposeClose(slug: string, p: CloseProposal): Promise<WikiPage | null> {
    return this.locked(async () => {
      const pg = await this.getPage(slug);
      if (!pg || pg.type !== "story" || pg.status === "done" || pg.closeProposal?.status === "open") return null;
      if (pg.closeProposal) pg.closeHistory = [pg.closeProposal, ...(pg.closeHistory ?? [])].slice(0, 10);
      const live = (pg.beats ?? []).filter((b) => !b.deleted);
      const cited = live.filter((b) => p.items.includes(b.itemId));
      pg.closeProposal = { ...p, status: "open", sources: [...new Set((cited.length ? cited : live).flatMap((b) => b.sources))] };
      await this.savePage(pg);
      await this.audit("story.closeProposal", { slug, kind: p.kind, origin: p.origin });
      return pg;
    });
  }

  markStale(slug: string, code: StaleCode) {
    return this.locked(() => this._markStale(slug, code));
  }
  private async _markStale(slug: string, code: StaleCode) {
    const pg = await this.getPage(slug).catch(() => null);
    if (!pg) return;
    pg.stale = staleMark(code);
    await this.savePage(pg);
  }
  clearStale(slugs: string[]) {
    return this.locked(async () => {
      for (const slug of slugs) {
        const pg = await this.getPage(slug).catch(() => null);
        if (!pg?.stale) continue;
        delete pg.stale;
        await this.savePage(pg);
      }
    });
  }
  /** 30 §5.2: pages and stories still pointing at a daily item that is gone (a night undone or re-reviewed differently). */
  staleGone(): Promise<string[]> {
    return this.locked(async () => {
      const idx = dayIndex(await this.listReadableDays());
      const out: string[] = [];
      for (const pg of await this.listReadablePages()) {
        const gone = [...pg.timeline.filter((e) => !e.deleted && e.itemRef && idx(e.itemRef.date, e.itemRef.itemId) === undefined).map((e) => `${e.itemRef!.date}|${e.itemRef!.itemId}`),
          ...(pg.beats ?? []).filter((b) => !b.deleted && idx(b.date, b.itemId) === undefined).map((b) => `${b.date}|${b.itemId}`)];
        const seen = new Set(pg.goneSeen ?? []);
        // merge review S3-3: an item that came back leaves goneSeen — if it goes again, that is a new reason
        const still = [...seen].filter((k) => gone.includes(k));
        if (still.length !== seen.size) {
          if (still.length) pg.goneSeen = still; else delete pg.goneSeen;
          await this.savePage(pg);
        }
        if (pg.stale) continue;
        if (!gone.some((k) => !seen.has(k))) continue; // nothing gone, or only what was already offered for a rewrite
        pg.stale = staleMark("record-gone");
        pg.goneSeen = [...new Set(gone)];
        await this.savePage(pg);
        out.push(pg.slug);
      }
      return out;
    });
  }
  askPendingDone(slug: string, pid: string, date: string, origin: string, item?: { date: string; itemId: string }): Promise<boolean> {
    return this.locked(async () => {
      const pg = await this.getPage(slug);
      const q = pg?.pending?.find((x) => x.id === pid);
      if (!pg || !q || q.status !== "open" || q.doneAsk?.status === "open") return false;
      if (q.doneAsk?.status === "dismissed" && (new Date(`${date}T12:00:00`).getTime() - new Date(`${q.doneAsk.at}T12:00:00`).getTime()) / 86_400_000 < 30) return false;
      q.doneAsk = { at: date, origin, status: "open", ...(item ? { item } : {}) };
      await this.savePage(pg);
      return true;
    });
  }
  answerPendingDone(date: string, qid: string, accept: boolean): Promise<WikiPage> {
    return this.locked(async () => {
      const d = await this.getDay(date);
      const q = d && normaliseQuestions(d).find((x) => x.id === qid);
      if (!q || q.kind !== "pending" || !q.slug || !q.pendingId) throw new Error(`no pending question ${qid} on ${date}`);
      await this._answerDay(date, qid, accept ? "已完成" : "还没有");
      const pg = await this.mustPage(q.slug);
      const item = pg.pending?.find((x) => x.id === q.pendingId);
      if (!item) throw new Error(`unknown pending: ${q.pendingId}`);
      if (accept) {
        Object.assign(item, { status: "done", closedAt: now() });
        delete item.doneAsk;
      } else item.doneAsk = { at: date, origin: item.doneAsk?.origin ?? "author", status: "dismissed" }; // 30-day quiet
      pg.authorTouched = true;
      await this.savePage(pg);
      return pg;
    });
  }
  closeStory(slug: string, accept: boolean, today: string): Promise<WikiPage> {
    return this.locked(async () => {
      for (const d of await this.listReadableDays()) {
        const done = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
        for (const q of normaliseQuestions(d))
          if (q.kind === "close" && q.slug === slug && !done.has(q.id) && !(q.expiresAt && q.expiresAt < today)) await this._answerDay(d.date, q.id, accept ? "收起" : "先不收");
      }
      return this.storyAction(slug, { op: accept ? "done" : "keep-open" });
    });
  }
  answerClose(date: string, qid: string, accept: boolean): Promise<WikiPage> {
    return this.locked(async () => {
      const d = await this.getDay(date);
      const q = d && normaliseQuestions(d).find((x) => x.id === qid);
      if (!q || q.kind !== "close" || !q.slug) throw new Error(`no close question ${qid} on ${date}`);
      await this._answerDay(date, qid, accept ? "收起" : "先不收");
      return this.storyAction(q.slug, { op: accept ? "done" : "keep-open" });
    });
  }

  // ---- 32 §2: pages that may be the same thing — asked, merged only on the author's "yes", undoable for 7 days

  private async readSame(): Promise<SameFile> {
    const f = await this.readJson<SameFile>(this.p("same.json"));
    // review S2-5: a prototype-free map — a page named "constructor" is just a key
    return { pairs: f?.pairs ?? [], redirects: Object.assign(Object.create(null) as Record<string, string>, f?.redirects ?? {}) };
  }
  async listSame(): Promise<SameFile> {
    return this.readSame();
  }
  /** where an old (merged-away) slug lives now; null when it was never merged */
  async redirectOf(slug: string): Promise<string | null> {
    const { redirects } = await this.readSame();
    let s = slugify(slug), hops = 0;
    while (Object.hasOwn(redirects, s) && hops++ < 10) s = redirects[s]!;
    return s === slugify(slug) ? null : s;
  }
  /** 32 §2: after a night's writes, ask about at most ONE likely-duplicate pair — when the night has room for a question
   * (≤ maxQuestions on the day page) and no earlier same-question is still waiting. Returns the question asked, or null. */
  askSame(day: string, origin: string, hints: { a: string; b: string }[], maxQuestions: number, pick: (pages: WikiPage[], hints: { a: string; b: string }[], blocked: Set<string>) => { a: string; b: string; why: string[] }[]): Promise<Question | null> {
    return this.locked(async () => {
      const d = await this.getDay(day);
      if (!d || normaliseQuestions(d).length >= maxQuestions) return null;
      const same = await this.readSame();
      const live = (x: SamePair) => x.status === "open" && !!x.expiresAt && x.expiresAt >= day;
      if (same.pairs.some(live)) return null;
      const pages = (await this.readAllPages()).pages;
      // review S2-2: a purge replaces a slug in a pair by its hash — map it back to the live page, so 「不是」 still holds
      const unhash = new Map(pages.map((p) => [PURGED_SLUG(p.slug), p.slug]));
      const back = (s: string) => unhash.get(s) ?? s;
      const blocked = new Set(same.pairs.filter((x) => x.status !== "open" || live(x)).map((x) => [back(x.a), back(x.b)].sort().join("|")));
      const c = pick(pages, hints, blocked)[0];
      if (!c) return null;
      const A = pages.find((p) => p.slug === c.a)!, B = pages.find((p) => p.slug === c.b)!;
      const qid = questionId(day, `same:${c.a}:${c.b}`);
      const srcs = (p: WikiPage) => [...p.timeline.filter((e) => !e.deleted).flatMap((e) => e.sources), ...p.summarySources, ...(p.goalSources ?? [])];
      const q: Question = { id: qid, date: day, kind: "same", slug: c.a, other: c.b, text: `「${A.title}」和「${B.title}」是不是同一件事？`, expiresAt: addDaysLocal(day, 7),
        sources: [...new Set([...srcs(A), ...srcs(B)])] }; // the answer carries them (memory off / read-only → not sent)
      d.questions = [...normaliseQuestions(d), q];
      await this.writeJson(this.dayFile(day), d);
      same.pairs = same.pairs.filter((x) => !(x.status === "open" && [x.a, x.b].sort().join("|") === [c.a, c.b].sort().join("|")));
      same.pairs.push({ a: c.a, b: c.b, status: "open", why: c.why, date: day, expiresAt: q.expiresAt, origin, questionId: qid });
      await this.writeJson(this.p("same.json"), same);
      await this.audit("same.ask", { a: c.a, b: c.b, why: c.why, origin });
      return q;
    });
  }
  /** 32 §2: the author's answer — "a" / "b": merge into that page (its name stays); "no": never asked about again */
  answerSame(date: string, qid: string, choice: "a" | "b" | "no"): Promise<{ into?: string }> {
    return this.locked(async () => {
      const d = await this.getDay(date);
      const q = d && normaliseQuestions(d).find((x) => x.id === qid);
      if (!q || q.kind !== "same" || !q.slug || !q.other) throw new Error(`no same-page question ${qid} on ${date}`);
      if (d!.answers.some((a) => a.questionId === qid)) throw new Error("already answered");
      const same = await this.readSame();
      const key = [q.slug, q.other].sort().join("|");
      const pair = same.pairs.find((x) => [x.a, x.b].sort().join("|") === key && x.questionId === qid) ?? same.pairs.find((x) => [x.a, x.b].sort().join("|") === key && x.status === "open");
      if (choice === "no") {
        await this._answerDay(date, qid, "不是同一件事");
        if (pair) pair.status = "no"; else same.pairs.push({ a: q.slug, b: q.other, status: "no", why: [], date, questionId: qid });
        await this.writeJson(this.p("same.json"), same);
        await this.audit("same.no", { a: q.slug, b: q.other });
        return {};
      }
      const [into, from] = choice === "a" ? [q.slug, q.other] : [q.other, q.slug];
      const intoPg = await this.mustPage(into);
      const fromPg = await this.mustPage(from); // review S3-6: check the merge can happen BEFORE the answer is recorded
      if (fromPg.slug === intoPg.slug || !SAME_PAGE_TYPES.has(fromPg.type) || !SAME_PAGE_TYPES.has(intoPg.type)) throw new Error("merge needs two different pages (project / topic / concept)");
      await this._answerDay(date, qid, `合成一页，叫「${intoPg.title}」`);
      const rec = await this._mergePages(from, into, date);
      const after = await this.readSame(); // _mergePages wrote redirects
      const p2 = after.pairs.find((x) => [x.a, x.b].sort().join("|") === key && (x.questionId === qid || x.status === "open"));
      if (p2) Object.assign(p2, { status: "merged", mergeId: rec.id }); else after.pairs.push({ a: q.slug, b: q.other, status: "merged", why: [], date, questionId: qid, mergeId: rec.id });
      await this.writeJson(this.p("same.json"), after);
      return { into };
    });
  }
  /** Fold `from` into `into`. The author's words win; every entry keeps its own sources (withholding is still judged per
   * entry); the old slug redirects; links and questions pointing at `from` follow; both pages are kept as they were in
   * wiki/merged/<id>.json for undo. */
  private async _mergePages(fromSlug: string, intoSlug: string, date: string): Promise<MergeRecord> {
    const from = await this.mustPage(fromSlug), into = await this.mustPage(intoSlug);
    if (from.slug === into.slug || !SAME_PAGE_TYPES.has(from.type) || !SAME_PAGE_TYPES.has(into.type)) throw new Error("merge needs two different pages (project / topic / concept)");
    const id = "m_" + shortHash(from.slug + "|" + into.slug + "|" + now());
    const rec: MergeRecord = { id, at: now(), date: new Date().toLocaleDateString("sv-SE") /* review S2-4: the merge's day */, replaced: [], from: structuredClone(from), into: structuredClone(into), intoAfter: { summary: "" }, moved: { timeline: [], related: [], pending: [], conflicts: [], links: [] }, linkEdits: [], questionEdits: [], redirectEdits: [], aliasesAdded: [] };
    // review S2-3: the author's TEXT is an edited or confirmed entry that is still there — a deleted one is not text
    const authorText = (e: TimelineEntry) => !e.deleted && (!!e.userEdited || e.provenance === "confirmed");
    const refKey = (r?: { date: string; itemId: string }) => (r ? `${r.date}|${r.itemId}` : "");
    // timeline: one entry per fact (same id, or the same daily item); the author's version wins
    for (const e of from.timeline) {
      // the same fact: same id, the same daily item, or (older entries without a pointer) the same day and the same records
      const i = into.timeline.findIndex((x) => x.id === e.id || (!!e.itemRef && refKey(x.itemRef) === refKey(e.itemRef)) || (!e.itemRef && !x.itemRef && x.date === e.date && !!e.sources.length && beatKey(x.sources) === beatKey(e.sources)));
      if (i < 0) { into.timeline.push(e); rec.moved.timeline.push(e.id); continue; }
      const x = into.timeline[i]!;
      if (e.deleted) continue; // a deletion on `from` never takes away what `into` still shows
      if (x.deleted) continue; // re-review S3: the author deleted it on `into` — it stays deleted (the author's edit wins)
      const replace = () => { into.timeline[i] = e; rec.moved.timeline.push(e.id); rec.replaced!.push(x.id); }; // undo puts x back
      if (authorText(e) && authorText(x)) {
        if (normText(e.text) === normText(x.text)) continue;
        // both are the author's words, different: both kept — the other one as a conflict on this entry
        const cid = conflictIdFor(x.id, e.text);
        if (!(into.conflicts ??= []).some((c) => c.id === cid)) { into.conflicts.push({ id: cid, target: x.id, was: x.text, now: e.text, sources: e.sources, date, status: "open" }); rec.moved.conflicts.push(cid); }
      } else if (authorText(e)) replace();
    }
    const inTimeline = new Set(into.timeline.map((e) => refKey(e.itemRef)).filter(Boolean));
    for (const r of from.related ?? []) {
      const k = refKey(r);
      if (inTimeline.has(k) || (into.related ?? []).some((x) => refKey(x) === k)) continue;
      (into.related ??= []).push(r); rec.moved.related.push(k);
    }
    for (const q of from.pending ?? []) {
      const same = (into.pending ?? []).find((x) => x.id === q.id || normText(x.text) === normText(q.text));
      if (same) { if (same.status === "open" && q.status !== "open") Object.assign(same, { status: q.status, ...(q.closedAt ? { closedAt: q.closedAt } : {}) }); continue; }
      (into.pending ??= []).push(q); rec.moved.pending.push(q.id);
    }
    for (const c of from.conflicts ?? []) if (!(into.conflicts ?? []).some((x) => x.id === c.id)) { (into.conflicts ??= []).push(c); rec.moved.conflicts.push(c.id); }
    for (const l of from.links) if (l !== into.slug && l !== from.slug && !into.links.includes(l)) { into.links.push(l); rec.moved.links.push(l); if (from.linkOrigins && Object.hasOwn(from.linkOrigins, l)) (into.linkOrigins ??= {})[l] = from.linkOrigins[l]!; }
    into.links = into.links.filter((l) => l !== from.slug);
    // summary / goal: the author's words win; both the author's → `into` keeps its own, the other becomes a conflict
    const sumOwn = (p: WikiPage) => !!p.summaryUserEdited || p.summaryProvenance === "confirmed";
    if (from.summary && sumOwn(from) && !sumOwn(into)) {
      if (into.summary) into.summaryHistory = [{ text: into.summary, sources: into.summarySources, provenance: into.summaryProvenance, ...(into.summaryOrigin ? { origin: into.summaryOrigin } : {}) }, ...(into.summaryHistory ?? [])].slice(0, 5);
      Object.assign(into, { summary: from.summary, summarySources: from.summarySources, summaryProvenance: from.summaryProvenance, summaryUserEdited: from.summaryUserEdited });
      delete into.summaryOrigin;
      if (from.summaryAt) into.summaryAt = from.summaryAt; // 34 review: the author's summary keeps its own time
      else delete into.summaryAt;
    } else if (from.summary && sumOwn(from) && sumOwn(into) && normText(from.summary) !== normText(into.summary)) {
      const cid = conflictIdFor("summary", from.summary);
      if (!(into.conflicts ??= []).some((c) => c.id === cid)) { into.conflicts.push({ id: cid, target: "summary", was: into.summary, now: from.summary, sources: from.summarySources, date, status: "open" }); rec.moved.conflicts.push(cid); }
    }
    const goalOwn = (p: WikiPage) => !!p.goalUserEdited || p.goalProvenance === "confirmed";
    if (into.type !== "project" && from.goal && goalOwn(from)) { // review S3-7: a topic / concept has no goal — the author's stays, to decide
      const cid = conflictIdFor("summary", `目标：${from.goal}`);
      if (!(into.conflicts ??= []).some((c) => c.id === cid)) { into.conflicts.push({ id: cid, target: "summary", was: into.summary, now: `目标：${from.goal}`, sources: from.goalSources ?? [], date, status: "open" }); rec.moved.conflicts.push(cid); }
    }
    if (into.type === "project" && from.goal) {
      if ((goalOwn(from) && !goalOwn(into)) || !into.goal) Object.assign(into, { goal: from.goal, goalSources: from.goalSources ?? [], goalProvenance: from.goalProvenance ?? "inferred", ...(from.goalUserEdited ? { goalUserEdited: true } : {}) }), delete into.goalOrigin;
      else if (goalOwn(from) && goalOwn(into) && normText(from.goal) !== normText(into.goal ?? "")) {
        const cid = conflictIdFor("summary", `目标：${from.goal}`);
        if (!(into.conflicts ??= []).some((c) => c.id === cid)) { into.conflicts.push({ id: cid, target: "summary", was: into.summary, now: `目标：${from.goal}`, sources: from.goalSources ?? [], date, status: "open" }); rec.moved.conflicts.push(cid); }
      }
    }
    into.goneSeen = [...new Set([...(into.goneSeen ?? []), ...(from.goneSeen ?? [])])];
    if (!into.goneSeen.length) delete into.goneSeen;
    rec.aliasesAdded = [from.title, ...(from.aliases ?? [])].filter((t) => t !== into.title && !(into.aliases ?? []).includes(t));
    if (rec.aliasesAdded.length) into.aliases = [...(into.aliases ?? []), ...rec.aliasesAdded];
    into.merges = [...(into.merges ?? []), { id, from: from.slug, title: from.title, at: rec.at }];
    into.authorTouched = true;
    if (!sumOwn(into)) into.stale = staleMark("merged"); // the next night rewrites the summary from both pages' entries
    rec.intoAfter = { summary: into.summary, ...(into.goal !== undefined ? { goal: into.goal } : {}) };
    // links on other pages (stories included) follow the move
    for (const pg of (await this.readAllPages()).pages) {
      if (pg.slug === from.slug || pg.slug === into.slug || !pg.links.includes(from.slug)) continue;
      const hadInto = pg.links.includes(into.slug);
      pg.links = [...new Set(pg.links.map((l) => (l === from.slug ? into.slug : l)))];
      if (pg.linkOrigins && Object.hasOwn(pg.linkOrigins, from.slug)) { if (!hadInto) pg.linkOrigins[into.slug] = pg.linkOrigins[from.slug]!; delete pg.linkOrigins[from.slug]; }
      rec.linkEdits.push({ slug: pg.slug, hadInto });
      await this.savePage(pg, { touch: false });
    }
    // questions about `from` (等我处理 done?, conflicts…) are answered on `into` now
    for (const d of (await this.readAllDays()).days) {
      let changed = false;
      const qs = normaliseQuestions(d).map((q) => {
        if (q.kind === "same" || (q.slug !== from.slug && q.other !== from.slug)) return q; // a same-question records its pair as asked
        changed = true; rec.questionEdits.push({ date: d.date, id: q.id });
        return { ...q, ...(q.slug === from.slug ? { slug: into.slug } : {}), ...(q.other === from.slug ? { other: into.slug } : {}) };
      });
      if (changed) { d.questions = qs; await this.writeJson(this.dayFile(d.date), d); }
    }
    const same = await this.readSame();
    for (const [k, v] of Object.entries(same.redirects)) if (v === from.slug) { same.redirects[k] = into.slug; rec.redirectEdits.push(k); }
    same.redirects[from.slug] = into.slug;
    await this.writeJson(this.p("merged", `${id}.json`), rec);
    await this.writeJson(this.p("same.json"), same);
    await this.savePage(into);
    await fs.rm(this.pageFile(from.slug), { force: true }); // merged away — kept in merged/, not a tombstone
    await this.audit("page.merge", { from: from.slug, into: into.slug, id });
    return rec;
  }
  /** 32 §2 (coordinator 11-24): undo a merge within 7 days — `from` comes back (with what moved, as it is now), `into`
   * loses what moved and its pre-merge summary / goal when nothing changed them since; the redirect goes. The pair is
   * then never asked about again. */
  undoMerge(id: string, today: string): Promise<WikiPage> {
    return this.locked(async () => {
      if (!/^m_[0-9a-f]{10}$/.test(id)) throw new Error("bad merge id");
      const rec = await this.readJson<MergeRecord>(this.p("merged", `${id}.json`));
      if (!rec) throw new Error("this merge can no longer be undone");
      if (daysBetweenLocal(rec.date, today) > SAME_UNDO_DAYS) throw new Error(`merges can be undone for ${SAME_UNDO_DAYS} days`);
      if (await this.getPage(rec.from.slug)) throw new Error(`a page "${rec.from.slug}" exists again`);
      const into = await this.mustPage(rec.into.slug);
      const from: WikiPage = structuredClone(rec.from);
      const movedT = new Set(rec.moved.timeline);
      // what moved goes back to `from` as it is now (the author may have edited it since)
      for (const e of into.timeline.filter((x) => movedT.has(x.id))) { const i = from.timeline.findIndex((x) => x.id === e.id); if (i >= 0) from.timeline[i] = e; else from.timeline.push(e); }
      into.timeline = into.timeline.filter((e) => !movedT.has(e.id));
      // review S3-8: the entries a moved one replaced (recorded by id), whatever matched them; older records: by daily item
      const replaced = new Set(rec.replaced ?? rec.into.timeline.filter((e) => from.timeline.some((x) => x.itemRef && e.itemRef && x.itemRef.date === e.itemRef.date && x.itemRef.itemId === e.itemRef.itemId && movedT.has(x.id))).map((e) => e.id));
      for (const e of rec.into.timeline) if (replaced.has(e.id) && !into.timeline.some((x) => x.id === e.id)) into.timeline.push(e);
      const movedR = new Set(rec.moved.related);
      into.related = (into.related ?? []).filter((r) => !movedR.has(`${r.date}|${r.itemId}`));
      const movedP = new Set(rec.moved.pending);
      for (const q of (into.pending ?? []).filter((x) => movedP.has(x.id))) { const i = (from.pending ?? []).findIndex((x) => x.id === q.id); if (i >= 0) from.pending![i] = q; }
      into.pending = (into.pending ?? []).filter((q) => !movedP.has(q.id));
      const movedC = new Set(rec.moved.conflicts);
      into.conflicts = (into.conflicts ?? []).filter((c) => !movedC.has(c.id));
      const movedL = new Set(rec.moved.links);
      into.links = into.links.filter((l) => !movedL.has(l));
      if (rec.into.links.includes(rec.from.slug) && !into.links.includes(rec.from.slug)) into.links.push(rec.from.slug);
      if (into.summary === rec.intoAfter.summary && !into.summaryUserEdited === !rec.into.summaryUserEdited)
        Object.assign(into, { summary: rec.into.summary, summarySources: rec.into.summarySources, summaryProvenance: rec.into.summaryProvenance, summaryHistory: rec.into.summaryHistory }), rec.into.summaryOrigin ? (into.summaryOrigin = rec.into.summaryOrigin) : delete into.summaryOrigin,
          rec.into.summaryAt ? (into.summaryAt = rec.into.summaryAt) : delete into.summaryAt; // 34 review: and its time
      if (into.goal === rec.intoAfter.goal) for (const k of ["goal", "goalSources", "goalProvenance", "goalUserEdited", "goalOrigin"] as const) { if (rec.into[k] === undefined) delete into[k]; else (into as any)[k] = rec.into[k]; }
      into.aliases = (into.aliases ?? []).filter((t) => !rec.aliasesAdded.includes(t));
      if (!into.aliases.length) delete into.aliases;
      into.merges = (into.merges ?? []).filter((m) => m.id !== id);
      if (!into.merges.length) delete into.merges;
      into.stale = staleMark("split");
      from.stale = staleMark("split");
      for (const le of rec.linkEdits) {
        const pg = await this.getPage(le.slug).catch(() => null);
        if (!pg) continue;
        if (!pg.links.includes(rec.from.slug)) pg.links.push(rec.from.slug);
        if (!le.hadInto) { pg.links = pg.links.filter((l) => l !== into.slug); if (pg.linkOrigins && Object.hasOwn(pg.linkOrigins, into.slug)) { pg.linkOrigins[rec.from.slug] = pg.linkOrigins[into.slug]!; delete pg.linkOrigins[into.slug]; } }
        await this.savePage(pg, { touch: false });
      }
      for (const qe of rec.questionEdits) {
        const d = await this.getDay(qe.date).catch(() => null);
        if (!d) continue;
        d.questions = normaliseQuestions(d).map((q) => (q.id !== qe.id ? q : { ...q, ...(q.slug === into.slug ? { slug: rec.from.slug } : {}), ...(q.other === into.slug ? { other: rec.from.slug } : {}) }));
        await this.writeJson(this.dayFile(d.date), d);
      }
      const same = await this.readSame();
      delete same.redirects[rec.from.slug];
      for (const k of rec.redirectEdits) if (same.redirects[k] === into.slug) same.redirects[k] = rec.from.slug;
      for (const x of same.pairs) if (x.mergeId === id) x.status = "undone";
      from.authorTouched = true;
      await this.savePage(from);
      await this.savePage(into);
      await this.writeJson(this.p("same.json"), same);
      await fs.rm(this.p("merged", `${id}.json`), { force: true });
      await this.audit("page.merge.undo", { id, from: rec.from.slug, into: into.slug });
      return from;
    });
  }

  async isTombstoned(slug: string): Promise<boolean> {
    return (await this.readJson(this.p("trash", "pages", `${slugify(slug)}.json`))) !== null;
  }

  upsertPage(input: PageInput, why: string): Promise<WikiPage> {
    return this.locked(async () => {
      let slug = slugify(input.slug ?? input.title);
      let existing = await this.getPage(slug);
      if (!existing) { // 32 §2: a merged-away page's name leads to the page it was merged into
        const to = await this.redirectOf(slug);
        const target = to ? await this.getPage(to) : null;
        if (target && target.type !== "story") (slug = target.slug), (existing = target);
      }
      if (!existing && input.origin !== "restore" && (await this.isTombstoned(slug))) throw new TombstoneError(slug);
      const t = now();
      const pg: WikiPage = existing ?? {
        slug,
        title: input.title,
        type: input.type,
        summary: "",
        summaryProvenance: "observed",
        summarySources: [],
        timeline: [],
        links: [],
        created_at: t,
        updated_at: t,
        ...(input.origin ? { createdBy: input.origin } : {}),
      };
      if (input.summary !== undefined && !pg.summaryUserEdited && input.summary !== pg.summary) {
        if (pg.summary) pg.summaryHistory = [{ text: pg.summary, sources: pg.summarySources, provenance: pg.summaryProvenance, ...(pg.summaryOrigin ? { origin: pg.summaryOrigin } : {}), ...(pg.summaryAt ? { at: pg.summaryAt } : {}) }, ...(pg.summaryHistory ?? [])].slice(0, 5);
        pg.summary = input.summary;
        pg.summaryProvenance = input.summaryProvenance ?? "inferred";
        pg.summarySources = input.summarySources ?? [];
        pg.summaryAt = t;
        if (input.origin) pg.summaryOrigin = input.origin;
        else delete pg.summaryOrigin;
      }
      const g = input.goal;
      if (g?.text.trim() && pg.type !== "story" && !pg.goalUserEdited && g.text.trim() !== pg.goal) {
        if (pg.goal) pg.goalHistory = [{ text: pg.goal, sources: pg.goalSources ?? [], provenance: pg.goalProvenance ?? "inferred", ...(pg.goalOrigin ? { origin: pg.goalOrigin } : {}) }, ...(pg.goalHistory ?? [])].slice(0, 5);
        pg.goal = g.text.trim();
        pg.goalSources = g.sources;
        pg.goalProvenance = g.provenance ?? "inferred";
        if (input.origin) pg.goalOrigin = input.origin;
        else delete pg.goalOrigin;
      }
      for (const q of input.pending ?? []) {
        if (!q.text.trim() || !q.sources.length) continue; // 等我处理 is always cited
        const id = pendingId(slug, q.text);
        const list = (pg.pending ??= []);
        // the same item (by text) or one the author already closed that cites the same records → never re-added
        if (list.some((x) => x.id === id || (x.status !== "open" && q.sources.some((s) => x.sources.includes(s)) && similar(q.text, x.text)))) continue;
        list.push({ id, date: q.date, text: q.text.trim(), sources: q.sources, status: "open", addedAt: t, ...(input.origin ? { origin: input.origin } : {}), ...(q.derivedFrom ? { derivedFrom: q.derivedFrom } : {}) });
      }
      for (const l of (input.links ?? []).map(slugify))
        if (l !== slug && !pg.links.includes(l)) {
          pg.links.push(l);
          if (input.origin) (pg.linkOrigins ??= {})[l] = input.origin;
        }
      let added = 0;
      for (const e of input.timeline ?? []) {
        const id = entryId(e.date, e.sources, e.text);
        // seed re-runs still find their pre-hardening entries (legacy id = date + sources)
        const cur = pg.timeline.find((x) => x.id === id) ?? (input.origin === "seed" || !input.origin ? pg.timeline.find((x) => !x.origin && x.id === legacyEntryId(e.date, e.sources, e.text)) : undefined);
        if (!cur) {
          if (pg.timeline.some((x) => x.deleted && resurrects(e, x))) continue; // the author deleted this fact
          pg.timeline.push({ ...e, id, addedAt: t, ...(input.origin ? { origin: input.origin } : {}) });
          added++;
        } else if (!cur.userEdited && !cur.deleted) {
          Object.assign(cur, { text: e.text, provenance: e.provenance, sources: e.sources });
          if (e.derivedFrom) cur.derivedFrom = e.derivedFrom;
        } // author-edited or author-deleted → left exactly as the author left it
      }
      for (const r of input.related ?? []) {
        const list = (pg.related ??= []);
        if (!list.some((x) => x.date === r.date && x.itemId === r.itemId)) list.push({ ...r, ...(input.origin ? { origin: input.origin } : {}) });
      }
      for (const c of input.conflicts ?? []) {
        const id = conflictIdFor(c.target, c.now);
        if ((pg.conflicts ??= []).some((x) => x.id === id)) continue;
        pg.conflicts.push({ ...c, id, status: "open", ...(input.origin ? { origin: input.origin } : {}) });
      }
      await this.savePage(pg);
      await this.audit(existing ? "page.update" : "page.create", { slug, why, entriesAdded: added, ...(input.origin ? { origin: input.origin } : {}) });
      return pg;
    });
  }

  retractOrigin(origin: string): Promise<{ entries: number; pages: string[]; skipped: string[] }> {
    return this.locked(async () => {
      let entries = 0;
      const trashed: string[] = [];
      const all = await this.readAllPages();
      const skipped = all.broken.map((b) => b.slug); // never reported as retracted (0.2)
      for (const pg of all.pages) {
        let changed = false;
        const before = pg.timeline.length;
        pg.timeline = pg.timeline.filter((e) => e.origin !== origin || e.userEdited || e.deleted || e.provenance === "confirmed");
        if (pg.timeline.length !== before) (entries += before - pg.timeline.length), (changed = true);
        if (pg.beats) {
          const nb = pg.beats.length;
          pg.beats = pg.beats.filter((b) => b.origin !== origin || b.userEdited || b.deleted || b.provenance === "confirmed");
          if (pg.beats.length !== nb) (entries += nb - pg.beats.length), (changed = true);
        }
        if (pg.summaryOrigin === origin && !pg.summaryUserEdited) {
          const prev = (pg.summaryHistory ?? []).find((h) => h.origin !== origin);
          pg.summary = prev?.text ?? "";
          pg.summarySources = prev?.sources ?? [];
          pg.summaryProvenance = prev?.provenance ?? "observed";
          if (prev?.origin) pg.summaryOrigin = prev.origin;
          else delete pg.summaryOrigin;
          // 34 review S2: the undone night's time goes too — the summary is as old as the one put back (unknown → none)
          if (prev?.at) pg.summaryAt = prev.at;
          else delete pg.summaryAt;
          pg.summaryHistory = (pg.summaryHistory ?? []).filter((h) => h.origin !== origin && h !== prev);
          changed = true;
        }
        if (pg.goalOrigin === origin && !pg.goalUserEdited) {
          const prev = (pg.goalHistory ?? []).find((h) => h.origin !== origin);
          if (prev) Object.assign(pg, { goal: prev.text, goalSources: prev.sources, goalProvenance: prev.provenance });
          else delete pg.goal, delete pg.goalSources, delete pg.goalProvenance;
          if (prev?.origin) pg.goalOrigin = prev.origin;
          else delete pg.goalOrigin;
          pg.goalHistory = (pg.goalHistory ?? []).filter((h) => h.origin !== origin && h !== prev);
          changed = true;
        }
        for (const q of pg.pending ?? []) if (q.doneAsk?.origin === origin && q.doneAsk.status === "open") (delete q.doneAsk, (changed = true));
        if (pg.pending?.some((q) => q.origin === origin && q.status === "open")) {
          const n0 = pg.pending.length;
          pg.pending = pg.pending.filter((q) => !(q.origin === origin && q.status === "open"));
          entries += n0 - pg.pending.length;
          changed = true;
        }
        for (const [l, o] of Object.entries(pg.linkOrigins ?? {}))
          if (o === origin) {
            pg.links = pg.links.filter((x) => x !== l);
            delete pg.linkOrigins![l];
            changed = true;
          }
        if (pg.conflicts?.some((c) => c.origin === origin && c.status === "open")) {
          pg.conflicts = pg.conflicts.filter((c) => !(c.origin === origin && c.status === "open"));
          changed = true;
        }
        if (pg.related?.some((r) => r.origin === origin)) {
          pg.related = pg.related.filter((r) => r.origin !== origin);
          changed = true;
        }
        if (pg.closeProposal?.origin === origin && pg.closeProposal.status === "open") {
          delete pg.closeProposal; // the night's proposal goes with the night; an answered one stays (the author's decision)
          changed = true;
        }
        if (pg.createdBy === origin && !pg.authorTouched && !pg.summaryUserEdited && !pg.timeline.length && !(pg.beats ?? []).length && !(pg.pending ?? []).length && !(pg.related ?? []).length) {
          // a page that night created and the author never touched: set aside (NOT a tombstone)
          await this.writeJson(this.p("trash", "undone", `${pg.slug}.json`), pg);
          await fs.rm(this.pageFile(pg.slug), { force: true });
          trashed.push(pg.slug);
          continue;
        }
        if (changed) await this.savePage(pg);
      }
      // 33 §1: the night's 「看起来已有答案」 marks go with the night (a dismissed one stays: the author's decision)
      for (const d of (await this.readAllDays()).days) {
        let dc = false;
        for (const q of d.questions) if (typeof q !== "string" && q.answeredBy?.origin === origin && q.answeredBy.status === "open") (delete q.answeredBy, (dc = true));
        for (const q of d.questions) if (typeof q !== "string" && q.foldedInto?.origin === origin) (delete q.foldedInto, (dc = true)); // 35 §1
        if (dc) await this.writeJson(this.dayFile(d.date), d);
      }
      const same = await this.readSame(); // 32 §2: the night's unanswered same-page question goes with the night
      if (same.pairs.some((x) => x.origin === origin && x.status === "open")) {
        same.pairs = same.pairs.filter((x) => !(x.origin === origin && x.status === "open"));
        await this.writeJson(this.p("same.json"), same);
      }
      await this.audit("origin.retract", { origin, entries, pages: trashed, ...(skipped.length ? { skipped } : {}) });
      return { entries, pages: trashed, skipped };
    });
  }

  resolveConflict(slug: string, conflictId: string, choice: "keep" | "take" | { text: string }): Promise<WikiPage> {
    return this.locked(async () => {
      const pg = await this.mustPage(slug);
      const c = pg.conflicts?.find((x) => x.id === conflictId);
      if (!c) throw new Error(`unknown conflict: ${conflictId}`);
      const apply = (c: Conflict) => {
        const text = choice === "keep" ? null : choice === "take" ? c.now : choice.text.trim();
        if (c.target === "summary") {
          if (text !== null) pg.summary = text;
          pg.summaryUserEdited = true;
          pg.summaryProvenance = "confirmed";
          pg.summaryAt = now(); // 34 review S2: the author decided the summary today
        } else {
          const e = pg.timeline.find((x) => x.id === c.target);
          if (e) {
            if (text !== null) e.text = text;
            e.userEdited = true;
            e.provenance = "confirmed";
          }
        }
        c.status = "resolved";
      };
      apply(c);
      // 34 §2b: the conflicts folded into this one were asked as this question — the author's answer is theirs too
      for (const x of pg.conflicts!) if (x.foldedInto === c.id && x.status === "open") apply(x);
      pg.authorTouched = true;
      await this.savePage(pg);
      await this.audit("conflict.resolve", { slug, conflictId, choice: typeof choice === "string" ? choice : "own" });
      return pg;
    });
  }

  editPage(slug: string, edit: { title?: string; summary?: string; goal?: string; entryId?: string; entryText?: string }) {
    return this.locked(() => this._editPage(slug, edit));
  }
  private async _editPage(slug: string, edit: { title?: string; summary?: string; goal?: string; entryId?: string; entryText?: string }) {
    const pg = await this.mustPage(slug);
    if (edit.title !== undefined && edit.title.trim()) pg.title = edit.title.trim();
    if (edit.summary !== undefined) {
      pg.summary = edit.summary.trim();
      pg.summaryUserEdited = true;
      pg.summaryProvenance = "confirmed";
      pg.summaryAt = now();
    }
    if (edit.goal !== undefined) {
      pg.goal = edit.goal.trim();
      pg.goalUserEdited = true;
      pg.goalProvenance = "confirmed";
    }
    if (edit.entryId) {
      const e = pg.timeline.find((x) => x.id === edit.entryId);
      if (!e) throw new Error(`unknown entry: ${edit.entryId}`);
      if (edit.entryText !== undefined) e.text = edit.entryText.trim();
      e.userEdited = true;
      e.provenance = "confirmed";
    }
    pg.authorTouched = true;
    await this.savePage(pg);
    await this.audit("page.edit", { slug, fields: Object.keys(edit) });
    return pg;
  }

  confirm(slug: string, target: "summary" | "goal" | { entryId: string }) {
    return this.locked(() => this._confirm(slug, target));
  }
  private async _confirm(slug: string, target: "summary" | "goal" | { entryId: string }) {
    const pg = await this.mustPage(slug);
    if (target === "goal") {
      if (!pg.goal) throw new Error("no goal to confirm");
      pg.goalProvenance = "confirmed";
      pg.goalUserEdited = true;
    } else if (target === "summary") {
      pg.summaryProvenance = "confirmed";
      pg.summaryUserEdited = true; // vouched-for text is the author's now — keep it
      if (pg.summary.trim()) pg.summaryAt = now(); // 34 (coordinator 11-26): still true as of today — 「最后更新」 counts from here
    } else {
      const e = pg.timeline.find((x) => x.id === target.entryId);
      if (!e) throw new Error(`unknown entry: ${target.entryId}`);
      e.provenance = "confirmed";
      e.userEdited = true;
    }
    pg.authorTouched = true;
    await this.savePage(pg);
    await this.audit("page.confirm", { slug, target });
    return pg;
  }

  pendingAction(slug: string, id: string, op: "done" | "dismiss" | "reopen" | "notyet") {
    return this.locked(async () => {
      const pg = await this.mustPage(slug);
      const q = pg.pending?.find((x) => x.id === id);
      if (!q) throw new Error(`unknown pending item: ${id}`);
      // 33 §2: closing (or 「其实没有」) from the card also answers the open 「看起来已经完成了」 question about it, if any
      const answerAsk = async (answer: string) => {
        const today = new Date().toLocaleDateString("sv-SE");
        for (const d of await this.listReadableDays()) {
          const done = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
          for (const x of normaliseQuestions(d)) if (x.kind === "pending" && x.slug === slug && x.pendingId === id && !done.has(x.id) && !(x.expiresAt && x.expiresAt < today)) await this._answerDay(d.date, x.id, answer);
        }
      };
      if (op === "notyet") {
        if (q.status !== "open" || q.doneAsk?.status !== "open") throw new Error(`no 看起来已完成 on ${id}`);
        q.doneAsk = { at: new Date().toLocaleDateString("sv-SE"), origin: q.doneAsk.origin, status: "dismissed" }; // 30-day quiet, as 还没有
        await answerAsk("还没有");
      } else if (op === "reopen") (q.status = "open"), delete q.closedAt;
      else {
        (q.status = op === "done" ? "done" : "dismissed"), (q.closedAt = now());
        // review r3-3: 「不用」 is neither done nor not-yet — the open question is answered neutrally
        if (q.doneAsk?.status === "open") (delete q.doneAsk, await answerAsk(op === "done" ? "已完成" : PENDING_DISMISSED));
      }
      pg.authorTouched = true;
      await this.savePage(pg);
      await this.audit("pending." + op, { slug, pendingId: id });
      return pg;
    });
  }

  markSeen(slug: string, at = now()) {
    return this.locked(async () => {
      const pg = await this.mustPage(slug);
      if (!pg.lastSeenAt || at > pg.lastSeenAt) pg.lastSeenAt = at;
      await this.savePage(pg, { touch: false }); // looking isn't editing — the page doesn't jump to the top
      return pg;
    });
  }

  private setDeleted(slug: string, id: string, deleted: boolean) {
    return this.locked(() => this._setDeleted(slug, id, deleted));
  }
  private async _setDeleted(slug: string, id: string, deleted: boolean) {
    const pg = await this.mustPage(slug);
    const e = pg.timeline.find((x) => x.id === id);
    if (!e) throw new Error(`unknown entry: ${id}`);
    e.deleted = deleted;
    pg.authorTouched = true;
    await this.savePage(pg);
    await this.audit(deleted ? "entry.delete" : "entry.restore", { slug, entryId: id });
    return pg;
  }
  deleteEntry(slug: string, id: string) {
    return this.setDeleted(slug, id, true);
  }
  restoreEntry(slug: string, id: string) {
    return this.setDeleted(slug, id, false);
  }

  deletePage(slug: string) {
    return this.locked(() => this._deletePage(slug));
  }
  private async _deletePage(slug: string) {
    const pg = await this.mustPage(slug);
    await this.writeJson(this.p("trash", "pages", `${pg.slug}.json`), pg);
    await fs.rm(this.pageFile(pg.slug), { force: true });
    await this.audit("page.delete", { slug: pg.slug });
  }
  restorePage(slug: string) {
    return this.locked(() => this._restorePage(slug));
  }
  private async _restorePage(slug: string) {
    const file = this.p("trash", "pages", `${slugify(slug)}.json`);
    const pg = await this.readJson<WikiPage>(file);
    if (!pg) return null;
    await this.assertWritable(slugify(pg.slug)); // restore used to write blind over whatever was there (0.2)
    await this.writeJson(this.pageFile(pg.slug), pg);
    await fs.rm(file, { force: true });
    await this.audit("page.restore", { slug: pg.slug });
    return pg;
  }

  // Keyword search: a page matches when it contains ANY of the query's words, ranked by how
  // many it contains. (Exact-phrase matching found nothing for "upload port" against the
  // commit subject "fix(uploads): only inherit internal port…" — caught in the e2e test.)
  // 57 §8.2 (1d): with `today` (the caller's local day — assistant.localDay()), date words in the query are taken out of
  // the words and find (1) that day's page, first, as slug `day:YYYY-MM-DD`, and (2) pages with a timeline entry dated
  // that day (deleted and itemGone skipped; `e.date`, never the UTC addedAt). Without `today` date words are plain words.
  // 61 step 1 (61-ink-step1-brief §3 #4 #8 #11): daily pages are found by words too. A day gives only the items and Q/A
  // pairs `opts.sendable` (daySendable.ts) lets through — never its summary; matched on what may be sent, cut around the
  // word after; ≤5 items + 3 Q/A a day, ≤1200 characters of daily text in all, ≤3 days found by words alone. A topic entry
  // showing a day item's words (`itemRef`) goes only when that item would. Draft day pages are not read. Order: the dated
  // days, pages with entries on those days, days found by words (most words in one entry, then newest), pages by words.
  // One read of all days and pages per search; the checks run in that order and stop at the caps.
  async search(q: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const today = opts.today && DAY_RE.test(opts.today) ? opts.today : undefined;
    const parsed = today ? parseDateWords(q, today) : undefined;
    const dates = parsed?.dates ?? [];
    const words = searchTerms(parsed && dates.length ? parsed.rest : q);
    const readable = await this.listReadableDays(); // readable only: no trash, no broken file
    // §3 #11: a draft page is not searched (nothing writes one now — dayReviewFrom writes "done", undo leaves no status)
    const days = new Map(readable.filter((d) => d.status !== "draft").map((d) => [d.date, d] as const));
    const idx = dayIndex(readable);
    const pages = (await this.listReadablePages()).map((pg) => resolvePage(pg, idx));
    await opts.sendable?.ready?.(); // 61 step 4: the excluded days are read before anything is judged
    const ds = daySearch(days, opts);
    const out: SearchHit[] = [];
    for (const date of dates) {
      const h = await ds.day(days.get(date), words, false);
      if (h) out.push(h);
    }
    const want = new Set(dates);
    const dated: SearchHit[] = [];
    if (want.size) for (const pg of pages) {
      const hits: TimelineEntry[] = [];
      const projects = new Set<string>();
      for (const e of pg.timeline) {
        if (!want.has(e.date)) continue;
        const p = await ds.entry(e);
        if (!p) continue;
        hits.push(e);
        for (const x of p) projects.add(x);
      }
      // review S2-1: the caller taints the session when a hit's text came from a transcript-derived entry
      if (hits.length) dated.push({ slug: pg.slug, title: pg.title, snippet: clip(hits.map((e) => `${e.date} ${e.text}`).join("；"), ENTRY_HIT_CHARS), ...(hits.some((e) => e.derivedFrom === "untrusted") ? { untrusted: true as const } : {}), ...(projects.size ? { projects: [...projects] } : {}) });
    }
    const worded = await this.searchWords(words, { days, skip: want, pages, ds });
    const rank = new Map(worded.pages.map((h, i) => [h.slug, i] as const));
    // a dated page that also has the query's other words comes first among the dated ones
    dated.sort((a, b) => (rank.get(a.slug) ?? Infinity) - (rank.get(b.slug) ?? Infinity));
    const seen = new Set(dated.map((h) => h.slug));
    return [...out, ...dated, ...worded.days, ...worded.pages.filter((h) => !seen.has(h.slug))];
  }
  private async searchWords(terms: string[], c: { days: Map<string, DayReview>; skip: ReadonlySet<string>; pages: WikiPage[]; ds: DaySearch }): Promise<{ days: SearchHit[]; pages: SearchHit[] }> {
    if (!terms.length) return { days: [], pages: [] };
    const has = (t: string) => terms.filter((w) => t.toLowerCase().includes(w)).length;
    // 61 step 1: daily items by words — days ranked by their best entry (most words), then the newest; checked in that order
    const cand = [...c.days.values()].filter((d) => !c.skip.has(d.date) && !c.ds.excluded(d.date))
      .map((d) => ({ d, n: Math.max(0, ...d.items.map((i) => has(i.text)), ...d.answers.map((a) => has(`${a.question}\n${a.answer ?? ""}`))) }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || (a.d.date < b.d.date ? 1 : a.d.date > b.d.date ? -1 : 0));
    const days: SearchHit[] = [];
    for (const { d } of cand.slice(0, WORDED_DAYS_CHECKED_MAX)) {
      if (days.length >= WORDED_DAYS_MAX || c.ds.left() <= 0) break;
      const h = await c.ds.day(d, terms, true);
      if (h) days.push(h);
    }
    const scored: (SearchHit & { score: number })[] = [];
    const snip = (s: string, t: string) => {
      const i = s.toLowerCase().indexOf(t);
      return (i > 40 ? "…" : "") + s.slice(Math.max(0, i - 40), i + t.length + 60);
    };
    type Text = { text: string; e?: TimelineEntry; projects?: string[] };
    const consider = (slug: string, title: string, texts: Text[]) => {
      const blob = texts.map((x) => x.text).join("\n").toLowerCase();
      const found = terms.filter((t) => blob.includes(t));
      if (!found.length) return;
      const best: Text = texts.find((x) => x.text.toLowerCase().includes(found[0]!)) ?? { text: title };
      // §3 #5 (review Q5.4): the snippet from a transcript-derived entry is marked as the dated path marks it
      scored.push({ slug, title, snippet: snip(best.text, found[0]!), score: found.length, ...(best.e?.derivedFrom === "untrusted" ? { untrusted: true as const } : {}), ...(best.projects?.length ? { projects: best.projects } : {}) });
    };
    for (const pg of c.pages) {
      const texts: Text[] = [{ text: pg.title }, { text: pg.summary }];
      for (const e of pg.timeline) {
        if (e.deleted) continue;
        if (e.itemRef && !has(e.text)) continue; // a day item's words that match nothing can't change the result: not checked
        const p = await c.ds.entry(e);
        if (p) texts.push({ text: e.text, e, projects: p });
      }
      consider(pg.slug, pg.title, texts);
    }
    const about = await this.readableAbout();
    if (about.length) consider("about", "关于我", about.map((a) => ({ text: a.text })));
    return { days, pages: scored.sort((a, b) => b.score - a.score).map(({ score: _s, ...h }) => h) };
  }

  /** STRICT (writers): a corrupt about.json throws BrokenPage. */
  async listAbout(): Promise<AboutItem[]> {
    return (await this.readChecked<AboutItem[]>(this.p("about.json"), "about", "about", validAbout)) ?? [];
  }
  /** Readers: a corrupt about.json reads as empty (the block is dropped with a hint, never the turn or /wiki). */
  async readableAbout(): Promise<AboutItem[]> {
    try {
      return await this.listAbout();
    } catch (e) {
      if (e instanceof BrokenPage) return [];
      throw e;
    }
  }
  private async saveAbout(items: AboutItem[]) {
    await this.writeJson(this.p("about.json"), items);
  }
  private newAbout(kind: AboutKind, text: string, status: AboutItem["status"], source?: string) {
    return this.locked(() => this._newAbout(kind, text, status, source));
  }
  private async _newAbout(kind: AboutKind, text: string, status: AboutItem["status"], source?: string) {
    const items = await this.listAbout();
    const t = now();
    const item: AboutItem = { id: "a_" + shortHash(kind + text + t), kind, text: text.trim(), status, ...(source ? { source } : {}), ...(status === "confirmed" ? { confirmedBy: "author" as const } : {}), created_at: t, updated_at: t };
    items.push(item);
    await this.saveAbout(items);
    await this.audit(status === "proposed" ? "about.propose" : "about.add", { id: item.id, kind });
    return item;
  }
  proposeAbout(kind: AboutKind, text: string, source?: string) {
    return this.newAbout(kind, text, "proposed", source);
  }
  addAbout(kind: AboutKind, text: string) {
    return this.newAbout(kind, text, "confirmed");
  }
  private patchAbout(id: string, patch: Partial<AboutItem>, action: string) {
    return this.locked(() => this._patchAbout(id, patch, action));
  }
  private async _patchAbout(id: string, patch: Partial<AboutItem>, action: string) {
    const items = await this.listAbout();
    const it = items.find((x) => x.id === id);
    if (!it) throw new Error(`unknown about item: ${id}`);
    Object.assign(it, patch, { updated_at: now() });
    await this.saveAbout(items);
    await this.audit(action, { id });
    return it;
  }
  confirmAbout(id: string) {
    return this.patchAbout(id, { status: "confirmed", confirmedBy: "author" }, "about.confirm");
  }
  editAbout(id: string, text: string) {
    return this.patchAbout(id, { text: text.trim(), status: "confirmed", confirmedBy: "author" }, "about.edit");
  }
  forgetAbout(id: string) {
    return this.locked(() => this._forgetAbout(id));
  }
  private async _forgetAbout(id: string) {
    const items = await this.listAbout();
    const it = items.find((x) => x.id === id) ?? null;
    if (!it) return null;
    await this.saveAbout(items.filter((x) => x.id !== id));
    await this.audit("about.forget", { id });
    return it; // handed back so the UI can offer "undo"
  }
  restoreAbout(item: AboutItem) {
    return this.locked(() => this._restoreAbout(item));
  }
  private async _restoreAbout(item: AboutItem) {
    const items = await this.listAbout();
    if (!items.some((x) => x.id === item.id)) items.push(item);
    await this.saveAbout(items);
    await this.audit("about.restore", { id: item.id });
  }

  /** Revocation purge (PLAN_M4_2 §8): remove what was derived ONLY from purged sources — never the
   * author's own words (edited/confirmed text stays; its purged source ids are dropped). */
  purgeDerived(isPurgedRecord: (src: string) => boolean, opts: { firstRecord?: string | null } = {}): Promise<{ entries: number; beats: number; summaries: number; dayItems: number; derived: number; incomplete: string[]; answerTraces: string[]; touchedItems: string[] }> {
    return this.locked(async () => {
      const n = { entries: 0, beats: 0, summaries: 0, dayItems: 0, derived: 0 };
      const all = await this.readAllPages();
      const days = await this.readAllDays();
      // review S2-2 / re-review: which pages stood ONLY on purged records before this purge strips the sources — their title
      // came from the revoked project, so their slugs leave same.json (a page that merely cited one keeps its name)
      const citesAny = (p: WikiPage) => [...p.timeline.flatMap((e) => e.sources), ...p.summarySources, ...(p.goalSources ?? []), ...(p.pending ?? []).flatMap((q) => q.sources),
        ...(p.conflicts ?? []).flatMap((c) => c.sources), ...(p.summaryHistory ?? []).flatMap((h) => h.sources), ...(p.goalHistory ?? []).flatMap((h) => h.sources)];
      // merge review S2: an answer whose question quoted only purged records has its question text replaced below. Its
      // stored record (answer:<date>:<hash of the question>) still holds the old words, and the next collection makes a
      // new id — so that record id is purged too: here (wiki text citing it goes) and by the caller (wiki/traces, drafts).
      const onlyRec = (xs: string[] | undefined) => !!xs?.length && xs.every(isPurgedRecord);
      // review S1: a question with ANY purged source may quote it (an open question carries everything B was shown)
      const anyRec = (xs: string[] | undefined) => !!xs?.some(isPurgedRecord);
      // 32 §3 (fail closed): a question WITHOUT sources asked on or after the project's first stored record may quote it —
      // its text goes (its answer keeps the author's words), and so does the stored answer record and what rests on it
      const F = opts.firstRecord ?? null;
      const blindQ = (d: DayReview, q: Question) => !!F && d.date >= F && !q.sources?.length && q.text !== PURGED_QUESTION;
      const blindA = (d: DayReview, a: DayReview["answers"][number]) => !!F && d.date >= F && !a.sources?.length && a.question !== PURGED_QUESTION;
      const answerTraces = new Set<string>();
      for (const d of days.days) {
        const goneQ = new Set(normaliseQuestions(d).filter((q) => anyRec(q.sources) || blindQ(d, q)).map((q) => q.id));
        for (const a of d.answers) if (anyRec(a.sources) || goneQ.has(a.questionId ?? questionId(d.date, a.question)) || blindA(d, a)) answerTraces.add(answerTraceId(d.date, a.question, a.qHash));
      }
      const isPurged = (s: string) => isPurgedRecord(s) || answerTraces.has(s);
      const only = (xs: string[] | undefined) => !!xs?.length && xs.every(isPurged);
      // 33 §3 (re-review S3): judged with `isPurged` — once the answer records this purge removes are known, so a page left
      // standing only on those counts too — and BEFORE any page is stripped. A page with no sources of its own, whose every
      // daily item (related pointers, pointed entries) is one this purge removes, is left with nothing: it counts as gone too
      // (purge never deletes page files, so "deleted by this purge" is read as "everything on it goes").
      const removedItems = new Set(days.days.flatMap((d) => d.items.filter((i) => only(i.sources)).map((i) => `${d.date}|${i.id}`)));
      const refsOf = (p: WikiPage) => [...(p.related ?? []), ...p.timeline.flatMap((e) => (e.itemRef ? [e.itemRef] : []))].map((r) => `${r.date}|${r.itemId}`);
      const citedBefore = new Set(all.pages.filter((p) => {
        const c = citesAny(p);
        if (c.length) return c.every(isPurged);
        const refs = refsOf(p);
        return refs.length > 0 && refs.every((r) => removedItems.has(r));
      }).map((p) => p.slug));
      // merge review S3-1: daily items resting (even in part) on a purged record — the patterns built on them go too
      const touchedItems = days.days.flatMap((d) => d.items.filter((i) => i.sources.some(isPurged)).map((i) => `${d.date}|${i.id}`));
      // 0.2: a broken file can't be purged — the result says so (never a silent "done")
      const incomplete = [...all.broken, ...days.broken].map((b) => b.slug);
      for (const pg of all.pages) {
        let changed = false;
        const keepEntry = (e: TimelineEntry) => e.userEdited || e.provenance === "confirmed" || !only(e.sources);
        const before = pg.timeline.length;
        pg.timeline = pg.timeline.filter(keepEntry);
        n.entries += before - pg.timeline.length;
        for (const e of pg.timeline) if (e.sources.some(isPurged)) { e.sources = e.sources.filter((x) => !isPurged(x)); changed = true; }
        // review S2-4: a close proposal's reason quotes the story's steps — judged by its sources (older proposals: the
        // steps it cites, else all steps, as they were BEFORE this purge)
        const cpSources = (cp: CloseProposal) => cp.sources ?? (() => { const live = (pg.beats ?? []).filter((b) => !b.deleted); const c = live.filter((b) => cp.items.includes(b.itemId)); return (c.length ? c : live).flatMap((b) => b.sources); })();
        // merge review S3-2: an OPEN proposal goes (its question goes below); a decided one stays without its words —
        // kind, status and dates keep the cooldown after 「先不收」 working
        const blank = (cp: CloseProposal): CloseProposal => ({ ...cp, reason: "", items: [], sources: [] });
        if (pg.closeProposal && only(cpSources(pg.closeProposal))) {
          if (pg.closeProposal.status === "open") delete pg.closeProposal;
          else pg.closeProposal = blank(pg.closeProposal);
          n.derived++; changed = true;
        } else if (pg.closeProposal?.sources?.some(isPurged)) { pg.closeProposal.sources = pg.closeProposal.sources.filter((x) => !isPurged(x)); changed = true; }
        if (pg.closeHistory?.some((h) => h.reason && only(cpSources(h)))) { pg.closeHistory = pg.closeHistory.map((h) => (h.reason && only(cpSources(h)) ? blank(h) : h)); n.derived++; changed = true; }
        if (pg.beats) {
          const b0 = pg.beats.length;
          pg.beats = pg.beats.filter((b) => b.userEdited || b.provenance === "confirmed" || !only(b.sources));
          n.beats += b0 - pg.beats.length;
          if (b0 !== pg.beats.length) changed = true;
          for (const b of pg.beats) // review S2-4: a step's background (stuck / learned / next, 30 §2.3) is derived text too
            if (b.context?.some((c) => only(c.sources) || c.sources.some(isPurged))) {
              const c0 = b.context.length;
              b.context = b.context.filter((c) => !only(c.sources)).map((c) => ({ ...c, sources: c.sources.filter((x) => !isPurged(x)) }));
              n.derived += c0 - b.context.length;
              if (!b.context.length) delete b.context;
              changed = true;
            }
        }
        if (only(pg.summarySources) && !pg.summaryUserEdited && pg.summaryProvenance !== "confirmed") { pg.summary = ""; pg.summaryProvenance = "inferred"; n.summaries++; changed = true; }
        if (pg.summarySources?.some(isPurged)) { pg.summarySources = pg.summarySources.filter((x) => !isPurged(x)); changed = true; }
        if (pg.summaryHistory?.length) { pg.summaryHistory = pg.summaryHistory.filter((h) => !only(h.sources)); changed = true; }
        if (pg.pending?.some((q) => q.status === "open" && only(q.sources))) { pg.pending = pg.pending.filter((q) => !(q.status === "open" && only(q.sources))); changed = true; }
        for (const q of pg.pending ?? []) if (q.sources.some(isPurged)) { q.sources = q.sources.filter((x) => !isPurged(x)); changed = true; }
        if (pg.goal && only(pg.goalSources) && !pg.goalUserEdited) { delete pg.goal; delete pg.goalSources; delete pg.goalProvenance; delete pg.goalOrigin; changed = true; }
        if (pg.goalSources?.some(isPurged)) { pg.goalSources = pg.goalSources.filter((x) => !isPurged(x)); changed = true; }
        if (pg.goalHistory?.length) { pg.goalHistory = pg.goalHistory.filter((h) => !only(h.sources)); changed = true; }
        if (pg.conflicts?.some((c) => only(c.sources))) { pg.conflicts = pg.conflicts.filter((c) => !only(c.sources)); changed = true; }
        if (changed || before !== pg.timeline.length) await this.savePage(pg);
      }
      for (const d of days.days) {
        const i0 = d.items.length;
        d.items = d.items.filter((i) => !only(i.sources));
        const o0 = d.observed?.length ?? 0;
        if (d.observed) d.observed = d.observed.filter((o) => !only(o.sources));
        const sumGone = only(d.summarySources);
        if (sumGone) d.summary = "";
        n.dayItems += i0 - d.items.length;
        // review S2-4: questions quoting only purged records go (close, 等我处理, conflict); an answer to one keeps the
        // author's words but not the question's text
        const qs = normaliseQuestions(d);
        const answeredIds = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
        const goneQ = new Set(qs.filter((q) => !!q.sources?.some(isPurged) || blindQ(d, q)).map((q) => q.id));
        let qChanged = false;
        // 32 §3 / review S1: an answered question that may quote a purged record (sourceless, or ANY source purged) keeps
        // its place with the standard line — its answer is the author's; unanswered ones go (never answered later)
        if (goneQ.size) { d.questions = qs.flatMap((q) => (!goneQ.has(q.id) ? [q] : !only(q.sources) && answeredIds.has(q.id) ? [{ ...q, text: PURGED_QUESTION, ...(q.sources ? { sources: q.sources.filter((x) => !isPurged(x)) } : {}) }] : [])); n.derived += goneQ.size; qChanged = true; }
        for (const q of d.questions) if (typeof q !== "string" && q.sources?.some(isPurged)) { q.sources = q.sources.filter((x) => !isPurged(x)); qChanged = true; }
        for (const a of d.answers)
          if (!!a.sources?.some(isPurged) || goneQ.has(a.questionId ?? questionId(d.date, a.question)) || blindA(d, a)) { a.qHash = questionHash(a.question); a.question = PURGED_QUESTION; delete a.sources; qChanged = true; } // qHash: ids stay distinct
          else if (a.sources?.some(isPurged)) { a.sources = a.sources.filter((x) => !isPurged(x)); qChanged = true; }
        if (i0 !== d.items.length || o0 !== (d.observed?.length ?? 0) || sumGone || qChanged) await this.writeJson(this.dayFile(d.date), d);
      }
      // 32 §2 (coordinator 11-24): a merge snapshot (wiki/merged/) holding a page that cited a purged record goes; when the
      // merged-away page cited one, its old title goes too — the redirect, the alias, the merge note and the pair record
      const same = await this.readSame();
      let sameChanged = false;
      const purgedFroms = new Set<string>(); // merged-away slugs whose dropped snapshot cited a purged record
      const cites = (p: WikiPage) => [...p.timeline.flatMap((e) => e.sources), ...p.summarySources, ...(p.goalSources ?? []), ...(p.pending ?? []).flatMap((q) => q.sources),
        ...(p.conflicts ?? []).flatMap((c) => c.sources), ...(p.summaryHistory ?? []).flatMap((h) => h.sources), ...(p.goalHistory ?? []).flatMap((h) => h.sources)];
      for (const name of await fs.readdir(this.p("merged")).catch(() => [] as string[])) {
        if (!/^m_[0-9a-f]{10}\.json$/.test(name)) continue;
        const rec = await this.readJson<MergeRecord>(this.p("merged", name)).catch(() => null);
        if (!rec) { incomplete.push(`merged/${name}`); continue; }
        const fromHit = cites(rec.from).some(isPurged);
        if (!fromHit && !cites(rec.into).some(isPurged)) continue;
        await fs.rm(this.p("merged", name), { force: true });
        n.derived++;
        const into = await this.getPage(rec.into.slug).catch(() => null);
        if (into) {
          into.merges = (into.merges ?? []).filter((m) => m.id !== rec.id); // no undo without the snapshot
          if (!into.merges.length) delete into.merges;
          if (fromHit) { into.aliases = (into.aliases ?? []).filter((t) => !rec.aliasesAdded.includes(t)); if (!into.aliases.length) delete into.aliases; }
          await this.savePage(into, { touch: false });
        }
        if (fromHit) {
          purgedFroms.add(rec.from.slug);
          delete same.redirects[rec.from.slug];
          const gone = PURGED_SLUG(rec.from.slug);
          for (const x of same.pairs) { if (x.a === rec.from.slug) x.a = gone; if (x.b === rec.from.slug) x.b = gone; }
          sameChanged = true;
          // (its same-page questions: their sources include the page's records, so review S1 above already cleared them)
        }
      }
      // review S2-2 (narrowed by the re-review): a name leaves same.json — pairs (no / open / undone / merged), redirects — and
      // same-page questions when it belongs to a page whose title came from the revoked project: a live page that stood only
      // on its records (above), a merged-away page whose snapshot cited one, or a page in the trash that cited one itself.
      // Other questions (conflict, tombstone, pending, close…) are never rewritten: their slugs must keep working.
      {
        const live = new Set(all.pages.map((p) => p.slug));
        const snaps = new Map<string, boolean>(); // merged-away slug → its snapshot cited a purged record
        for (const name of await fs.readdir(this.p("merged")).catch(() => [] as string[])) {
          const rec = /^m_[0-9a-f]{10}\.json$/.test(name) ? await this.readJson<MergeRecord>(this.p("merged", name)).catch(() => null) : null;
          if (rec) snaps.set(rec.from.slug, cites(rec.from).some(isPurged));
        }
        const trashed = new Map<string, boolean>();
        const trashHit = async (s: string) => {
          if (!trashed.has(s)) trashed.set(s, cites((await this.readJson<WikiPage>(this.p("trash", "pages", `${slugify(s)}.json`)).catch(() => null)) ?? ({ timeline: [], summarySources: [] } as unknown as WikiPage)).some(isPurged));
          return trashed.get(s)!;
        };
        const gone = async (s: string) => !s.startsWith("purged-") && (citedBefore.has(s) || purgedFroms.has(s) || snaps.get(s) === true || (!live.has(s) && !snaps.has(s) && (await trashHit(s))));
        for (const x of same.pairs) for (const k of ["a", "b"] as const) if (await gone(x[k])) { x[k] = PURGED_SLUG(x[k]); sameChanged = true; }
        for (const k of Object.keys(same.redirects)) if (await gone(k)) { delete same.redirects[k]; sameChanged = true; }
        // …and same-page questions that name such a slug (only those)
        for (const d of (await this.readAllDays()).days) {
          let dc = false;
          for (const q of d.questions) if (typeof q !== "string" && q.kind === "same") for (const k of ["slug", "other"] as const) { const v = q[k]; if (v && (await gone(v))) { q[k] = PURGED_SLUG(v); dc = true; } }
          // a same-page question quotes both titles: once one is gone its text goes too (its sources may not have shown it)
          const named = new Set(d.questions.flatMap((q) => (typeof q !== "string" && q.kind === "same" && q.text !== PURGED_QUESTION && [q.slug, q.other].some((v) => v?.startsWith("purged-")) ? [q.id] : [])));
          for (const q of d.questions) if (typeof q !== "string" && named.has(q.id)) { q.text = PURGED_QUESTION; dc = true; }
          for (const a of d.answers) if (a.questionId && named.has(a.questionId) && a.question !== PURGED_QUESTION) { answerTraces.add(answerTraceId(d.date, a.question, a.qHash)); a.qHash = questionHash(a.question); a.question = PURGED_QUESTION; dc = true; }
          if (dc) await this.writeJson(this.dayFile(d.date), d);
        }
      }
      if (sameChanged) await this.writeJson(this.p("same.json"), same);
      await this.dropGoneMarks(); // review r3-1: marks pointing at daily items this purge removed
      // 32 §3: every purge is remembered with the project's first record day — an older sourceless answer asked between the
      // two may have quoted it, so it is never sent (nightly answerGuard)
      const log = (await this.readJson<{ at: string; firstRecord: string | null }[]>(this.p("purges.json"))) ?? [];
      log.push({ at: new Date().toLocaleDateString("sv-SE"), firstRecord: F });
      await this.writeJson(this.p("purges.json"), log);
      await this.audit("purge", { ...n, firstRecord: F, ...(incomplete.length ? { incomplete } : {}) });
      return { ...n, incomplete, answerTraces: [...answerTraces], touchedItems };
    });
  }

  saveDay(d: DayReview) {
    return this.locked(() => this._saveDay(d));
  }
  private async _saveDay(d: DayReview) {
    const prev = await this.getDay(d.date);
    // re-running a night replaces the draft but never the author's answers — nor the questions
    // they answered (a reworded re-run question would otherwise orphan its answer; review M3)
    let merged: DayReview = d;
    if (prev) {
      const answers = prev.answers.length ? prev.answers : d.answers;
      const answeredIds = new Set(answers.map((a) => a.questionId ?? questionId(prev.date, a.question)));
      const old = normaliseQuestions(prev);
      // 33 §1: a later night's 「看起来已有答案」 mark (or the author's 「其实没有」) stays on the same question when this day is re-run
      const fresh = normaliseQuestions(d).map((f) => { const o = old.find((x) => x.id === f.id); return o?.answeredBy && !f.answeredBy ? { ...f, answeredBy: o.answeredBy } : f; });
      const keep = old.filter((q) => answeredIds.has(q.id) && !fresh.some((f) => f.id === q.id));
      merged = { ...d, questions: [...keep, ...fresh], answers };
    }
    await this.writeJson(this.dayFile(d.date), merged);
    await this.audit("day.save", { date: d.date, items: d.items.length });
  }
  /** Undo of a night (docs/gohan/26): take back only what Gohan wrote on the daily page. A full copy always goes to
   * trash/days under a name never used before; with no answers the page goes, with answers it stays holding only the
   * author's answers and the questions they answered. */
  removeDay(date: string): Promise<DayRemoval> {
    return this.locked(async () => {
      const d = await this.getDay(date);
      if (!d) return { action: "none" as const, answers: 0 };
      const trash = await this.trashDayCopy(d);
      if (!d.answers.length) {
        await fs.rm(this.dayFile(date), { force: true });
        await this.dropGoneMarks(); // review r3-1: a mark pointing at this day's items has nothing to show any more
        await this.audit("day.remove", { date, trash });
        return { action: "removed" as const, answers: 0, trash };
      }
      const answered = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
      const kept: DayReview = { date: d.date, summary: "", summarySources: [], items: [], observed: [], questions: normaliseQuestions(d).filter((q) => answered.has(q.id)), answers: d.answers, created_at: d.created_at };
      await this.writeJson(this.dayFile(date), kept);
      await this.dropGoneMarks();
      await this.audit("day.remove", { date, trash, keptAnswers: d.answers.length });
      return { action: "kept-answers" as const, answers: d.answers.length, trash };
    });
  }
  /** trash/days/<date>.<UTC stamp>[-n].json — `link` refuses an existing name (EEXIST), so no copy is ever overwritten.
   * A file system without hard links falls back to an exclusive copy (COPYFILE_EXCL — also refuses an existing name):
   * by now the night's pages were already retracted, so a throw here would leave the night never marked undone. */
  private async trashDayCopy(d: DayReview): Promise<string> {
    const dir = this.p("trash", "days");
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${d.date}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    let noLinks = false;
    try {
      await fs.writeFile(tmp, JSON.stringify(d, null, 2), "utf8");
      for (let n = 1; ; n++) {
        const name = `${d.date}.${stamp}${n > 1 ? `-${n}` : ""}.json`;
        const dest = path.join(dir, name);
        try {
          if (noLinks) await fs.copyFile(tmp, dest, fsConstants.COPYFILE_EXCL);
          else await fs.link(tmp, dest);
          return name;
        } catch (e: any) {
          if (e?.code === "EEXIST") continue;
          if (noLinks) throw e;
          noLinks = true; // EPERM / ENOTSUP / EXDEV … — retry this name as an exclusive copy
          n--;
        }
      }
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
  getDay(date: string) {
    if (!DAY_RE.test(date)) return Promise.resolve(null); // never a path outside days/
    return this.readChecked<DayReview>(this.dayFile(date), "day", date, validDay);
  }
  answerDay(date: string, question: string, answer: string) {
    return this.locked(() => this._answerDay(date, question, answer));
  }
  private async _answerDay(date: string, question: string, answer: string) {
    const d = await this.getDay(date);
    if (!d) throw new Error(`no review for ${date}`);
    // `question` may be a question id or (legacy UI) its text
    const q = normaliseQuestions(d).find((x) => x.id === question || x.text === question);
    const qid = q?.id ?? questionId(date, question);
    const text = q?.text ?? question;
    d.answers = [...d.answers.filter((a) => (a.questionId ?? questionId(date, a.question)) !== qid), { questionId: qid, question: text, answer: answer.trim(), at: now(), ...(q?.sources?.length ? { sources: q.sources } : {}) }];
    await this.writeJson(this.dayFile(date), d);
    await this.audit("day.answer", { date });
    if (q?.slug) await this._markStale(q.slug, "answered"); // 30 §5.2 / §5.4 (never quotes the answer)
    // 35 §1: a question folded into this 「看起来已经完成了」 one gets the same answer (已完成 / 还没有 / 已关掉（不用了）)
    if (q?.kind === "pending") for (const x of await this.listReadableDays()) {
      if (x.date === date) continue;
      const done = new Set(x.answers.map((a) => a.questionId ?? questionId(x.date, a.question)));
      for (const f of normaliseQuestions(x)) if (f.foldedInto?.date === date && f.foldedInto.questionId === qid && !done.has(f.id)) await this._answerDay(x.date, f.id, answer);
    }
    return d;
  }
  markAnswered(marks: { date: string; questionId: string; item: { date: string; itemId: string }; kind?: "moot" }[], origin: string) {
    return this.locked(async () => {
      let n = 0;
      for (const m of marks) {
        const d = await this.getDay(m.date);
        if (!d || m.item.date <= m.date) continue;
        const answered = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
        const qs = normaliseQuestions(d);
        const q = qs.find((x) => x.id === m.questionId);
        // only an open question nobody answered, not marked before (a dismissed mark is never replaced; an open mark whose
        // item is gone counts as none — review r3-1)
        const stale = q?.answeredBy?.status === "open" && !(await this.getDay(q.answeredBy.date).catch(() => null))?.items.some((i) => i.id === q.answeredBy!.itemId);
        if (!q || q.kind !== "open" || answered.has(q.id) || (q.answeredBy && !stale) || q.text === PURGED_QUESTION) continue;
        q.answeredBy = { date: m.item.date, itemId: m.item.itemId, origin, status: "open", at: now(), ...(m.kind === "moot" ? { kind: "moot" as const } : {}) };
        d.questions = qs;
        await this.writeJson(this.dayFile(d.date), d);
        await this.audit("day.answeredBy", { date: d.date, by: m.item.date, ...(m.kind ? { kind: m.kind } : {}) });
        n++;
      }
      return n;
    });
  }
  /** 35 §1: fold recent questions into tonight's 「看起来已经完成了」 questions (only an open question nobody answered, not
   * folded before, whose target question is on its day). Called after the night's day page is saved. */
  markFolded(folds: { date: string; questionId: string; into: string }[], into: string, origin: string) {
    return this.locked(async () => {
      let n = 0;
      const target = await this.getDay(into);
      for (const f of folds) {
        if (f.date >= into || !target || !normaliseQuestions(target).some((x) => x.id === f.into && x.kind === "pending")) continue;
        const d = await this.getDay(f.date);
        if (!d) continue;
        const answered = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
        const qs = normaliseQuestions(d);
        const q = qs.find((x) => x.id === f.questionId);
        if (!q || q.kind !== "open" || answered.has(q.id) || (q.foldedInto && foldActive(q, await this.getDay(q.foldedInto.date).catch(() => null))) || q.text === PURGED_QUESTION) continue;
        q.foldedInto = { date: into, questionId: f.into, origin, at: now() };
        d.questions = qs;
        await this.writeJson(this.dayFile(d.date), d);
        await this.audit("day.foldedInto", { date: d.date, into });
        n++;
      }
      return n;
    });
  }
  /** review r3-1: an open 「看起来已有答案」 mark whose daily item no longer exists (day removed, item purged) goes — the
   * question is simply open again. A dismissed one stays (the author's 「其实没有」). Called under the lock. */
  private async dropGoneMarks() {
    const { days } = await this.readAllDays();
    const items = new Map(days.map((d) => [d.date, new Set(d.items.map((i) => i.id))]));
    for (const d of days) {
      let dc = false;
      for (const q of d.questions) if (typeof q !== "string" && q.answeredBy?.status === "open" && !items.get(q.answeredBy.date)?.has(q.answeredBy.itemId)) (delete q.answeredBy, (dc = true));
      if (dc) await this.writeJson(this.dayFile(d.date), d);
    }
  }
  dismissAnswered(date: string, qid: string) {
    return this.locked(async () => {
      const d = await this.getDay(date);
      if (!d) throw new Error(`no review for ${date}`);
      const qs = normaliseQuestions(d);
      const q = qs.find((x) => x.id === qid);
      if (!q?.answeredBy) throw new Error(`no answered-by mark on ${qid}`);
      q.answeredBy = { ...q.answeredBy, status: "dismissed", at: now() };
      d.questions = qs;
      await this.writeJson(this.dayFile(date), d);
      await this.audit("day.answeredBy.dismiss", { date });
      return d;
    });
  }
  /** Open (unanswered, unexpired) questions across ALL days, newest first — not only the latest day. */
  async openQuestions(today: string): Promise<(Question & { answered: boolean; answer?: string })[]> {
    const out: (Question & { answered: boolean; answer?: string })[] = [];
    const all = await this.listReadableDays();
    const byDate = new Map(all.map((d) => [d.date, d]));
    // 35 review S1: the question a fold went into shows the folded one as it stands now — read live from its own day (a
    // purge that removes or rewrites it removes it here too), never copied into the other question
    const from = new Map<string, { date: string; questionId: string; text: string }[]>();
    for (const d of all) {
      const done = new Set(d.answers.map((a) => a.questionId ?? questionId(d.date, a.question)));
      for (const q of normaliseQuestions(d)) if (q.foldedInto && !done.has(q.id) && q.text !== PURGED_QUESTION && !(q.expiresAt && q.expiresAt < today) && foldActive(q, byDate.get(q.foldedInto.date))) { // re-review S3-1: an expired one isn't shown
        const k = `${q.foldedInto.date}|${q.foldedInto.questionId}`;
        from.set(k, [...(from.get(k) ?? []), { date: d.date, questionId: q.id, text: q.text }]);
      }
    }
    for (const d of all) {
      const answered = new Map(d.answers.map((a) => [a.questionId ?? questionId(d.date, a.question), a]));
      for (const q of normaliseQuestions(d)) {
        const a = answered.get(q.id);
        if (!a && q.foldedInto && foldActive(q, byDate.get(q.foldedInto.date))) continue; // 35 §1: asked with its 等我处理 question
        // ui plan U1: a question answered TODAY stays, showing the answer (the author sees their decision); gone tomorrow
        if (a) { if (new Date(a.at).toLocaleDateString("sv-SE") === today) out.push({ ...q, answered: true, answer: a.answer }); continue; }
        if (q.expiresAt && q.expiresAt < today) continue;
        const ff = from.get(`${d.date}|${q.id}`);
        out.push({ ...q, answered: false, ...(ff ? { foldedFrom: ff } : {}) });
      }
    }
    return out;
  }
  private async readAllDays(): Promise<{ days: DayReview[]; broken: BrokenFile[] }> {
    let names: string[] = [];
    try {
      // merge re-review 3: only YYYY-MM-DD.json is a day. A stray name ("2026-03-05 2.json" — a Finder / sync copy) is
      // skipped here, never read as a second copy of that day and never an error that stops the whole wiki
      names = (await fs.readdir(this.p("days"))).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((n) => DAY_RE.test(n));
    } catch {
      return { days: [], broken: [] };
    }
    const days: DayReview[] = [];
    const broken: BrokenFile[] = [];
    await Promise.all(names.map(async (n) => {
      try {
        const d = await this.readChecked<DayReview>(this.dayFile(n), "day", n, validDay);
        if (d) days.push(d);
      } catch (e) {
        if (e instanceof BrokenPage) broken.push({ kind: "day", slug: n, why: e.why });
        else throw e;
      }
    }));
    broken.sort((a, b) => a.slug.localeCompare(b.slug));
    return { days: days.sort((a, b) => (a.date < b.date ? 1 : -1)), broken };
  }
  /** STRICT (writers). */
  async listDays(): Promise<DayReview[]> {
    const { days, broken } = await this.readAllDays();
    if (broken.length) throw new BrokenPage(broken.map((b) => b.slug), "day");
    return days;
  }
  async listReadableDays(): Promise<DayReview[]> {
    return (await this.readAllDays()).days;
  }
  /** 30 §2.2, readers only: pages with pointed entries and beats showing their daily item's current words. Never written. */
  async resolvedReadablePages(): Promise<WikiPage[]> {
    const idx = dayIndex(await this.listReadableDays());
    return (await this.listReadablePages()).map((pg) => resolvePage(pg, idx));
  }

  async exportMarkdown(): Promise<string> {
    const out: string[] = ["# 我的维基", ""];
    const broken = await this.listBroken();
    if (broken.length) out.push(`> ${brokenHint(broken.map((b) => b.slug))} —— 这些没有导出。`, "");
    const about = (await this.readableAbout()).filter((a) => a.status === "confirmed");
    if (about.length) {
      out.push("## 关于我", "");
      for (const a of about) out.push(`- (${a.kind}) ${a.text}`);
      out.push("");
    }
    for (const pg of await this.resolvedReadablePages()) {
      out.push(`## ${pg.title}`, "");
      if (pg.summary) out.push(pg.summary, "");
      for (const e of pg.timeline.filter((x) => !x.deleted)) out.push(`- **${e.date}** ${e.text}`);
      if (pg.links.length) out.push("", `相关：${pg.links.join("、")}`);
      out.push("");
    }
    return out.join("\n");
  }
}
