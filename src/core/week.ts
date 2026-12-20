import { promises as fs } from "node:fs";
import path from "node:path";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";
import { classify, JOBS, type Job } from "./baseline";
import { isExampleLine } from "./examples";

// PLAN_IMPROVE §11 0.7 / §5 — the weekly measurement that replaces the baseline week's manual tally: COUNTS ONLY, from
// the logs. A "job" = a burst of the author's turns in one conversation (≤ 5 min apart), classified by the baseline's fixed
// rule; build work on this repo is excluded (a conversation that started a change task here — acceptance runs use data
// copies and never reach these logs). No app-activity section (no Chrome history, no data copies — F38 / F60).
// The weekly check 「这周的 5 件事」 stored five free-text lines LOCALLY (never sent to the model, the nightly or this report —
// nothing else reads wiki/weeks/); the report uses only the five origin choices. docs/gohan/61 step 0 (author 12-11): the
// home no longer asks for it; the records already there are still read here and kept 12 weeks (pruned by the nightly).

const localDay = (iso: string) => new Date(iso).toLocaleDateString("sv-SE");
const addDays = (day: string, n: number) => new Date(new Date(`${day}T12:00:00`).getTime() + n * 86400000).toLocaleDateString("sv-SE");
const readLines = async (file: string): Promise<any[]> =>
  (await fs.readFile(file, "utf8").catch(() => "")).split("\n").flatMap((l) => { if (!l.trim()) return []; try { return [JSON.parse(l)]; } catch { return []; } });

/** The build-exclusion rule: conversations that started a change task on this repo (agents/tasks.json). */
export async function buildConversations(dataDir: string, repoRoot: string): Promise<Set<string>> {
  const out = new Set<string>();
  const tasks = await readJsonStrict<any[]>(path.join(dataDir, "agents", "tasks.json")).catch(() => null);
  const root = path.resolve(repoRoot);
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t?.mode !== "change" || typeof t?.project?.path !== "string" || path.resolve(t.project.path) !== root) continue;
    for (const id of [t.conversationId, t.sessionId]) if (typeof id === "string" && id) out.add(id);
  }
  return out;
}

export const VIEW_KINDS = ["home", "page", "day", "story", "search"] as const;
export type ViewKind = (typeof VIEW_KINDS)[number];
/** A wiki route was opened (the page's router, hash routes too) — a count per kind and day; never a slug. */
export async function recordView(dataDir: string, kind: ViewKind, day = new Date().toLocaleDateString("sv-SE")) {
  if (!(VIEW_KINDS as readonly string[]).includes(kind)) throw new Error("unknown view kind");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("bad day");
  const f = path.join(dataDir, "wiki", "views", `${day}.json`);
  const cur = (await readJsonStrict<Record<string, number>>(f).catch(() => null)) ?? {};
  cur[kind] = (Number(cur[kind]) || 0) + 1;
  await writeJsonAtomic(f, cur);
}

// ---- the weekly check 「这周的 5 件事」 ----
export const ORIGINS = ["jarvis", "claude_code", "browser", "phone", "other"] as const;
export type Origin = (typeof ORIGINS)[number];
export const ORIGIN_ZH: Record<Origin, string> = { jarvis: "Gohan", claude_code: "Claude Code / 终端", browser: "浏览器", phone: "手机", other: "别处" };
export interface WeekCheck { week: string; created: string; versions: { at: string; items: { text: string; origin: Origin }[] }[] }
const KEEP_WEEKS = 12;
const weekFile = (dataDir: string, week: string) => path.join(dataDir, "wiki", "weeks", `week-${week}.json`);
/** The newest week a check was ever asked about on `today`: Sunday → this week's Monday; Monday–Saturday → last week's
 * Monday (the home asked on Sunday / Monday about the week ending then). The 12 weeks are counted back from it. */
