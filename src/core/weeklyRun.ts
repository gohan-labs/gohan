import path from "node:path";
import { randomBytes } from "node:crypto";
import { anthropicParse, costUSD, type ParseCall } from "./dailyReview";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";
import { NightlyPaths, excludedDaysOf, heldSources, nightlyModel, readConfig, sendScope } from "./nightly";
import type { DayTraces } from "./traces";
import { JsonWikiStore } from "./wikiStore";
import { createDaySendable } from "./daySendable";
import {
  WEEKLY_SYSTEM, WeeklySchema, planPatterns, reserve, settle, weekDays, weekItems, weeklyDecision, weeklyPrompt,
  EARLIER_WEEKS, MAX_WEEKLY_ATTEMPTS, weekOf as weekOfDay, type EarlierPattern, type ItemRef, type Pattern, type RejectedPattern, type WeekItem, type WeekPatterns,
} from "./weeklyPatterns";

// WP-M step 3 (docs/gohan/30 §2.4, §3, §4 rules 9–14) — CALL D wired in: once a week, after the week's last night.
//   - on unless the nightly config says weeklyPatterns: false (author 2026-11-24: on by default, can be turned off);
//   - what is sent: that week's daily items, each re-checked against the CURRENT memory grants (rule 14) — an item citing
//     a memory-off project's records is left out; while any project is read-only, items resting only on answers are left
//     out too (an answer carries no project id, so which project it is about can't be told); a broken consent record
//     sends nothing; the author's 「这周 5 件事」 (wiki/weeks/) and rejected patterns are never sent;
//   - budget: the week's record is written as "reserved" BEFORE the request, attempts counted (≤2), SDK retries off;
//   - code decides what is kept (planPatterns); everything written carries origin weekly:W.
// Files: wiki/patterns/<week>.json and wiki/patterns/rejected.json — never wiki/weeks/.

export const patternsDir = (p: NightlyPaths) => path.join(p.dataDir, "wiki", "patterns");
export const weekFile = (p: NightlyPaths, week: string) => path.join(patternsDir(p), `${week}.json`);
export const rejectedFile = (p: NightlyPaths) => path.join(patternsDir(p), "rejected.json");

export type WeekOutcome = "off" | "not-yet" | "skipped" | "done" | "empty" | "failed" | "held";

