import { promises as fs } from "node:fs";
import path from "node:path";
import { addDays, authorOwnLine, clean, GENERATED_AUTHOR_PREFIXES, localDay, MAX_TEXT, type DayTraces } from "./traces";
import { isExampleLine } from "./examples";
import { createDaySendable } from "./daySendable";
import { NightlyPaths, readJsonStrict } from "./nightly";

// docs/gohan/61 §3 step 6 (6a), 61-ink-step6-brief §3 「读取」「来源跳转」: what the author herself said on one local day,
// read back from the conversation log (assistant.ts writes data/assistant/<UTC date>.jsonl). Read only.
// Author 12-11, §7 question 2 = a: ONLY the author's own lines — never a Gohan reply, never the 「只这一次」 stand-in.
//   · a line counts when role === "user", it is not a home-page example (isExampleLine), it does not start with a sentence
//     the page or server writes for her (GENERATED_AUTHOR_PREFIXES), it has words, and its `at` is on `day` in the
//     server's time zone (a local day spans up to three UTC files: D-1, D, D+1 are read);
//   · judgeLog is not used: it never hides the author's own words (onceReplies.ts), and no reply leaves here;
//   · a day excluded by 「今晚先别写」 (step 4, 3a) gives nothing — asked of the nightly's own list every time (today too);
//     a config that can't be read counts as every day excluded (createDaySendable → excluded());
//   · if any of the three files can't be read (not merely missing), the whole day is 「读不了」 — never a partial day;
//   · every text goes through traces.ts `clean` (the nightly's masks) — WORDS_TEXT_MAX on the day page, MAX_TEXT (600)
//     for one quoted line (authorLineAt), the same function;
//   · no cache: a fresh read per call, so a change to the excluded days shows at once;
//   · what leaves: {date, total, lines: [{anchor, time, text}], next?, state?} — no conversation id, trace id or path.
//     The anchor is the line's local time HHMMSS (a second line in the same second gets "-2", "-3"…), given by the server.

export const WORDS_PAGE = 50;
export const WORDS_TEXT_MAX = 2000;
export const ANCHOR_RE = /^\d{6}(?:-\d{1,4})?$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type WordsState = "excluded" | "unreadable" | "gone";
export interface WordLine { anchor: string; time: string; text: string }
export interface DayWords { date: string; total: number; lines: WordLine[]; next?: string; state?: WordsState }

interface RawLine { role?: unknown; conversationId?: unknown; at: string; text?: unknown; example?: unknown }
interface OwnLine { conv: string; at: string; raw: string; anchor: string; time: string }

const two = (n: number) => String(n).padStart(2, "0");
const hhmmss = (at: string) => { const d = new Date(at); return `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`; };
const hhmm = (at: string) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const generated = (t: string) => GENERATED_AUTHOR_PREFIXES.some((g) => t.trimStart().startsWith(g));

/** one read of a log file: its text, null when it doesn't exist, "unreadable" otherwise */
type FileRead = Promise<string | null | { unreadable: true }>;
const readLogFile = (file: string): FileRead => fs.readFile(file, "utf8").catch((e: any) => (e?.code === "ENOENT" ? null : { unreadable: true as const }));

/** The three UTC files around `day`: "unreadable" when any can't be read, "gone" when none exists. `files`: a cache by file
 * name for ONE request (post-review S3-16: sourceMarks reads neighbouring days, which share files) — never kept longer. */
async function readWindow(logDir: string, day: string, files?: Map<string, FileRead>): Promise<{ state?: "unreadable" | "gone"; lines: RawLine[] }> {
  const lines: RawLine[] = [];
  let missing = 0;
  for (const d of [addDays(day, -1), day, addDays(day, 1)]) {
    const file = path.join(logDir, `${d}.jsonl`);
    let read = files?.get(file);
    if (!read) { read = readLogFile(file); files?.set(file, read); }
    const raw = await read;
    if (raw === null) { missing++; continue; }
    if (typeof raw !== "string") return { state: "unreadable", lines: [] };
    for (const l of raw.split("\n")) {
      if (!l.trim()) continue;
      let e: any;
      try { e = JSON.parse(l); } catch { continue; } // a torn line is skipped, never repaired
      if (e && typeof e === "object" && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))) lines.push(e);
    }
  }
  return missing === 3 ? { state: "gone", lines } : { lines };
}