export function retentionWeekFor(today: string): string {
  const dow = new Date(`${today}T12:00:00`).getDay();
  return dow === 0 ? addDays(today, -6) : addDays(today, -(dow - 1) - 7);
}
/** docs/gohan/61 step 0: kept 12 weeks — the same window the home's Sunday / Monday visit used to enforce, now run by the
 * nightly (`--scheduled`). Removes only week-<date>.json files older than that; returns the names removed. */
export async function pruneWeekChecks(dataDir: string, today: string): Promise<string[]> {
  const cutoff = addDays(retentionWeekFor(today), -7 * (KEEP_WEEKS - 1));
  const dir = path.join(dataDir, "wiki", "weeks");
  const gone: string[] = [];
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    const m = /^week-(\d{4}-\d{2}-\d{2})\.json$/.exec(n);
    if (!m || m[1]! >= cutoff) continue;
    try { await fs.rm(path.join(dir, n), { force: true }); gone.push(n); } catch {} // one that can't go (a folder, no permission) stays; the rest still go
  }
  return gone;
}
export async function readWeekCheck(dataDir: string, week: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) return null;
  return readJsonStrict<WeekCheck>(weekFile(dataDir, week)).catch(() => null);
}

// ---- the report ----
export interface WeekStats {
  range: [string, string];
  jobDays: number;
  jobs: Record<Exclude<Job, "其他">, number>;
  excludedConversations: number;
  actionsDone: { total: number; byAction: Record<string, number> };
  wikiViews: Record<ViewKind, number>;
  wikiAnswered: { dayQuestions: number; conflicts: number; aboutConfirmed: number };
  weekCheck: { answered: boolean; fromJarvis: number; origins: Record<Origin, number> } | null;
}
export async function weekStats(dataDir: string, end: string, o: { repoRoot: string; gapMs?: number }): Promise<WeekStats> {
  const start = addDays(end, -6);
  const days = new Set(Array.from({ length: 7 }, (_, i) => addDays(start, i)));
  const inWeek = (iso: unknown) => typeof iso === "string" && days.has(localDay(iso));
  const build = await buildConversations(dataDir, o.repoRoot);
  // the author's turns (UTC-named log files: read one day either side)
  const turns: { at: number; conv: string; text: string }[] = [];
  for (const d of [addDays(start, -1), ...days, addDays(end, 1)])
    for (const e of await readLines(path.join(dataDir, "assistant", `${d}.jsonl`)))
      if (e?.role === "user" && inWeek(e.at) && !isExampleLine(e)) turns.push({ at: Date.parse(e.at), conv: String(e.conversationId ?? ""), text: String(e.text ?? "") });
  turns.sort((a, b) => a.at - b.at);
  const excluded = new Set<string>();
  const jobs = { 查: 0, 记: 0, 约: 0, 写: 0, 回: 0 } as WeekStats["jobs"];
  const jobDays = new Set<string>();
  const bursts = new Map<string, { last: number; job: Job; day: string }>();
  const close = (b: { job: Job; day: string }) => { if (b.job !== "其他") { jobs[b.job]++; jobDays.add(b.day); } };
  for (const t of turns) {
    if (build.has(t.conv)) { excluded.add(t.conv); continue; }
    const b = bursts.get(t.conv);
    if (!b || t.at - b.last > (o.gapMs ?? 5 * 60_000)) {
      if (b) close(b);
      bursts.set(t.conv, { last: t.at, job: classify(t.text), day: localDay(new Date(t.at).toISOString()) });
    } else {
      b.last = t.at;
      if (b.job === "其他") b.job = classify(t.text);
    }
  }
  for (const b of bursts.values()) close(b);
  // actions done: executed in the week, outside build conversations
  const byAction: Record<string, number> = {};
  let total = 0;
  for (const e of await readLines(path.join(dataDir, "actions", "log.jsonl"))) {
    if (e?.event !== "executed" || !inWeek(e.at) || build.has(String(e.sessionId ?? ""))) continue;
    const a = /^[a-z_]{1,40}$/.test(String(e.action)) ? String(e.action) : "other";
    byAction[a] = (byAction[a] ?? 0) + 1;
    total++;
  }
  // wiki opens (counts per route kind) and questions answered
  const wikiViews = Object.fromEntries(VIEW_KINDS.map((k) => [k, 0])) as Record<ViewKind, number>;
  for (const d of days) {
    const v = await readJsonStrict<Record<string, number>>(path.join(dataDir, "wiki", "views", `${d}.json`)).catch(() => null);
    for (const k of VIEW_KINDS) wikiViews[k] += Number(v?.[k]) || 0;
  }
  let dayQuestions = 0;
  for (const n of await fs.readdir(path.join(dataDir, "wiki", "days")).catch(() => [] as string[])) {
    const d = await readJsonStrict<{ answers?: { at?: string }[] }>(path.join(dataDir, "wiki", "days", n)).catch(() => null); // a broken day file is skipped (0.2)
    for (const a of Array.isArray(d?.answers) ? d!.answers : []) if (inWeek(a?.at)) dayQuestions++;
  }
  let conflicts = 0, aboutConfirmed = 0;
  for (const e of await readLines(path.join(dataDir, "wiki", "audit.jsonl"))) {
    if (!inWeek(e?.at)) continue;
    if (e.action === "conflict.resolve") conflicts++;
    if (e.action === "about.confirm") aboutConfirmed++;
  }
  // the weekly check for the week that starts on `start` when it's a Monday, else the Monday inside the range
  const monday = [...days].find((d) => new Date(`${d}T12:00:00`).getDay() === 1) ?? start;
  const wc = await readWeekCheck(dataDir, monday);
  const last = wc?.versions.at(-1);
  const origins = Object.fromEntries(ORIGINS.map((k) => [k, 0])) as Record<Origin, number>;
  for (const it of last?.items ?? []) origins[it.origin]++;
  return {
    range: [start, end], jobDays: jobDays.size, jobs, excludedConversations: excluded.size,
    actionsDone: { total, byAction }, wikiViews, wikiAnswered: { dayQuestions, conflicts, aboutConfirmed },
    weekCheck: wc ? { answered: !!last, fromJarvis: origins.jarvis, origins } : null,
  };
}