export async function runWeek(p: NightlyPaths, week: string, opts: { today: string; call?: ParseCall; makeCall?: (apiKey: string) => ParseCall; env?: NodeJS.ProcessEnv; model?: string }): Promise<{ outcome: WeekOutcome; why?: string; usd?: number; record?: WeekPatterns }> {
  const cfg = await readConfig(p);
  if (cfg.weeklyPatterns === false) return { outcome: "off" };
  const excluded = excludedDaysOf(cfg); // 61 step 4 3a: a day the author said not to write sends nothing here either (throws if unreadable)
  const days = weekDays(week);
  if (opts.today < days[6]!) return { outcome: "not-yet", why: `the week ends ${days[6]}` };
  const prev = await readJsonStrict<WeekPatterns>(weekFile(p, week));
  const d = weeklyDecision(prev);
  if (!d.send) return { outcome: "skipped", why: d.why, ...(prev ? { record: prev } : {}) };
  const scope = await sendScope(p.dataDir);
  if (scope.broken) {
    // nothing sent, no attempt used; the card says why, and the next night tries again (ui plan §2)
    await writeJsonAtomic(weekFile(p, week), { week, status: "held", attempts: prev?.attempts ?? 0, runId: prev?.runId ?? "", model: "none", created_at: prev?.created_at ?? new Date().toISOString(), patterns: prev?.patterns ?? [] } satisfies WeekPatterns);
    return { outcome: "held", why: "consent record can't be read — nothing sent" };
  }
  const held = await heldSources(p, scope);
  const wiki = new JsonWikiStore(path.join(p.dataDir, "wiki"));
  const stored = await wiki.listReadableDays();
  const answerOnly = (it: WeekItem) => it.sources.every((s) => s.startsWith("answer:"));
  const items = weekItems(stored, week, (it) => !excluded.has(it.date) && !held?.(it.sources) && !(scope.readOnly && answerOnly(it)));
  if (items.length < 2 || new Set(items.map((i) => i.date)).size < 2) {
    const rec = settle(reserve(prev, week, `wk_${randomBytes(3).toString("hex")}`, "none", new Date().toISOString()), { patterns: [] });
    await writeJsonAtomic(weekFile(p, week), { ...rec, attempts: prev?.attempts ?? 0 }); // nothing crosses days: no call, no attempt used
    return { outcome: "empty", why: "fewer than two days with items", record: rec };
  }
  const stories = (await wiki.listReadablePages()).filter((pg) => pg.type === "story" && pg.status !== "done"
    && !(held && ((pg.beats ?? []).some((b) => !b.deleted && held(b.sources)) || held(pg.summarySources) || held(pg.goalSources))));
  // author 11-24: earlier weeks' patterns go along — only open / kept ones (never rejected) whose EVERY evidence item still
  // exists and passes the same check as this week's items (current grants; answer-only items while a project is read-only)
  const itemAt = new Map(stored.flatMap((d) => d.items.map((i) => [`${d.date}|${i.id}`, { id: i.id, date: d.date, kind: i.kind, text: i.text, sources: i.sources } as WeekItem])));
  const cleared = (it: WeekItem | undefined) => !!it && !excluded.has(it.date) && !held?.(it.sources) && !(scope.readOnly && answerOnly(it));
  const earlier: EarlierPattern[] = [];
  for (let k = 1; k <= EARLIER_WEEKS; k++) {
    const w = weekOfDay(addDaysIso(days[0]!, -7 * k));
    const rec = await readJsonStrict<WeekPatterns>(weekFile(p, w)).catch(() => null);
    if (!rec || rec.status === "undone") continue;
    for (const pt of rec.patterns)
      if ((pt.status === "open" || pt.status === "kept") && pt.evidence.every((e) => cleared(itemAt.get(`${e.date}|${e.itemId}`))))
        earlier.push({ week: w, kind: pt.kind, text: pt.text, status: pt.status });
  }
  const model = opts.model ?? nightlyModel();
  const runId = `wk_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  // review S3: no key → nothing can be sent, so no attempt is used (the week stays as it was; a later night tries again)
  const key = (opts.env ?? process.env).ANTHROPIC_API_KEY;
  if (!opts.call && !key) return { outcome: "failed", why: "no Anthropic key — no attempt used" };
  const reserved = reserve(prev, week, runId, model, new Date().toISOString());
  await writeJsonAtomic(weekFile(p, week), reserved); // BEFORE the request: a crash still counts the attempt
  const call: ParseCall = opts.call ?? (opts.makeCall ?? ((k) => anthropicParse({ effort: "medium", apiKey: k, maxRetries: 0 })))(key!);
  try {
    const { parsed, usage } = await call({ model, system: WEEKLY_SYSTEM, user: weeklyPrompt(week, items, stories.map((s) => s.goal ?? s.title), earlier), schema: WeeklySchema, label: `weekly ${week}` });
    const texts = new Map<string, string>();
    for (const day of days) for (const t of (await readJsonStrict<DayTraces>(p.traces(day)).catch(() => null))?.traces ?? []) texts.set(t.id, t.text);
    const rejected = (await readJsonStrict<RejectedPattern[]>(rejectedFile(p))) ?? [];
    const plan = planPatterns(parsed, { week, today: opts.today, items, sourceTexts: (id) => texts.get(id), rejected, earlier });
    const usd = costUSD(model, usage) || 0;
    // why code dropped what it dropped — kept locally so a missing pattern can be explained later (after-run 2)
    const rec: WeekPatterns & { usd?: number; dropped?: number; droppedWhy?: { text: string; why: string }[] } = { ...settle(reserved, { patterns: plan.patterns }), usd: Number(usd.toFixed(4)), dropped: plan.dropped.length, ...(plan.dropped.length ? { droppedWhy: plan.dropped } : {}) };
    await writeJsonAtomic(weekFile(p, week), rec);
    return { outcome: rec.status === "done" ? "done" : "empty", usd, record: rec };
  } catch (e: any) {
    await writeJsonAtomic(weekFile(p, week), settle(reserved, { error: String(e?.message ?? e) }));
    return { outcome: "failed", why: String(e?.message ?? e).slice(0, 200) };
  }
}

/** The author's answer to a pattern (data layer; the page's buttons come with the interface work). rejected → kept in
 * rejected.json for good (30 §4 rule 10), kept → confirmed. */
/** review S3: the pattern files are read-modify-write — two answers at once (two tabs, a double click) are serialised. */
let patternLock: Promise<unknown> = Promise.resolve();
function locked<T>(f: () => Promise<T>): Promise<T> {
  const run = patternLock.then(f, f);
  patternLock = run.catch(() => undefined);
  return run;
}

export function answerPattern(p: NightlyPaths, week: string, id: string, answer: "keep" | "reject"): Promise<WeekPatterns> {
  return locked(() => answerPatternNow(p, week, id, answer));
}
async function answerPatternNow(p: NightlyPaths, week: string, id: string, answer: "keep" | "reject"): Promise<WeekPatterns> {
  const rec = await readJsonStrict<WeekPatterns>(weekFile(p, week));
  const pt = rec?.patterns.find((x) => x.id === id);
  if (!rec || !pt) throw new Error(`no pattern ${id} in ${week}`);
  if (answer === "keep") Object.assign(pt, { status: "kept", provenance: "confirmed" });
  else {
    pt.status = "rejected";
    const list = (await readJsonStrict<RejectedPattern[]>(rejectedFile(p))) ?? [];
    if (!list.some((r) => r.id === pt.id)) list.push({ id: pt.id, kind: pt.kind, text: pt.text, evidence: pt.evidence, rejectedAt: new Date().toISOString() });
    await writeJsonAtomic(rejectedFile(p), list);
  }
  await writeJsonAtomic(weekFile(p, week), rec);
  return rec;
}

/** ui plan U2: undo a 「不对」 within 7 days — the pattern is open again and leaves rejected.json. */
export const UNREJECT_DAYS = 7;
export function unrejectPattern(p: NightlyPaths, week: string, id: string, now = new Date()): Promise<WeekPatterns> {
  return locked(() => unrejectPatternNow(p, week, id, now));
}
async function unrejectPatternNow(p: NightlyPaths, week: string, id: string, now: Date): Promise<WeekPatterns> {
  const rec = await readJsonStrict<WeekPatterns>(weekFile(p, week));
  const pt = rec?.patterns.find((x) => x.id === id);
  const list = (await readJsonStrict<RejectedPattern[]>(rejectedFile(p))) ?? [];
  const r = list.find((x) => x.id === id);
  if (!rec || !pt || pt.status !== "rejected" || !r) throw new Error(`pattern ${id} is not rejected`);
  if (now.getTime() - new Date(r.rejectedAt).getTime() > UNREJECT_DAYS * 86_400_000) throw new Error("too late to undo (7 days)");
  await writeJsonAtomic(rejectedFile(p), list.filter((x) => x.id !== id));
  pt.status = "open";
  await writeJsonAtomic(weekFile(p, week), rec);
  return rec;
}

/** ui plan U2: what the wiki's weekly card (and 心情和生活) shows — the last two weeks that ended, each with its state.
 * 61 step 7 (brief §3): every pattern goes through the same check as the 「这一周」 block (summarizeWeek: today's grants,
 * excluded days, rejected.json), no longer only "its items still exist". A rejected pattern carries no words. */
export async function weeklyView(p: NightlyPaths, today: string, o: { now?: Date } = {}): Promise<{ enabled: boolean; weeks: { week: string; from: string; to: string; state: WeekState; say?: string; patterns: (Pattern & { undoable?: boolean })[] }[] }> {
  const ctx = await weekContext(p);
  const lastEnded = weekOfDay(addDaysIso(today, -7));
  const weeks = [lastEnded, weekOfDay(addDaysIso(weekDays(lastEnded)[0]!, -7))];
  const out = [];
  for (const w of weeks) {
    const d = weekDays(w);
    const s = await summarizeWeek(p, w, ctx, o.now ?? new Date());
    out.push({ week: w, from: d[0]!, to: d[6]!, state: s.state,
      ...(s.state === "ready" ? {} : { say: weekStateLine(s.state, { which: "那一周", off: s.off }) }),
      patterns: s.kept.map(({ pt }) => (pt.status === "rejected" ? { ...pt, text: "", undoable: true } : pt)) });
  }
  return { enabled: ctx.kind !== "off", weeks: out };
}

// ---------------------------------------------------------------- 61 step 7: 每周小结 — one reader for the home and the tool
// docs/gohan/61 §3 step 7, 61-ink-step7-brief §3 and §4. Reads, never writes; no model call. Every call reads afresh:
//   1 the nightly config (unreadable → "unreadable"; the nightly or the weekly patterns switched off → "off", nothing more
//     is read), the excluded days (3a; unreadable → "unreadable"), the consent record (broken → "unreadable");
//   2 the week's record: none → "not-yet" when the week has a daily page, else "no-diary"; reserved within the last hour →
//     "running"; failed / reserved → "retry" while attempts < MAX_WEEKLY_ATTEMPTS, else "failed"; held → "unreadable";
//     empty → "empty"; undone → "hidden"; a broken file → "unreadable";
//   3 done: rejected.json (broken → "unreadable"); a pattern is kept only when EVERY evidence and counter item is on a
//     daily page (not a draft) and passes daySendable.item() with today's grants (a fresh instance per call) — one failing
//     item takes the whole pattern away. Open / kept patterns whose id is not in rejected.json are the lines; a rejected one
//     is kept (without words) only while it can be undone (7 days). No line left → "hidden".
// What leaves for the model is weekForModel(): open / kept lines only, words without quote marks (author 12-14, 1a).

export type WeekState = "ready" | "not-yet" | "no-diary" | "running" | "retry" | "failed" | "empty" | "hidden" | "unreadable" | "off";
/** a reserved record younger than this is a run in progress (a run takes seconds; a crash leaves "reserved" for good) */
export const WEEK_RUNNING_MS = 60 * 60_000;

/** One fixed sentence per state (no reason details, no counts) — the ONE copy: /api/wiki/week and the tool give it as `say`,
 * the page shows `say` (B3 brief §6.7). `which`: 上周 for the last week that ended, 那一周 for the earlier week's card.
 * B3 §6.2: 「今晚整理时会补上」 only on the Monday right after the week (its first night); later days promise nothing.
 * B3 §6.3: off says which switch — the weekly patterns, or the whole nightly. */
export function weekStateLine(state: Exclude<WeekState, "ready">, o: { which?: string; mondayAfter?: boolean; off?: WeekOff } = {}): string {
  const which = o.which ?? "上周";
  switch (state) {
    case "not-yet": return o.mondayAfter ? `${which}还没整理到，今晚整理时会补上。` : `${which}的小结还没整理出来。`;
    case "no-diary": return `${which}还没有日记。`;
    case "running": return `${which}的小结正在整理，稍后再来看。`;
    case "retry": return `${which}的整理没成功，今晚会再试。`;
    case "failed": return `${which}的整理试了两次都没成功，不会再自动试。`;
    case "empty": return `${which}没有找到跨天的规律。`;
    case "hidden": return `${which}整理出的规律现在都不再显示。`;
    case "unreadable": return `授权或整理记录读不了，${which}的小结先不显示。`;
    case "off": return o.off === "nightly" ? "每晚整理关着，所以也没有每周小结。" : "每周找规律关着（设置 · 记忆）。";
  }
}
/** which switch is off: the whole nightly (then there is no weekly run either), or only the weekly patterns */
export type WeekOff = "nightly" | "weekly";

export interface WeekLine {
  pid: string;
  kind: Pattern["kind"];
  status: Pattern["status"];
  /** the pattern's words as D wrote them ("" for a rejected one) */
  text: string;
  /** the evidence days (not the counter-examples), sorted, once each — each one a link #/d/<day> */
  days: string[];
  undoable?: true;
}
export interface WeekSummary {
  week: string;
  from: string;
  to: string;
  state: WeekState;
  /** the fixed sentence (weekStateLine) whenever state is not "ready" — the page and the tool both use it */
  say?: string;
  /** in D's order: open / kept lines, and rejected ones (no words) while they can be undone */
  lines: WeekLine[];
  /** the projects behind the open / kept lines' items (daySendable.projects) — for the tool's `read` (B2); never sent */
  projects: string[];
}

type WeekCtx = { kind: "ok"; excluded: Set<string> } | { kind: "off"; off: WeekOff } | { kind: "unreadable" };
async function weekContext(p: NightlyPaths): Promise<WeekCtx> {
  try {
    const cfg = await readConfig(p);
    if (cfg.enabled === false) return { kind: "off", off: "nightly" };
    if (cfg.weeklyPatterns === false) return { kind: "off", off: "weekly" };
    const excluded = excludedDaysOf(cfg); // throws when skippedDays is not a list
    const scope = await sendScope(p.dataDir);
    if (scope.broken) return { kind: "unreadable" };
    return { kind: "ok", excluded };
  } catch {
    return { kind: "unreadable" };
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const runStarted = (runId: string): number | null => {
  const m = /^wk_([0-9a-z]+)_[0-9a-f]+$/.exec(runId);
  const t = m ? parseInt(m[1]!, 36) : NaN;
  return Number.isFinite(t) ? t : null;
};

async function summarizeWeek(p: NightlyPaths, week: string, ctx: WeekCtx, now: Date): Promise<{ state: WeekState; off?: WeekOff; kept: { pt: Pattern; days: string[]; undoable?: true }[]; projects: string[] }> {
  const none = (state: WeekState) => ({ state, kept: [], projects: [] });
  if (ctx.kind === "off") return { ...none("off"), off: ctx.off };
  if (ctx.kind !== "ok") return none(ctx.kind);
  const days = weekDays(week);
  const wiki = new JsonWikiStore(path.join(p.dataDir, "wiki"));
  let rec: WeekPatterns | null;
  try { rec = await readJsonStrict<WeekPatterns>(weekFile(p, week)); } catch { return none("unreadable"); }
  if (!rec) {
    const pages = await wiki.listReadableDays().catch(() => null);
    if (!pages) return none("unreadable");
    return none(pages.some((d) => d.date >= days[0]! && d.date <= days[6]! && d.status !== "draft") ? "not-yet" : "no-diary");
  }
  if (typeof rec !== "object" || !Array.isArray(rec.patterns)) return none("unreadable");
  const attemptsLeft = (Number(rec.attempts) || 0) < MAX_WEEKLY_ATTEMPTS;
  switch (rec.status) {
    case "reserved": {
      const t = runStarted(String(rec.runId ?? ""));
      if (t !== null && now.getTime() - t >= 0 && now.getTime() - t < WEEK_RUNNING_MS) return none("running");
      return none(attemptsLeft ? "retry" : "failed");
    }
    case "failed": return none(attemptsLeft ? "retry" : "failed");
    case "held": return none("unreadable");
    case "empty": return none("empty");
    case "undone": return none("hidden");
    case "done": break;
    default: return none("unreadable");
  }
  // rejected.json: an answer writes it BEFORE the week's file (answerPatternNow), so it is the one to believe; unreadable →
  // nothing at all (it can't be told which of the open ones she said were wrong)
  let rejected: Map<string, string>;
  try {
    const list = (await readJsonStrict<RejectedPattern[]>(rejectedFile(p))) ?? [];
    if (!Array.isArray(list)) return none("unreadable");
    rejected = new Map(list.map((r) => [String(r?.id), String(r?.rejectedAt)]));
  } catch { return none("unreadable"); }

  const sendable = createDaySendable({ dataDir: p.dataDir, excludeDays: ctx.excluded });
  await sendable.ready();
  const pageOf = new Map<string, Promise<Awaited<ReturnType<typeof wiki.getDay>>>>();
  const page = (date: string) => { let hit = pageOf.get(date); if (!hit) { hit = wiki.getDay(date).catch(() => null); pageOf.set(date, hit); } return hit; };
  /** every evidence and counter item: on its day's page (not a draft) and sendable now */
  const passes = async (pt: Pattern): Promise<{ ok: boolean; projects: string[] }> => {
    const refs: ItemRef[] = [...(Array.isArray(pt.evidence) ? pt.evidence : []), ...(Array.isArray(pt.counter) ? pt.counter : [])];
    if (!Array.isArray(pt.evidence) || !pt.evidence.length) return { ok: false, projects: [] };
    const projects: string[] = [];
    for (const r of refs) {
      if (!r || typeof r.date !== "string" || !DATE_RE.test(r.date) || typeof r.itemId !== "string") return { ok: false, projects: [] };
      const d = await page(r.date);
      if (!d || d.status === "draft") return { ok: false, projects: [] };
      const item = d.items.find((i) => i.id === r.itemId);
      if (!item || !(await sendable.item(r.date, item))) return { ok: false, projects: [] };
      projects.push(...(await sendable.projects(r.date, item.sources)));
    }
    return { ok: true, projects };
  };
  const kept: { pt: Pattern; days: string[]; undoable?: true }[] = [];
  const projects = new Set<string>();
  for (const pt of rec.patterns) {
    if (!pt || typeof pt.text !== "string" || typeof pt.id !== "string") continue;
    const inRejected = rejected.has(pt.id);
    if (pt.status === "rejected") {
      const at = rejected.get(pt.id);
      const fresh = inRejected && now.getTime() - new Date(at ?? 0).getTime() <= UNREJECT_DAYS * 86_400_000;
      if (fresh && (await passes(pt)).ok) kept.push({ pt, days: [], undoable: true }); // stays where it was
      continue;
    }
    if ((pt.status !== "open" && pt.status !== "kept") || inRejected) continue;
    const v = await passes(pt);
    if (!v.ok) continue;
    v.projects.forEach((x) => projects.add(x));
    kept.push({ pt, days: [...new Set(pt.evidence.map((e) => e.date))].sort() });
  }
  return { state: kept.some((k) => !k.undoable) ? "ready" : "hidden", kept, projects: [...projects].sort() };
}

/** 61 step 7: the 「这一周」 block and the week_summary tool — the last week that ended (Monday 12-14 → 12-07 … 12-13). */
export async function weekSummary(p: NightlyPaths, today: string, o: { now?: Date } = {}): Promise<WeekSummary> {
  const week = weekOfDay(addDaysIso(today, -7));
  const d = weekDays(week);
  const s = await summarizeWeek(p, week, await weekContext(p), o.now ?? new Date());
  const mondayAfter = today === addDaysIso(d[6]!, 1);
  return {
    week, from: d[0]!, to: d[6]!, state: s.state, projects: s.projects,
    ...(s.state === "ready" ? {} : { say: weekStateLine(s.state, { mondayAfter, off: s.off }) }),
    lines: s.kept.map(({ pt, days, undoable }) => ({ pid: pt.id, kind: pt.kind, status: pt.status, text: pt.status === "rejected" ? "" : pt.text, days, ...(undoable ? { undoable } : {}) })),
  };
}

/** the quote marks quoteCheck knows (「」『』“”‘’"＂｢｣〝〞〟), its ⟦…⟧ markers, and an ASCII ' that is not inside a word */
const QUOTE_MARKS = /[「」『』“”‘’"＂｢｣〝〞〟⟦⟧]|(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu;
/** author 12-14 (1a): the pattern's words go to the model without quote marks — D checked only that quoted words appear in
 * SOME record, never who said them, so nothing may read as her own words (the reply still goes through checkQuotes). */
export const withoutQuoteMarks = (text: string) => text.replace(QUOTE_MARKS, "");

export interface WeekForModel {
  state: WeekState;
  from: string;
  to: string;
  /** the fixed sentence when there is nothing to tell */
  say?: string;
  lines: { text: string; days: string[] }[];
}
/** 61 step 7 (brief §3 对话工具): what the week_summary tool may give the model — no ids (pattern, item, conversation),
 * no paths, no rejected pattern, no quote marks. `projects` is for the turn's `read`, never sent. */
export function weekForModel(s: WeekSummary): { result: WeekForModel; projects: string[] } {
  const lines = s.state === "ready" ? s.lines.filter((l) => l.status === "open" || l.status === "kept").map((l) => ({ text: withoutQuoteMarks(l.text), days: [...l.days] })) : [];
  const state: WeekState = s.state === "ready" && !lines.length ? "hidden" : s.state;
  return {
    result: { state, from: s.from, to: s.to, ...(state === "ready" ? {} : { say: state === s.state && s.say ? s.say : weekStateLine(state) }), lines },
    projects: lines.length ? [...s.projects] : [],
  };
}
const addDaysIso = (day: string, n: number) => { const x = new Date(`${day}T12:00:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString("sv-SE"); };

