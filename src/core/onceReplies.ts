import { addDays } from "./traces";

// docs/gohan/50 §2.2: the ONE rule for "which assistant replies may hold content the author allowed only once" — used by
// the nightly (traces.ts assistantSource) and by 「看文字」 (todayLog.ts), so the two can't drift apart.
//   · a reply that read a project not in `granted` (a 「只这一次」 read) is one;
//   · a reply logged before `read` existed that put a note on screen is one (the note may hold project content);
//   · `read` is per turn but the conversation keeps what it read (assistant.ts history), so a follow-up can repeat it with
//     `read: []` — once a conversation has such a reply, every LATER assistant reply of that conversation is one too.
// The author's own words are never hidden by this rule.
// `granted` differs by caller, on purpose (50 review M1): the nightly passes the projects whose MEMORY is on
// (nightly.ts buildSources → memoryProjects), 「看文字」 the projects allowed for good (grantedProjects). So the nightly is
// stricter: a project the author may read but whose memory is off also drops its reply and the follow-ups from the wiki,
// while the author still sees them in 「看文字」.

export interface LogLine { role?: unknown; conversationId?: unknown; read?: unknown; note?: unknown; at?: unknown }

/** `lines` must be in time order and include each conversation's earlier lines (see `judgeLog`); every line counts,
 * whatever its text. Returns, line by line, whether it must not be shown or kept. */
export function onceHidden(lines: readonly LogLine[], granted: ReadonlySet<string>): boolean[] {
  const onceConversations = new Set<string>();
  return lines.map((e) => {
    if (e.role !== "assistant") return false;
    const conv = typeof e.conversationId === "string" ? e.conversationId : "";
    const once = Array.isArray(e.read) ? e.read.some((id: unknown) => !granted.has(String(id))) : !!e.note;
    if (once && conv) onceConversations.add(conv);
    return once || (!!conv && onceConversations.has(conv));
  });
}

/** How many UTC files before the window are read, at most, to find where a conversation began. */
export const ONCE_LOOKBACK_DAYS = 30;

/** One UTC log file's lines (objects with a parseable `at`); [] when the file doesn't exist, null when it couldn't be read. */
export type ReadLogDay = (utcDay: string) => Promise<LogLine[] | null>;

const convOf = (e: LogLine) => (typeof e.conversationId === "string" && e.conversationId ? e.conversationId : "");

/** The lines around local `day` (UTC files D-1..D+1) plus the earlier lines of the conversations in them, in time order,
 * and which must be hidden. Callers keep only `day`'s lines.
 * 50 review I1: a conversation is one server session (conversationId = session id), which ends only after 6 hours IDLE
 * (actions.ts Sessions, ttlMs) — not at an age — and the page keeps its id for the tab's life, so a conversation can run
 * for days. Its 「只这一次」 read may be in a file before D-1. So the files before the window are read one by one, D-2
 * backwards, following only the conversations still open, and reading stops at the first file that has none of them.
 * Why that stop is right: a live session gets no older than 6 hours without a line — the only routes that renew it
 * (POST /api/assistant/turn, POST /api/clips/read) go on to log the author's line (assistant.ts turnNow) — so a
 * conversation has a line in every UTC file between its first line and its last; a file without it is before it began.
 * Fail closed: when that can't be shown — ONCE_LOOKBACK_DAYS files read and some conversation still goes on, or a file
 * that couldn't be read — every assistant reply of the conversations still open is hidden. */
export async function judgeLog(day: string, granted: ReadonlySet<string>, readDay: ReadLogDay, lookback = ONCE_LOOKBACK_DAYS): Promise<{ lines: LogLine[]; hidden: boolean[] }> {
  const lines: LogLine[] = [];
  for (const d of [addDays(day, -1), day, addDays(day, 1)]) lines.push(...((await readDay(d)) ?? []));
  const back = await readBack(day, new Set(lines.map(convOf).filter(Boolean)), readDay, lookback);
  const all = [...back.lines, ...lines].sort((a, b) => Date.parse(String(a.at)) - Date.parse(String(b.at)));
  const hidden = onceHidden(all, granted).map((h, i) => h || (all[i]!.role === "assistant" && back.failClosed.has(convOf(all[i]!))));
  return { lines: all, hidden };
}

async function readBack(day: string, open: Set<string>, readDay: ReadLogDay, lookback: number): Promise<{ lines: LogLine[]; failClosed: Set<string> }> {
  const lines: LogLine[] = [];
  for (let k = 2; k <= lookback + 1 && open.size; k++) {
    const got = await readDay(addDays(day, -k));
    if (got === null) return { lines, failClosed: open }; // can't tell where they began
    const still = new Set<string>();
    for (const e of got) if (open.has(convOf(e))) { lines.push(e); still.add(convOf(e)); }
    open = still;
  }
  return { lines, failClosed: open }; // empty unless the cap was reached with a conversation still going
}
