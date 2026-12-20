import { promises as fs } from "node:fs";
import path from "node:path";
import { readJsonStrict } from "./jsonFile";
import {
  CONSENT_UNREADABLE, NO_ANTHROPIC_KEY, NightlyPaths, datesToScan, excludedDaysOf, nightStateFile, readConfig,
  type NightState, type NightlyConfig, type RunRecord,
} from "./nightly";
import { addDays, localDay } from "./traces";
import { BILLING, CREDIT } from "./providerError";

// docs/gohan/61 step 4 (B2; prereview §2 §3 §6): what the nightly really did, in plain words — ONE output for both pages
// (烂笔头 home and 设置 · 记忆), from what is on disk: the run records, the day pages, the config, nightly/state.json's
// lastPlainRun and the lock. Nothing is made up: a day with no record says nothing, a time we can't know isn't written,
// and the raw error text never reaches a page (providerError.ts:2) — only a kind and an HTTP status code.
//   · written: a day page with Gohan's review (the page decides, not the record's status — review S2-1)
//   · waiting for a retry: failed / collected / an interrupted write, in the next plain run's window, on or after
//     enabledOn, not excluded (S1-4: a day outside it is "not written automatically any more")
//   · undone; running (the lock's process is alive — S2-3); the config unreadable (its own state, never "no excluded days")

export type Cause = "no-key" | "bad-key" | "credit" | "consent" | "other";
export type Why = "review" | "source" | "interrupted" | "collected";
export interface PendingDay { date: string; why: Why; cause: Cause; status?: number; sources?: string[] }
export interface PlainLink { label: string; href: string }
export interface PlainLine { key: string; text: string; link?: PlainLink; alert?: boolean }
export type TodayState = "written" | "empty" | "failed" | "running" | "pending" | "excluded" | "broken";
export interface NightlyPlain {
  today: string;
  /** "12 月 11 日" — the calendar day the buttons act on (decision 4) */
  todayLabel: string;
  configBroken: boolean;
  running: boolean;
  latest: { date: string; items: number; late: boolean } | null;
  retry: PendingDay[];
  lost: PendingDay[];
  undone: string[];
  excluded: string[];
  todayState: TodayState;
  /** today's own failure, when it has a cause a person can act on (the home's big card) */
  todayCause?: { text: string; link?: PlainLink };
  /** a problem with the job that the lines above don't already explain (S1-7, S2-8) */
  trouble: boolean;
  /** the lines both pages show, in order; a link with href "#details" means "this page's 详情" */
  lines: PlainLine[];
  /** 设置 · 详情 only: kinds, status codes and terminal commands — never the raw error */
  details: string[];
}
export interface NightFacts {
  today: string;
  config: NightlyConfig | null;
  configBroken: boolean;
  runs: RunRecord[];
  /** day → number of items, for each day page with Gohan's review */
  pages: Record<string, number>;
  lastPlainRun: { at: string; dates: string[] } | null;
  lockAlive: boolean;
  /** "HH:MM", the nightly's hour (schedule `next`); default 23:00 */
  nightAt?: string;
}
export interface HealthIn { ok: boolean; level: string; cause?: string }

/** How far back the pages still mention a day that is lost or undone (the retry window is 8 days; one more week). */
export const RECENT_DAYS = 14;
export const RECOVERED = "recovered from an interrupted write";

// ---- the cause of a failed review (prereview §3): only what the stored string can confirm ----
const STATUS = /^(\d{3}) /;
export function classifyError(err: string | undefined): { cause: Cause; status?: number } {
  const text = String(err ?? "");
  if (text === NO_ANTHROPIC_KEY) return { cause: "no-key" };
  if (text === CONSENT_UNREADABLE) return { cause: "consent" };
  const m = STATUS.exec(text);
  const status = m ? Number(m[1]) : undefined;
  const s = status !== undefined ? { status } : {};
  if (status === 401 || /authentication_error/.test(text)) return { cause: "bad-key", ...s };
  if (status === 402 || CREDIT.test(text)) return { cause: "credit", ...s };
  return { cause: "other", ...s };
}