/** Take a week back (as --undo for a night): the record says undone, its unanswered patterns go; the author's answers stay. */
export async function undoWeek(p: NightlyPaths, week: string): Promise<{ removed: number }> {
  const rec = await readJsonStrict<WeekPatterns>(weekFile(p, week));
  if (!rec) return { removed: 0 };
  const keep = rec.patterns.filter((x) => x.status !== "open");
  await writeJsonAtomic(weekFile(p, week), { ...rec, status: "undone", patterns: keep });
  return { removed: rec.patterns.length - keep.length };
}

/** review S3: at most this many weekly calls in one night (a --backfill can span many weeks). Every week due waits in
 * wiki/patterns/deferred.json until weekDone() takes it out after its run (merge re-review S3-4: a crash in between
 * keeps it queued); the queue runs oldest first. */
export const MAX_WEEKS_PER_NIGHT = 4;
const queueFile = (p: NightlyPaths) => path.join(patternsDir(p), "deferred.json");
export async function weeksTonight(p: NightlyPaths, dates: string[], today: string): Promise<{ run: string[]; deferred: string[] }> {
  const waiting = (await readJsonStrict<string[]>(queueFile(p)).catch(() => null)) ?? [];
  const all = [...new Set([...(Array.isArray(waiting) ? waiting : []).filter((w) => /^\d{4}-W\d{2}$/.test(w)), ...weeksToRun(dates, today, weekOfDay)])].sort();
  if (all.length || waiting.length) await writeJsonAtomic(queueFile(p), all);
  return { run: all.slice(0, MAX_WEEKS_PER_NIGHT), deferred: all.slice(MAX_WEEKS_PER_NIGHT) };
}
/** After a week's run returned (whatever its outcome — runWeek keeps its own record of attempts), it leaves the queue. */
export async function weekDone(p: NightlyPaths, week: string): Promise<void> {
  const waiting = (await readJsonStrict<string[]>(queueFile(p)).catch(() => null)) ?? [];
  if (Array.isArray(waiting) && waiting.includes(week)) await writeJsonAtomic(queueFile(p), waiting.filter((w) => w !== week));
}

/** Weeks whose last day is on or before `today` among the dates just processed — the nightly runs D for these. */
export function weeksToRun(dates: string[], today: string, weekOf: (d: string) => string): string[] {
  return [...new Set(dates.map(weekOf))].filter((w) => weekDays(w)[6]! <= today).sort();
}
