import { promises as fs } from "node:fs";
import path from "node:path";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";
import { isExampleLine } from "./examples";

// THE BASELINE WEEK (PLAN_DOCS §7 #2b, approved 2026-10-30): the mission "one front door for my day"
// is measured as the share of the day's jobs that START in Jarvis. Jobs done elsewhere aren't in any
// log, so the author taps a tiny daily tally (查/记/约/写/回); jobs started in Jarvis are classified
// from the assistant log by a fixed, documented keyword rule. "Right first time" comes from the
// action log: executed, not undone within 10 minutes.

export const JOBS = ["查", "记", "约", "写", "回"] as const;
export type Job = (typeof JOBS)[number] | "其他";

// Fixed taxonomy rule (first match wins). Kept deliberately simple and visible — the point is a
// stable week-over-week number, not perfect classification.
const RULES: [Job, RegExp][] = [
  ["记", /记住|记一下|记下|帮我记|别忘|存一下|保存/],
  ["约", /约|会议|开.{0,2}会|见面|日程|日历|安排.*(时间|会)|提醒我|meet/i],
  ["回", /回复|回一下|回他|回她|回信|回消息|reply/i],
  ["写", /写|起草|草稿|文档|整理成|总结成|draft/i],
  ["查", /查|找|搜|看看|看一下|什么|哪|怎么|多少|是不是|有没有|做了|进展|\?|？/],
];
export function classify(text: string): Job {
  const t = String(text || "");
  if (/^（练习结束|^（我(不)?允许/.test(t)) return "其他"; // system-ish turns, not the author's jobs
  for (const [job, re] of RULES) if (re.test(t)) return job;
  return "其他";
}

export interface Tally {
  date: string;
  counts: Record<(typeof JOBS)[number], number>;
  updated: string;
}
const empty = (date: string): Tally => ({ date, counts: { 查: 0, 记: 0, 约: 0, 写: 0, 回: 0 }, updated: "" });

export class BaselineStore {
  constructor(private readonly dir: string) {}
  private file(date: string) {
    return path.join(this.dir, `${date}.json`);
  }
  async get(date: string): Promise<Tally> {
    return (await readJsonStrict<Tally>(this.file(date))) ?? empty(date);
  }
  async bump(date: string, job: string, delta: 1 | -1): Promise<Tally> {
    if (!(JOBS as readonly string[]).includes(job)) throw new Error(`unknown job ${job}`);
    const t = await this.get(date);
    t.counts[job as (typeof JOBS)[number]] = Math.max(0, t.counts[job as (typeof JOBS)[number]] + delta);
    t.updated = new Date().toISOString();
    await writeJsonAtomic(this.file(date), t);
    return t;
  }
}

const localDay = (iso: string) => new Date(iso).toLocaleDateString("sv-SE");