// ---- dates in plain words ----
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const monthDay = (d: string) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;
export function dayLabel(d: string, today: string): string {
  if (d === today) return "今天";
  if (d === addDays(today, -1)) return "昨天";
  for (let i = 2; i <= 6; i++) if (d === addDays(today, -i)) return WEEK[new Date(`${d}T12:00:00`).getDay()]!;
  return monthDay(d);
}
export function daysLabel(dates: string[], today: string): string {
  const ds = [...dates].sort();
  if (ds.length <= 3) return ds.map((d) => dayLabel(d, today)).join("、");
  return `${dayLabel(ds[0]!, today)}到${dayLabel(ds[ds.length - 1]!, today)}这 ${ds.length} 天`;
}

// ---- source names (run record errors are "<source name>: <message>", nightly.ts processDay) ----
export function sourceLabel(name: string): string {
  if (name === "calendar") return "日历";
  if (name === "codex") return "Codex 记录";
  if (name === "gohan-tasks") return "交给 Gohan 的任务";
  if (name === "drive") return "团队文件";
  if (name === "assistant") return "和 Gohan 的对话";
  if (name === "practice") return "口语练习";
  if (name === "answers") return "你的回答";
  if (name === "marks") return "书签";
  if (name.startsWith("claude-code:")) return `「${name.slice(12)}」的 Claude Code 记录`;
  if (name.startsWith("git:")) return `「${name.slice(4)}」的项目提交`;
  return "有一处记录";
}
const sourcesOf = (r: RunRecord) => [...new Set((r.errors ?? []).map((e) => { const i = e.indexOf(": "); return sourceLabel(i > 0 ? e.slice(0, i) : e); }))];

const CONNECT: PlainLink = { label: "去连接", href: "/connections#keys" };
const DETAILS: PlainLink = { label: "详情", href: "#details" };
const KNOWN: Record<Exclude<Cause, "other">, { why: string; then: string; link: PlainLink }> = {
  "no-key": { why: "没找到 AI 密钥", then: "连上以后", link: CONNECT },
  "bad-key": { why: "AI 密钥不能用了", then: "重新连上以后", link: CONNECT },
  credit: { why: "AI 账户余额不足", then: "充值以后", link: { label: "去充值", href: BILLING.anthropic } },
  consent: { why: "授权记录读不了", then: "修好以后", link: { label: "去修复", href: "/connections#status" } },
};
function kindText(p: PendingDay): string {
  if (p.why === "source") return `有记录读不了：${(p.sources ?? []).join("、")}`;
  if (p.why === "interrupted") return "写到一半停了";
  if (p.why === "collected") return "只收集了记录，还没写";
  return p.cause === "other" ? "其他原因" : KNOWN[p.cause].why;
}

/** What one run record means for its day (undefined = nothing to say). */
function pendingOf(r: RunRecord, lockAlive: boolean): PendingDay | "running" | undefined {
  if (r.status === "failed") return { date: r.date, why: "source", cause: "other", sources: sourcesOf(r) };
  if (r.status === "writing") return lockAlive ? "running" : { date: r.date, why: "interrupted", cause: "other" };
  if (r.status !== "collected") return undefined;
  // S3-1: a crash leaves the review of an EARLIER failure on the record — never its cause now
  if (r.reason === RECOVERED) return { date: r.date, why: "interrupted", cause: "other" };
  if (r.review?.error) return { date: r.date, why: "review", ...classifyError(r.review.error) };
  return { date: r.date, why: "collected", cause: "other" };
}

/** "HH:MM" from the schedule's `next` ("YYYY-MM-DD HH:MM" or "HH:MM"); anything else → 23:00 */
export function hourOf(next: string | undefined): string {
  const m = /(?:^|\s)(\d{1,2}):(\d{2})$/.exec(String(next ?? ""));
  return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : "23:00";
}
/** Tonight's run (at or after the nightly's hour, today) has happened — an earlier run today (a catch-up on wake, a manual
 * one) doesn't count: tonight's still comes (postreview S3-1). */