/** is this log line one of the author's own sentences on `day`? */
const ownOn = (e: RawLine, day: string): boolean =>
  e.role === "user" && !isExampleLine(e) && typeof e.text === "string" && !!e.text.trim() && !generated(e.text) && localDay(e.at) === day;

/** the author's own lines of `day`, in time order, with their anchors */
function ownLines(lines: RawLine[], day: string): OwnLine[] {
  const own = lines.filter((e) => ownOn(e, day)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const seen = new Map<string, number>();
  return own.map((e) => {
    const base = hhmmss(e.at);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { conv: typeof e.conversationId === "string" ? e.conversationId : "", at: e.at, raw: String(e.text), anchor: n > 1 ? `${base}-${n}` : base, time: hhmm(e.at) };
  });
}

/** is `day` excluded right now (fresh read of the nightly config; unreadable → excluded)? */
async function excludedNow(dataDir: string, day: string, excludeDays?: ReadonlySet<string>): Promise<boolean> {
  const s = createDaySendable({ dataDir, ...(excludeDays ? { excludeDays } : {}) });
  await s.ready();
  return s.excluded(day);
}

export interface ReadWordsOptions {
  /** the lines after this anchor (the next page) */
  after?: string;
  /** every line from the first through the page holding this anchor (an old link, a source jump) */
  around?: string;
  /** lines per page (WORDS_PAGE) */
  limit?: number;
  /** tests: the excluded days instead of the nightly config's */
  excludeDays?: ReadonlySet<string>;
}

/** 「那天你说的话」: the author's own lines of local `day`, a page at a time (no 200 cap: `next` leads on). */
export async function readDayWords(dataDir: string, day: string, o: ReadWordsOptions = {}): Promise<DayWords> {
  if (!DAY_RE.test(day)) throw new Error("bad date");
  if (await excludedNow(dataDir, day, o.excludeDays)) return { date: day, total: 0, lines: [], state: "excluded" };
  const w = await readWindow(path.join(dataDir, "assistant"), day);
  if (w.state === "unreadable") return { date: day, total: 0, lines: [], state: "unreadable" };
  const all = ownLines(w.lines, day);
  if (w.state === "gone" && !all.length) return { date: day, total: 0, lines: [], state: "gone" };
  const limit = Math.max(1, Math.min(o.limit ?? WORDS_PAGE, 500));
  let from = 0, to = Math.min(all.length, limit);
  if (o.after !== undefined) {
    const i = all.findIndex((l) => l.anchor === o.after);
    if (i < 0) return { date: day, total: all.length, lines: [] };
    from = i + 1; to = Math.min(all.length, from + limit);
  } else if (o.around !== undefined) {
    const i = all.findIndex((l) => l.anchor === o.around);
    if (i >= 0) to = Math.min(all.length, (Math.floor(i / limit) + 1) * limit);
  }
  const page = all.slice(from, to);
  return {
    date: day,
    total: all.length,
    lines: page.map((l) => ({ anchor: l.anchor, time: l.time, text: clean(l.raw, WORDS_TEXT_MAX) })),
    ...(to < all.length && page.length ? { next: page[page.length - 1]!.anchor } : {}),
  };
}

/** B2 (server only — never sent to the page as is): the ONE author line of conversation `conv` at instant `at` on `day`,
 * cleaned with the quote cap (MAX_TEXT). null unless: the day is not excluded, its three files are readable, exactly one
 * line with that (conv, at) is the author's, no Gohan line shares that instant, and it is her own words on that day. */
export async function authorLineAt(dataDir: string, day: string, conv: string, at: string, o: { excludeDays?: ReadonlySet<string> } = {}): Promise<WordLine | null> {
  if (!DAY_RE.test(day) || !conv || !Number.isFinite(Date.parse(at))) return null;
  if (await excludedNow(dataDir, day, o.excludeDays)) return null;
  const w = await readWindow(path.join(dataDir, "assistant"), day);
  if (w.state === "unreadable") return null;
  const same = w.lines.filter((e) => e.conversationId === conv && e.at === at);
  if (same.length !== 1 || same.some((e) => e.role !== "user")) return null;
  if (!ownOn(same[0]!, day)) return null;
  const hit = ownLines(w.lines, day).find((l) => l.conv === conv && l.at === at);
  return hit ? { anchor: hit.anchor, time: hit.time, text: clean(hit.raw, MAX_TEXT) } : null;
}

// ---- 来源跳转 (brief §3): what a 「对话」 source of a page can do ----
/** own: the author's own words · shown: it is in 「那天你说的话」 now · why: when not shown —
 *  excluded (「今晚先别写」) · unreadable (the log can't be read) · gone (that day's log is not on this computer at all) ·
 *  missing (B4, design F1: the day's log is here, this one line is no longer in it) ·
 *  gohan (a Gohan reply) · notyours (a page-written sentence or an example). date/anchor/time only when shown (date also
 *  when own: the jump goes to that day). No conversation id in the mark. */
export type MarkWhy = "excluded" | "unreadable" | "gone" | "missing" | "gohan" | "notyours";
export interface SourceMark { own: boolean; shown: boolean; why?: MarkWhy; date?: string; anchor?: string; time?: string }

const CHAT_RE = /^chat:([^:]+):(.+)$/;

/** Marks for the `chat:` source ids among `ids` (others are left out). A fresh read per call: each log file is read once in
 * the call (S3-16), nothing is kept across calls. */
export async function sourceMarks(dataDir: string, ids: readonly unknown[], o: { excludeDays?: ReadonlySet<string> } = {}): Promise<Record<string, SourceMark>> {
  const out: Record<string, SourceMark> = {};
  const byDay = new Map<string, { id: string; conv: string; at: string }[]>();
  for (const id of new Set(ids)) {
    if (typeof id !== "string") continue;
    const m = CHAT_RE.exec(id);
    if (!m || !/^\d{4}-\d{2}-\d{2}T/.test(m[2]!) || !Number.isFinite(Date.parse(m[2]!))) continue;
    const day = localDay(m[2]!);
    byDay.set(day, [...(byDay.get(day) ?? []), { id, conv: m[1]!, at: m[2]! }]);
  }
  if (!byDay.size) return out;
  const s = createDaySendable({ dataDir, ...(o.excludeDays ? { excludeDays: o.excludeDays } : {}) });
  await s.ready();
  const files = new Map<string, FileRead>();
  for (const [day, srcs] of byDay) {
    const excluded = s.excluded(day);
    const w = await readWindow(path.join(dataDir, "assistant"), day, files);
    const own = w.state === "unreadable" ? [] : ownLines(w.lines, day);
    let stored: DayTraces | null | undefined;
    const storedSays = async (id: string): Promise<"own" | "gohan" | null> => {
      if (stored === undefined) stored = await readJsonStrict<DayTraces>(new NightlyPaths(dataDir).traces(day)).catch(() => null);
      const t = Array.isArray(stored?.traces) ? stored!.traces.find((x) => x.id === id) : undefined;
      if (!t || typeof t.text !== "string") return null;
      return authorOwnLine(t.text) ? "own" : t.text.startsWith("assistant replied") ? "gohan" : null;
    };
    for (const { id, conv, at } of srcs) {
      const same = w.lines.filter((e) => e.conversationId === conv && e.at === at);
      if (w.state !== "unreadable" && same.length) {
        const users = same.filter((e) => e.role === "user");
        if (!users.length) { out[id] = { own: false, shown: false, why: "gohan" }; continue; }
        const hit = users.length === 1 && same.length === 1 ? own.find((l) => l.conv === conv && l.at === at) : undefined;
        if (!hit) { out[id] = { own: false, shown: false, why: "notyours" }; continue; }
        out[id] = excluded ? { own: true, shown: false, why: "excluded", date: day } : { own: true, shown: true, date: day, anchor: hit.anchor, time: hit.time };
        continue;
      }
      // not in the log (cleaned up, another computer) or the log can't be read: the stored record says whose it was
      const says = await storedSays(id);
      const why: MarkWhy = excluded ? "excluded" : w.state === "unreadable" ? "unreadable" : w.state === "gone" ? "gone" : "missing";
      out[id] = says === "own" ? { own: true, shown: false, why, date: day } : says === "gohan" ? { own: false, shown: false, why: "gohan" } : { own: false, shown: false, why: w.state === "unreadable" ? "unreadable" : w.state === "gone" ? "gone" : "missing" };
    }
  }
  return out;
}

/** every `chat:` id under a `sources` / `summarySources` list anywhere in `v` (a day or page response) */
export function chatSourceIds(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(v)) for (const x of v) chatSourceIds(x, out);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      if (/^(sources|summarySources)$/.test(k) && Array.isArray(x)) { for (const s of x) if (typeof s === "string" && s.startsWith("chat:")) out.add(s); }
      else chatSourceIds(x, out);
    }
  return out;
}
