import { promises as fs } from "node:fs";
import path from "node:path";
import { NightlyPaths, answerGuard, answerSendable, excludedDays, heldSources, memoryOnly, readJsonStrict, sendScope, type AnswerGuard } from "./nightly";
import { judgeLog, ONCE_LOOKBACK_DAYS, type LogLine, type ReadLogDay } from "./onceReplies";
import { PURGED_QUESTION, type DaySendableCheck, type Question } from "./wikiStore";
import { addDays, type DayTraces, type Trace } from "./traces";
import type { HeldSources } from "./wikiMerge";
import { forModel } from "./dailyReview";
import { isExampleLine } from "./examples";

// docs/gohan/61 §3 step 1, 61-ink-step1-brief §3 items 1/2/3/7/9: may a daily page's item, question or answer be sent to
// the conversation model NOW? Judged per item, source by source, with the nightly's own rules (no second set):
//   · no sources → not sent;
//   · every source must be a record stored for that day (wiki/traces/<day>.json) — purged, never stored, file broken → not sent;
//   · that day's records go through memoryOnly with today's scope (sendScope: a broken consent file → nothing at all); every
//     stored record with that id must survive (answers: answerSendable with answerGuard + heldSources), and none may be a
//     code-only record (dailyReview forModel: team-folder changes);
//   · a Gohan reply (`chat:<conversation>:<at>` stored as "assistant replied") is judged again in the conversation log by
//     judgeLog with today's memory grants: EVERY log line with that (conversation, at) must pass, none found = not sent
//     (catches 「只这一次」 follow-ups stored before 50, and a later memory switch-off). The author's own words are never
//     hidden by judgeLog (onceReplies.ts), so they are not looked up in the log (coordinator 12-11, pending a).
//   · a question: only with sources, all passing the item test on the question's day; the purged stand-in never;
//   · an answer: answerSendable (32 §3), exactly as the nightly judges it.
//   · a day in `excludeDays` (step 4, 「今晚先别写」) sends nothing. Not given → read from the nightly config
//     (excludedDays(), the nightly's own list); a config that can't be read → NO day sends anything (61 step 4 brief §3).
//     Until that read has finished `excluded()` says true for every day: callers await `ready()` first (search() does).
// Anything that fails — a file, the consent store, the guard — reads as "not sent"; nothing is thrown to the caller.
// One instance per search: logs are cached per UTC file, judgeLog per local day, stored records per day; answerGuard and
// heldSources are built at most once, and only when an answer (or a record that is an answer) has to be judged.

// ANSWER_ALONE and qaText moved to wikiStore.ts (B2: search() formats the Q/A; wikiStore must not import this module)
export { ANSWER_ALONE, qaText } from "./wikiStore";

export interface DaySendableOptions {
  /** the data folder (consent.json, wiki/traces, assistant/) */
  dataDir: string;
  /** days whose page sends nothing (61 step 4). Not given: the nightly config's (excludedDays) — unreadable → every day */
  excludeDays?: ReadonlySet<string>;
  /** one UTC log file's lines; default: <dataDir>/assistant/<utcDay>.jsonl ([] when missing, null when unreadable) */
  readLogDay?: ReadLogDay;
  /** a day's stored records; default: <dataDir>/wiki/traces/<day>.json (null when missing; throws when broken) */
  readTraces?: (day: string) => Promise<DayTraces | null>;
  /** judgeLog's look-back (tests) */
  lookback?: number;
}

export interface DaySendable extends DaySendableCheck {
  // (61 step 4 postreview S3-4: no `excludeDays` getter — empty while unread or unreadable, it invited "filter by it" and
  // would let every day out; ask `excluded(day)` after `ready()`)
  ready(): Promise<void>;
  /** the day is excluded (step 4): nothing of it — its items, dated topic entries, entries pointing at its items */
  excluded(day: string): boolean;
  /** an item of `day`'s page: may its text be sent? */
  item(day: string, item: { sources?: unknown }): Promise<boolean>;
  /** a question of `day`'s page: may its text be sent? */
  question(day: string, q: Pick<Question, "text" | "sources"> | string): Promise<boolean>;
  /** an author's answer on `day`'s page (the question's day): may the answer's words be sent? */
  answer(day: string, a: { sources?: unknown }): Promise<boolean>;
  /** 61-ink-step1-brief §3 #6: the projects behind these source ids of `day` — each stored record's `projectId` (not
   * team folders) and the projects a cited Gohan reply had read (`meta.read`). [] when nothing can be read. */
  projects(day: string, sources: unknown): Promise<string[]>;
  /** what was read, for count assertions and the report */
  /** 68 (1c): a topic entry without itemRef cites a stored record that can't be sent now (nightly heldSources) */
  held(sources: unknown): Promise<boolean>;
  readonly stats: { traceReads: number; logReads: number; judgeLogs: number; guards: number };
}