export function ranTonight(f: Pick<NightFacts, "today" | "lastPlainRun" | "nightAt">): boolean {
  if (!f.lastPlainRun) return false;
  const at = new Date(f.lastPlainRun.at);
  return localDay(at) === f.today && at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) >= (f.nightAt ?? "23:00");
}
/** The days the next plain run will read (nightDates' window, from the day that run belongs to): tomorrow's once tonight's
 * has run or tonight is paused (pausedUntil — the whole night stops), else tonight's. */
export function retryWindow(f: Pick<NightFacts, "today" | "config" | "lastPlainRun" | "nightAt">): Set<string> {
  const pausedTonight = !!f.config?.pausedUntil && f.today <= f.config.pausedUntil;
  const next = ranTonight(f) || pausedTonight ? addDays(f.today, 1) : f.today;
  const on = f.config?.enabledOn && /^\d{4}-\d{2}-\d{2}$/.test(f.config.enabledOn) ? f.config.enabledOn : null;
  return new Set(datesToScan(next).filter((d) => !on || d >= on));
}

export function nightlyPlain(f: NightFacts, health?: HealthIn | null): NightlyPlain {
  const today = f.today, todayLabel = monthDay(today);
  let excluded: Set<string> | null = null;
  try { if (f.config && !f.configBroken) excluded = excludedDaysOf(f.config); } catch { excluded = null; }
  const base = { today, todayLabel, retry: [] as PendingDay[], lost: [] as PendingDay[], undone: [] as string[], trouble: false };
  if (!excluded) {
    // the brief §4: an unreadable config is its own state — never "no excluded days" (nothing is written or sent then)
    return { ...base, configBroken: true, running: f.lockAlive, latest: null, excluded: [], todayState: "broken",
      lines: [{ key: "broken", text: "整理设置读不了", link: DETAILS, alert: true }],
      details: ["整理设置（nightly/config.json）读不了。修好之前每晚不整理，搜索也不送日记。"] };
  }
  const since = addDays(today, -RECENT_DAYS);
  const window = retryWindow(f);
  const byDate = new Map(f.runs.map((r) => [r.date, r]));
  const hasPage = (d: string) => f.pages[d] !== undefined;
  // latest written: by DATE (decision 1); "补上了" when it was written more than a day after that day
  const latestDate = Object.keys(f.pages).sort().reverse()[0];
  let latest: NightlyPlain["latest"] = null;
  if (latestDate) {
    const at = byDate.get(latestDate)?.review?.at;
    latest = { date: latestDate, items: f.pages[latestDate]!, late: !!at && localDay(at) > addDays(latestDate, 1) };
  }
  let running = f.lockAlive;
  const retry: PendingDay[] = [], lost: PendingDay[] = [], undone: string[] = [];
  for (const r of [...f.runs].sort((a, b) => b.date.localeCompare(a.date))) {
    if (r.date < since || r.date > today || excluded.has(r.date) || hasPage(r.date)) continue; // excluded first (§7.1); a page = written (S2-1)
    if (r.status === "undone") { undone.push(r.date); continue; }
    const p = pendingOf(r, f.lockAlive);
    if (p === "running") { running = true; continue; }
    if (p) (window.has(r.date) ? retry : lost).push(p);
  }
  const todayRec = byDate.get(today);
  const coveredToday = ranTonight(f) && !!f.lastPlainRun?.dates.includes(today); // tonight's run read today and wrote nothing
  const todayPending = retry.find((p) => p.date === today);
  const todayState: TodayState = excluded.has(today) ? "excluded" : hasPage(today) ? "written" : running ? "running"
    : todayPending || (todayRec?.status === "done" && (todayRec.review?.items ?? 0) > 0) ? "failed"
    : coveredToday || todayRec?.status === "skipped" || todayRec?.status === "done" ? "empty" : "pending";
  const trouble = !!health && !health.ok && health.level !== "checking" && health.cause !== "retry";
  // postreview S3-6: a job that can't start makes no "next time" promise
  const stuck = trouble && (health?.cause === "schedule" || health?.cause === "runtime");
  const again = (t: string) => (stuck ? "" : `，${t}`);

  const lines: PlainLine[] = [];
  // postreview S2-2: today excluded (今晚先别写, also after the switch went off and on again) — said on both pages
  if (todayState === "excluded") lines.push({ key: "excluded-today", text: `${todayLabel}说的话不写进日记` });
  if (running) lines.push({ key: "running", text: "正在写日记，写好就会出现在这里" });
  if (latest) lines.push({ key: "latest", text: `${dayLabel(latest.date, today)}的日记${latest.late ? "补上了" : "写好了"}，写了 ${latest.items} 条`, link: { label: "去看看", href: `/ink#/d/${latest.date}` } });
  if (!running) {
    // one line per kind of reason, the newest first; the same source failing on several days is one line (S2-2)
    const groups = new Map<string, PendingDay[]>();
    for (const p of retry) {
      const k = p.why === "source" ? `source:${(p.sources ?? []).join("、")}` : p.why === "review" && p.cause !== "other" ? `cause:${p.cause}` : p.why === "interrupted" ? "interrupted" : "other";
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    const SHOW = 3;
    let shown = 0, rest: PendingDay[] = [];
    for (const [k, ps] of groups) {
      if (shown === SHOW) { rest = rest.concat(ps); continue; }
      shown++;
      const when = daysLabel(ps.map((p) => p.date), today);
      const c = ps[0]!;
      if (k.startsWith("cause:")) {
        const kn = KNOWN[c.cause as Exclude<Cause, "other">];
        lines.push({ key: `retry-${c.cause}`, text: `${when}的日记没写成：${kn.why}${stuck ? "" : `。${kn.then}，下次整理会补上`}`, link: kn.link, alert: true });
      } else if (k.startsWith("source:")) {
        lines.push({ key: "retry-source", text: `${(c.sources ?? []).join("、") || "有一处记录"}读不了，${when}的日记先没写${again("下次整理会再试")}`, link: DETAILS });
      } else if (k === "interrupted") {
        lines.push({ key: "retry-interrupted", text: `${when}的日记没写完${again("下次整理会重新写")}`, link: DETAILS });
      } else {
        lines.push({ key: "retry-other", text: `${when}的日记还没写成${again("下次整理会再试")}`, link: DETAILS });
      }
    }
    if (rest.length) lines.push({ key: "retry-more", text: `还有 ${rest.length} 天的日记还没写成${again("下次整理会再试")}`, link: DETAILS });
  }
  if (lost.length) lines.push({ key: "lost", text: `${daysLabel(lost.map((p) => p.date), today)}的日记没写成，不会再自动整理了`, link: DETAILS });
  if (undone.length) lines.push({ key: "undone", text: `${daysLabel(undone, today)}的日记已撤回` });
  // only what the check knows: missed nights (stale, a failed exit) / a job that can't start (not loaded, runtime gone)
  // postreview S3-3: the nights did run but part of one didn't finish (e.g. the weekly patterns) → neutral words
  const troubleText = health?.cause === "partial" ? "上次整理有一部分没完成，记录都还在"
    : health?.cause === "stale" || health?.cause === "exit" ? "最近没能按时写，记录都还在"
    : health?.cause === "schedule" || health?.cause === "runtime" ? "每晚整理现在启动不了，记录都还在" : "每晚整理的检查没通过，记录都还在";
  if (trouble) lines.push({ key: "trouble", text: troubleText, link: DETAILS, alert: true });

  const details: string[] = [];
  for (const p of retry) details.push(`${p.date}：没写成（${kindText(p)}${p.status ? `，HTTP ${p.status}` : ""}）${stuck ? "。" : "，下次整理会再试。"}`);
  for (const p of lost) details.push(`${p.date}：没写成（${kindText(p)}${p.status ? `，HTTP ${p.status}` : ""}），不会再自动整理。要补写，在终端运行：npm run nightly -- --date ${p.date} --review`);
  const ex = [...excluded].sort();
  if (ex.length) details.push(`你说过不写进日记的日子：${ex.slice(-10).join("、")}${ex.length > 10 ? ` 等 ${ex.length} 天` : ""}。要改回某一天，在终端运行：npm run nightly -- --unskip ${ex[ex.length - 1]}（换成那一天的日期）`);
  if (todayState === "written") details.push(`要撤回某一天写的日记，在终端运行：npm run nightly -- --undo ${today}（换成那一天的日期）`);

  let todayCause: NightlyPlain["todayCause"];
  if (todayPending?.why === "review" && todayPending.cause !== "other") {
    const kn = KNOWN[todayPending.cause];
    todayCause = { text: stuck ? `${kn.why}。` : `${kn.why}。${kn.then}，下次整理会补上。`, link: kn.link };
  }
  return { ...base, configBroken: false, running, latest, retry, lost, undone, excluded: ex, todayState, ...(todayCause ? { todayCause } : {}), trouble, lines, details };
}

// ---- reading the facts (I/O; the server and the health check) ----
const isDay = (n: string) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n);
const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
};
/** A day page with Gohan's review (wikiDays.js hasReview) exists for `day` — an unreadable page counts as written (the
 * button then refuses rather than promise what it can't keep). */