export function formatWeek(w: WeekStats): string {
  const out: string[] = [];
  out.push(`这一周 ${w.range[0]} → ${w.range[1]} · 只从日志数次数（不含任何内容）`, "");
  out.push(`在 Gohan 里做了至少 1 件事（不算开发它本身）的天数：${w.jobDays} / 7（门槛：每周 ≥ 4 天）`);
  out.push(`按类别（一次对话里 5 分钟内的几句算一件）：${JOBS.map((j) => `${j} ${w.jobs[j as Exclude<Job, "其他">]}`).join(" · ")}`);
  out.push(`做成的操作：${w.actionsDone.total}${w.actionsDone.total ? `（${Object.entries(w.actionsDone.byAction).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join("，")}）` : ""}`);
  out.push(`维基打开：首页 ${w.wikiViews.home} · 页面 ${w.wikiViews.page} · 某一天 ${w.wikiViews.day} · 故事线 ${w.wikiViews.story} · 搜索 ${w.wikiViews.search}`);
  out.push(`维基里回答的问题：每日问题 ${w.wikiAnswered.dayQuestions} · 冲突 ${w.wikiAnswered.conflicts} · 「关于我」确认 ${w.wikiAnswered.aboutConfirmed}`);
  out.push(`排除的对话（开发 Gohan 本身：在这个项目上启动了改动任务）：${w.excludedConversations} 个`);
  out.push("");
  if (!w.weekCheck) out.push("每周检查「这周的 5 件事」：这周没有记录（首页已不再问这一项；以前填过的周照样显示在这里）");
  else if (!w.weekCheck.answered) out.push("每周检查「这周的 5 件事」：出现过，没有填");
  else out.push(`每周检查「这周的 5 件事」：${w.weekCheck.fromJarvis} / 5 件从 Gohan 开始（门槛：≥ 2）· ${ORIGINS.map((k) => `${ORIGIN_ZH[k]} ${w.weekCheck!.origins[k]}`).join(" · ")}`);
  return out.join("\n");
}