type Scope = Awaited<ReturnType<typeof sendScope>>;
type Guard = AnswerGuard & { held?: HeldSources };

export function createDaySendable(o: DaySendableOptions): DaySendable {
  const p = new NightlyPaths(o.dataDir);
  // 61 step 4: given, or the nightly's list; null = not known (still reading, or the config is unreadable) → every day out
  let excludeDays: ReadonlySet<string> | null = o.excludeDays ?? null;
  const loaded: Promise<void> = o.excludeDays ? Promise.resolve() : excludedDays(p).then((s) => { excludeDays = s; }, () => {});
  const isExcluded = (day: string) => excludeDays === null || excludeDays.has(day);
  const stats = { traceReads: 0, logReads: 0, judgeLogs: 0, guards: 0 };
  const readLog = o.readLogDay ?? defaultReadLogDay(path.join(o.dataDir, "assistant"));
  const readTraces = o.readTraces ?? ((d: string) => readJsonStrict<DayTraces>(p.traces(d)));

  let scopeP: Promise<Scope | null> | undefined;
  const scope = () => (scopeP ??= sendScope(o.dataDir).then((s) => (s.broken ? null : s), () => null));

  // answers only (32 §3): built once, on demand. answerGuard falls back to "every sourceless answer held" with NO
  // answerHeld when a stored file is broken — then an answer with sources can't be judged either: nothing (fail closed).
  let guardP: Promise<Guard | null> | undefined;
  const guard = () => (guardP ??= scope().then(async (s) => {
    if (!s) return null;
    stats.guards++;
    const held = await heldSources(p, s);
    const g = await answerGuard(p, s);
    return g.answerHeld ? { ...g, held } : null;
  }).catch(() => null));

  // 68 (1c, author 12-20 c1): topic entries without itemRef — the nightly's rule for page entries, as is (heldSources:
  // undefined while no project is read-only = nothing held; a project revoked with its records kept is NOT held — the
  // author's choice: revoking stops new collecting, the old stays in use until deleted). Built once, on demand.
  let heldP: Promise<HeldSources | null> | undefined;
  const heldFn = () => (heldP ??= scope().then(async (s) => {
    if (!s) return null;
    return (await heldSources(p, s)) ?? (() => false);
  }).catch(() => null));

  const daysP = new Map<string, Promise<{ day: DayTraces; plain: Set<Trace> } | null>>();
  const stored = (day: string) => {
    let hit = daysP.get(day);
    if (!hit) {
      hit = (async () => {
        stats.traceReads++;
        const d = await readTraces(day);
        if (!d || typeof d !== "object" || !Array.isArray(d.traces)) return null;
        const s = await scope();
        if (!s) return null;
        return { day: d, plain: new Set(memoryOnly(d, s).traces) };
      })().catch(() => null);
      daysP.set(day, hit);
    }
    return hit;
  };

  const files = new Map<string, Promise<LogLine[] | null>>();
  const cachedLog: ReadLogDay = (utc) => {
    let hit = files.get(utc);
    if (!hit) {
      stats.logReads++;
      hit = readLog(utc).catch(() => null);
      files.set(utc, hit);
    }
    return hit;
  };
  const judged = new Map<string, Promise<{ lines: LogLine[]; hidden: boolean[] } | null>>();
  const judge = (day: string, s: Scope) => {
    let hit = judged.get(day);
    if (!hit) {
      stats.judgeLogs++;
      // post-review S2-1: judgeLog reads an unreadable window file (D-1, D, D+1) as empty — fail open for a 「只这一次」 line in
      // it. Here any window file that can't be read makes the whole day unjudgeable: nothing of it is sent.
      const window = new Set([addDays(day, -1), day, addDays(day, 1)]);
      hit = (async () => {
        let unreadable = false;
        const read: ReadLogDay = async (utc) => {
          const lines = await cachedLog(utc);
          if (lines === null && window.has(utc)) unreadable = true;
          return lines;
        };
        const j = await judgeLog(day, s.memory, read, o.lookback ?? ONCE_LOOKBACK_DAYS);
        return unreadable ? null : j;
      })().catch(() => null);
      judged.set(day, hit);
    }
    return hit;
  };

  const authorWords = (t: Trace) => t.source === "assistant" && t.text.startsWith("author said");

  /** one source id of `day`'s page */
  const sourceOk = async (day: string, id: string): Promise<boolean> => {
    const st = await stored(day);
    const s = await scope();
    if (!st || !s) return false;
    const matches = st.day.traces.filter((t) => t.id === id);
    if (!matches.length) return false;
    for (const t of matches) {
      if (!forModel(t)) return false; // team-folder records are code-only (the nightly never sends them either)
      if (t.source === "answer") {
        const g = await guard();
        if (!g || memoryOnly({ ...st.day, traces: [t] }, s, g).traces.length !== 1) return false;
      } else if (!st.plain.has(t)) return false;
    }
    // a Gohan reply (or anything under a chat: id that isn't plainly the author's words): back to the log
    if (!matches.every(authorWords) && (id.startsWith("chat:") || matches.some((t) => t.source === "assistant"))) {
      const m = /^chat:([^:]+):(.+)$/.exec(id);
      if (!m || !Number.isFinite(Date.parse(m[2]!))) return false;
      const j = await judge(day, s);
      if (!j) return false;
      let found = 0;
      for (let i = 0; i < j.lines.length; i++) {
        const e = j.lines[i]!;
        if (e.conversationId !== m[1] || e.at !== m[2]) continue;
        if (j.hidden[i]) return false;
        if (isExampleLine(e)) return false; // 61 step 3 (S2-6): an example turn is never the author's — even if once stored
        found++;
      }
      if (!found) return false;
    }
    return true;
  };

  const allOk = async (day: string, sources: unknown): Promise<boolean> => {
    await loaded;
    if (isExcluded(day)) return false;
    if (!Array.isArray(sources) || !sources.length || !sources.every((x) => typeof x === "string" && x)) return false;
    for (const id of sources as string[]) if (!(await sourceOk(day, id))) return false;
    return true;
  };
  const safe = (f: () => Promise<boolean>) => f().catch(() => false);

  return {
    ready: () => loaded,
    stats,
    excluded: (day) => isExcluded(day),
    projects: (day, sources) => (async () => {
      const st = await stored(day);
      if (!st || !Array.isArray(sources)) return [];
      const ids = new Set(sources.filter((x): x is string => typeof x === "string"));
      const out = new Set<string>();
      for (const t of st.day.traces) {
        if (!ids.has(t.id)) continue;
        if (t.projectId && !t.projectId.startsWith("drive:")) out.add(t.projectId);
        if (Array.isArray(t.meta?.read)) for (const r of t.meta.read) out.add(String(r));
      }
      return [...out];
    })().catch(() => []),
    held: (sources) => (async () => {
      const h = await heldFn();
      if (!h) return true; // consent or a stored file unreadable: what to hold back is unknown — held (fail closed)
      return h(Array.isArray(sources) ? sources.filter((x): x is string => typeof x === "string") : undefined);
    })().catch(() => true),
    item: (day, item) => safe(() => allOk(day, item?.sources)),
    question: (day, q) => safe(async () => {
      if (typeof q === "string" || !q || q.text === PURGED_QUESTION) return false; // legacy string rows carry no sources
      return allOk(day, q.sources);
    }),
    answer: (day, a) => safe(async () => {
      await loaded;
      if (isExcluded(day)) return false;
      const s = await scope();
      if (!s) return false;
      const g = await guard();
      if (!g) return false;
      return answerSendable(a?.sources, day, s, g);
    }),
  };
}

/** The assistant's log as assistant.ts writes it (data/assistant/<UTC date>.jsonl), read the way the nightly reads it
 * (traces.ts assistantSource): unparseable lines skipped, lines without a parseable `at` dropped. */
export function defaultReadLogDay(logDir: string): ReadLogDay {
  return async (d) => {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(logDir, `${d}.jsonl`), "utf8");
    } catch (e: any) {
      return e?.code === "ENOENT" ? [] : null;
    }
    const out: LogLine[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && typeof e === "object" && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))) out.push(e);
    }
    return out;
  };
}