export async function dayWritten(dataDir: string, day: string): Promise<boolean> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  try {
    const page = await readJsonStrict<{ summary?: string; items?: unknown[] }>(path.join(dataDir, "wiki", "days", `${day}.json`));
    return !!page && (!!String(page.summary ?? "").trim() || !!page.items?.length);
  } catch { return true; }
}
export async function readNightFacts(dataDir: string, now: Date = new Date(), opts: { alive?: (pid: number) => boolean } = {}): Promise<NightFacts> {
  const p = new NightlyPaths(dataDir);
  const today = localDay(now);
  let config: NightlyConfig | null = null, configBroken = false;
  try { config = await readConfig(p); excludedDaysOf(config); } catch { configBroken = true; }
  const since = addDays(today, -RECENT_DAYS);
  const runNames = (await fs.readdir(path.join(dataDir, "wiki", "runs")).catch(() => [] as string[])).filter(isDay).filter((n) => n.slice(0, 10) >= since).sort();
  const runs: RunRecord[] = [];
  for (const n of runNames) {
    const r = await readJsonStrict<RunRecord>(p.run(n.slice(0, 10))).catch(() => null); // a broken record: nothing said about it
    if (r && typeof r.status === "string") runs.push({ ...r, date: n.slice(0, 10) });
  }
  // the newest day page with Gohan's review (wikiDays.js hasReview), and every such page in the recent range
  const dayDir = path.join(dataDir, "wiki", "days");
  const dayNames = (await fs.readdir(dayDir).catch(() => [] as string[])).filter(isDay).sort().reverse();
  const pages: Record<string, number> = {};
  let found = false;
  for (const n of dayNames) {
    const d = n.slice(0, 10);
    if (d > today) continue;
    if (found && d < since) break;
    const page = await readJsonStrict<{ summary?: string; items?: unknown[] }>(path.join(dayDir, n)).catch(() => null);
    if (page && (String(page.summary ?? "").trim() || page.items?.length)) { pages[d] = page.items?.length ?? 0; found = true; }
  }
  const latest = Object.keys(pages).sort().pop();
  if (latest && latest < since) {
    const r = await readJsonStrict<RunRecord>(p.run(latest)).catch(() => null);
    if (r) runs.push({ ...r, date: latest });
  }
  const st = await readJsonStrict<NightState>(nightStateFile(p)).catch(() => null);
  const lpr = st?.lastPlainRun;
  const lastPlainRun = lpr && typeof lpr.at === "string" && Number.isFinite(Date.parse(lpr.at)) && Array.isArray(lpr.dates) ? { at: lpr.at, dates: lpr.dates.filter((x) => typeof x === "string") } : null;
  const lock = await readJsonStrict<{ pid?: number }>(p.lock()).catch(() => null);
  const lockAlive = !!lock && typeof lock.pid === "number" && (opts.alive ?? pidAlive)(lock.pid);
  return { today, config, configBroken, runs, pages, lastPlainRun, lockAlive };
}