/** The author's turns in the assistant log on a local day (the log is per UTC-ish file: read ±1 day). */
async function authorTurns(logDir: string, day: string): Promise<{ at: number; text: string }[]> {
  const out: { at: number; text: string }[] = [];
  for (const d of [day, new Date(new Date(`${day}T12:00:00`).getTime() + 86400000).toISOString().slice(0, 10), new Date(new Date(`${day}T12:00:00`).getTime() - 86400000).toISOString().slice(0, 10)]) {
    const raw = await fs.readFile(path.join(logDir, `${d}.jsonl`), "utf8").catch(() => "");
    for (const l of raw.split("\n")) {
      if (!l) continue;
      try {
        const e = JSON.parse(l);
        if (e.role === "user" && e.at && localDay(e.at) === day && !isExampleLine(e)) out.push({ at: Date.parse(e.at), text: e.text });
      } catch {}
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

const zero = (): Record<Job, number> => ({ 查: 0, 记: 0, 约: 0, 写: 0, 回: 0, 其他: 0 });

/** Jobs started in Jarvis on a local day: the author's turns in the assistant log, classified. */
export async function jarvisJobs(logDir: string, day: string): Promise<Record<Job, number>> {
  const out = zero();
  for (const t of await authorTurns(logDir, day)) out[classify(t.text)]++;
  return out;
}

/** The same, counted per SESSION (turns ≤ 5 min apart; RFC-007 review R1 — a 5-turn exchange is one job,
 * like one tap of the tally). A session's job = its first turn that isn't 其他. */
export async function jarvisSessionJobs(logDir: string, day: string, gapMs = 5 * 60_000): Promise<Record<Job, number>> {
  const out = zero();
  let job: Job | null = null, last = -Infinity;
  for (const t of await authorTurns(logDir, day)) {
    if (t.at - last > gapMs) { if (job) out[job]++; job = "其他"; }
    if (job === "其他") job = classify(t.text);
    last = t.at;
  }
  if (job) out[job]++;
  return out;
}

/** "Right first time": actions executed (click or always-allowed) and not undone within 10 minutes. */
export async function rightFirstTime(actionsDir: string, days: Set<string>): Promise<{ executed: number; undone: number }> {
  const raw = await fs.readFile(path.join(actionsDir, "log.jsonl"), "utf8").catch(() => "");
  const ev = raw.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  let executed = 0, undone = 0;
  ev.forEach((e: any, i: number) => {
    if (e.event !== "executed" || !days.has(localDay(e.at))) return;
    executed++;
    const t = Date.parse(e.at);
    if (ev.slice(i + 1).some((u: any) => u.event === "undone" && u.action === e.action && u.sessionId === e.sessionId && Date.parse(u.at) - t <= 10 * 60_000)) undone++;
  });
  return { executed, undone };
}

/** PLAN_RELIABILITY §3.4 — "right first time" by the definition (PLAN_DOCS §9): executed, not undone within 10 min, not
 * revised within N. Only `executed` lines that carry an `execRef` (logged since P3); matching is by HMAC refs, never by
 * action name. An execution whose window hasn't closed yet is "immature" and not counted. */
export const UNDO_MS = 10 * 60_000;
export const REVISE_MS = 30 * 60_000;
export interface RightFirst {
  executed: number; undone: number; revised: number; affected: number; immature: number; pct: number | null;
  byAction: Record<string, { executed: number; undone: number; revised: number; immature: number }>;
}
export async function rightFirstTimeV2(actionsDir: string, days: Set<string>, now = Date.now()): Promise<RightFirst> {
  const raw = await fs.readFile(path.join(actionsDir, "log.jsonl"), "utf8").catch(() => "");
  const ev: any[] = raw.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  // an execution that was undone (any time) can't count as someone else's revise (draft A → B, undo B → A was right)
  const undoneAt = new Map<string, number>();
  for (const u of ev) if (u.event === "undone" && u.execRef && !undoneAt.has(u.execRef)) undoneAt.set(u.execRef, Date.parse(u.at));
  const out: RightFirst = { executed: 0, undone: 0, revised: 0, affected: 0, immature: 0, pct: null, byAction: {} };
  ev.forEach((e, i) => {
    if (e.event !== "executed" || !e.execRef || !days.has(localDay(e.at))) return;
    const t = Date.parse(e.at);
    const a = (out.byAction[e.action] ??= { executed: 0, undone: 0, revised: 0, immature: 0 });
    if (now < t + (e.target ? Math.max(UNDO_MS, REVISE_MS) : UNDO_MS)) { out.immature++; a.immature++; return; }
    const u = undoneAt.get(e.execRef);
    const undone = u != null && u - t <= UNDO_MS;
    const revised = !!e.target && ev.slice(i + 1).some((l) => l.target === e.target && Date.parse(l.at) - t <= REVISE_MS && Date.parse(l.at) >= t &&
      ((l.event === "executed" && l.execRef && l.execRef !== e.execRef && !undoneAt.has(l.execRef)) || l.event === "edited"));
    out.executed++; a.executed++;
    if (undone) { out.undone++; a.undone++; }
    if (revised) { out.revised++; a.revised++; }
    if (undone || revised) out.affected++;
  });
  out.pct = out.executed ? Math.round((100 * (out.executed - out.affected)) / out.executed) : null;
  return out;
}

type Share = Record<(typeof JOBS)[number] | "all", { jarvis: number; elsewhere: number; pct: number | null }>;
export interface WeekReport {
  days: { date: string; jarvis: Record<Job, number>; jarvisSessions: Record<Job, number>; elsewhere: Tally["counts"] }[];
  share: Share; // per author turn (the original rule)
  shareSessions: Share; // per Jarvis session (R1) — the comparable one
  /** the OLD rule (undone within 10 min, matched by action + session) over ALL executed lines — comparable with the
   * baseline week 10-30 → 11-05; an upper bound */
  rightFirst: { executed: number; undone: number; pct: number | null };
  /** the definition (§3.4), lines logged since P3 only */
  rightFirstNew: RightFirst;
}

export async function weekReport(dataDir: string, endDay: string, n = 7): Promise<WeekReport> {
  const store = new BaselineStore(path.join(dataDir, "baseline"));
  const days: WeekReport["days"] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(new Date(`${endDay}T12:00:00`).getTime() - i * 86400000).toLocaleDateString("sv-SE");
    const logDir = path.join(dataDir, "assistant");
    days.push({ date: d, jarvis: await jarvisJobs(logDir, d), jarvisSessions: await jarvisSessionJobs(logDir, d), elsewhere: (await store.get(d)).counts });
  }
  const shareOf = (key: "jarvis" | "jarvisSessions") => {
    const share = {} as Share;
    let J = 0, E = 0;
    for (const job of JOBS) {
      const j = days.reduce((a, d) => a + d[key][job], 0);
      const e = days.reduce((a, d) => a + d.elsewhere[job], 0);
      J += j; E += e;
      share[job] = { jarvis: j, elsewhere: e, pct: j + e ? Math.round((100 * j) / (j + e)) : null };
    }
    share.all = { jarvis: J, elsewhere: E, pct: J + E ? Math.round((100 * J) / (J + E)) : null };
    return share;
  };
  const rf = await rightFirstTime(path.join(dataDir, "actions"), new Set(days.map((d) => d.date)));
  const rfNew = await rightFirstTimeV2(path.join(dataDir, "actions"), new Set(days.map((d) => d.date)));
  return { days, share: shareOf("jarvis"), shareSessions: shareOf("jarvisSessions"), rightFirst: { ...rf, pct: rf.executed ? Math.round((100 * (rf.executed - rf.undone)) / rf.executed) : null }, rightFirstNew: rfNew };
}
