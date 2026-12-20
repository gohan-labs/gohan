import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BUCKETS, CHROME, JOB_BUCKETS, SYSTEM_UI, classifyApp, classifySite, isChrome, type Bucket } from "./activityMap";

// RFC-007 (PLAN_APP_ACTIVITY.md §5, §7, §15) — from the helper's raw events to the day's numbers.
// Pure interpretation; no browser history is read. Local only: this module is imported by the baseline report, the activity CLI and (P3) the
// server routes — never by the assistant, the nightly or anything that calls a model (import test).

export interface RawEvent {
  t: string;
  ev: string;
  app?: string;
  name?: string;
  since?: string;
  until?: string;
  carry?: boolean;
  visible?: boolean;
  v?: number;
}
export interface Segment {
  app: string;
  name: string;
  start: number;
  end: number;
}
export interface Visit {
  t: number;
  bucket: Bucket;
}
export type ChromeStatus = "ok" | "none" | "error";
export type VisitReader = (from: number, to: number) => Promise<{ visits: Visit[]; status: ChromeStatus; note?: string }>;

export const GRACE_MS = 60_000; // after the last sign of life / the last input
export const SWITCH_MIN_MS = 2_000;
export const USED_MIN_MS = 10_000;
export const SESSION_GAP_MS = 5 * 60_000;
export const SESSION_MIN_MS = 10_000;
export const RAW_DAYS = 30;
const CLOCK_STEP_MS = 2_000; // small backwards clock steps are tolerated (clamped), bigger ones skipped

// ---- days (local time, DST-safe: always via local noon) ----
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("sv-SE");
}
export function dayBounds(day: string): [number, number] {
  return [new Date(`${day}T00:00:00`).getTime(), new Date(`${addDays(day, 1)}T00:00:00`).getTime()];
}
export const today = (now = Date.now()) => new Date(now).toLocaleDateString("sv-SE");
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---- raw events → segments ----
type Kind = "unknown" | "front" | "gone" | "paused" | "off";
export interface Interpretation {
  segments: Segment[];
  paused: [number, number][];
  iconHidden: boolean | null;
  warnings: string[];
  final: { kind: Kind; app?: string; name?: string; until?: number; lastSeen: number };
}
const STATE_EVENTS = new Set(["start", "front", "idle", "sleep", "lock", "screenoff", "away", "pause", "off"]);

export function parseLines(raw: string, warnings: string[]): RawEvent[] {
  const out: RawEvent[] = [];
  for (const l of raw.split("\n")) {
    if (!l.trim()) continue;
    try {
      const e = JSON.parse(l);
      if (e && typeof e.t === "string" && typeof e.ev === "string" && Number.isFinite(Date.parse(e.t))) out.push(e);
      else warnings.push("bad line");
    } catch {
      warnings.push("unparsable line");
    }
  }
  return out;
}

/** The state machine over one file's events. `seed` = the state carried in from the day before. */
export function interpret(events: RawEvent[], now: number, seed?: Interpretation["final"] & { at: number }): Interpretation {
  const segments: Segment[] = [];
  const paused: [number, number][] = [];
  const warnings: string[] = [];
  let kind: Kind = "unknown";
  let app = "", name = "";
  let segStart: number | null = null;
  let pauseStart: number | null = null;
  let until: number | undefined;
  let lastSeen = -Infinity, lastT = -Infinity;
  let iconHidden: boolean | null = null;

  const closeSeg = (at: number) => {
    if (kind === "front" && segStart != null && at > segStart) segments.push({ app, name, start: segStart, end: at });
    segStart = null;
  };
  const endPause = (at: number) => {
    if (pauseStart != null && at > pauseStart) paused.push([pauseStart, at]);
    pauseStart = null;
  };
  if (seed) {
    lastSeen = seed.at;
    if (seed.kind === "front" && seed.app) { kind = "front"; app = seed.app; name = seed.name ?? ""; segStart = seed.at; }
    if (seed.kind === "paused") { kind = "paused"; pauseStart = seed.at; until = seed.until; }
  }

  for (const e of events) {
    let t = Date.parse(e.t);
    if (t < lastT - CLOCK_STEP_MS) { warnings.push(`out of order: ${e.ev} ${e.t}`); continue; }
    if (t < lastT) t = lastT;
    switch (e.ev) {
      case "front":
        closeSeg(t);
        if (kind === "paused") endPause(t);
        kind = "front"; app = String(e.app ?? "?"); name = String(e.name ?? "?"); segStart = t;
        break;
      case "idle": {
        const since = e.since ? Date.parse(e.since) : t;
        closeSeg(Math.min(t, Number.isFinite(since) ? since + GRACE_MS : t));
        kind = "gone";
        break;
      }
      case "sleep": case "lock": case "screenoff": case "away":
        closeSeg(t); kind = "gone";
        break;
      case "active": case "wake": case "unlock": case "screenon": case "back": case "resume": case "on":
        closeSeg(t); endPause(t); kind = "unknown";
        break;
      case "pause":
        closeSeg(t);
        if (kind !== "paused") pauseStart = t;
        kind = "paused"; until = e.until ? Date.parse(e.until) : undefined;
        break;
      case "off":
        closeSeg(t); endPause(t); kind = "off";
        break;
      case "start": {
        // a restart: whatever was open ended when the old process was last seen alive (review R8)
        const died = Math.min(t, lastSeen + GRACE_MS);
        closeSeg(died); endPause(died); kind = "unknown";
        break;
      }
      case "hb":
        break;
      case "icon":
        iconHidden = e.visible === false;
        break;
      default:
        warnings.push(`unknown event ${e.ev}`);
    }
    lastSeen = Math.max(lastSeen, t);
    lastT = t;
  }
  const finalKind = kind;
  const finalApp = app, finalName = name;
  closeSeg(Math.min(lastSeen + GRACE_MS, now));
  if (pauseStart != null) endPause(Math.min(until ?? now, now));
  return { segments, paused, iconHidden, warnings, final: { kind: finalKind, app: finalApp, name: finalName, until, lastSeen } };
}

const clip = (s: number, e: number, from: number, to: number): [number, number] | null => {
  const a = Math.max(s, from), b = Math.min(e, to);
  return b > a ? [a, b] : null;
};

/** One local day's segments: the day's file, seeded from the day before if it doesn't start with a state (R2). */
export async function readDay(actDir: string, day: string, now = Date.now()): Promise<Interpretation & { exists: boolean }> {
  const [from, to] = dayBounds(day);
  const warnings: string[] = [];
  const raw = await fs.readFile(path.join(actDir, "raw", `${day}.jsonl`), "utf8").catch(() => null);
  const events = raw == null ? [] : parseLines(raw, warnings);
  let seed: (Interpretation["final"] & { at: number }) | undefined;
  if (!events.length || !STATE_EVENTS.has(events[0]!.ev)) {
    const prevRaw = await fs.readFile(path.join(actDir, "raw", `${addDays(day, -1)}.jsonl`), "utf8").catch(() => null);
    if (prevRaw != null) {
      const prev = interpret(parseLines(prevRaw, []), now);
      // only if the helper was alive at midnight
      if (prev.final.lastSeen + GRACE_MS >= from && (prev.final.kind === "front" || prev.final.kind === "paused")) seed = { ...prev.final, at: from };
    }
  }
  const r = interpret(events, Math.min(now, to), seed);
  const segments = r.segments.flatMap((s) => { const c = clip(s.start, s.end, from, to); return c ? [{ ...s, start: c[0], end: c[1] }] : []; });
  const paused = r.paused.flatMap(([s, e]) => { const c = clip(s, e, from, to); return c ? [c] : []; });
  return { ...r, segments, paused, warnings: [...warnings, ...r.warnings], exists: raw != null };
}

// ---- Chrome: visits → kinds of sites, only inside recorded Chrome-in-front time (review R3/R4) ----
// Chrome history is no longer read (F38, author 2026-11-06). Summaries cached in the baseline week keep their categories.

export interface Piece {
  bucket: Bucket;
  start: number;
  end: number;
}
/** Chrome segments → pieces by kind of site. Visits count only inside recorded Chrome segments; the kind
 * at a segment's start is the last such visit before it, else "Chrome 未分类". */
export function attributeChrome(segs: Segment[], visits: Visit[]): Piece[] {
  const allowed = visits.filter((v) => segs.some((s) => v.t >= s.start - SWITCH_MIN_MS && v.t <= s.end + SWITCH_MIN_MS));
  const pieces: Piece[] = [];
  for (const s of segs) {
    let cur: Bucket = "Chrome 未分类";
    for (const v of allowed) if (v.t <= s.start) cur = v.bucket;
    let cursor = s.start;
    for (const v of allowed) {
      if (v.t <= s.start || v.t >= s.end) continue;
      if (v.t > cursor) pieces.push({ bucket: cur, start: cursor, end: v.t });
      cursor = v.t;
      cur = v.bucket;
    }
    if (s.end > cursor) pieces.push({ bucket: cur, start: cursor, end: s.end });
  }
  return pieces;
}

// ---- the day summary (aggregates only) ----
export interface DaySummary {
  date: string;
  v: 1;
  recordedSeconds: number;
  pausedSeconds: number;
  buckets: Partial<Record<Bucket, { seconds: number; sessions: number }>>;
  apps?: { id: string; name: string; seconds: number }[]; // only within the 30-day window (R11)
  appsUsed: number;
  switches: number;
  chrome: ChromeStatus;
  iconHidden: boolean | null;
  warnings: number;
  hasData: boolean;
}

const norm = (id: string) => (isChrome(id) ? CHROME : id);
const secs = (ms: number) => Math.round(ms / 1000);

export function summarize(day: string, r: Interpretation & { exists: boolean }, chrome: { visits: Visit[]; status: ChromeStatus }): DaySummary {
  const chromeSegs = r.segments.filter((s) => isChrome(s.app));
  const pieces: Piece[] = [
    ...r.segments.filter((s) => !isChrome(s.app)).map((s) => ({ bucket: classifyApp(s.app), start: s.start, end: s.end })),
    ...attributeChrome(chromeSegs, chrome.status === "ok" ? chrome.visits : []),
  ].sort((a, b) => a.start - b.start);

  const buckets: DaySummary["buckets"] = {};
  for (const b of BUCKETS) {
    const ps = pieces.filter((p) => p.bucket === b);
    if (!ps.length) continue;
    let sessions = 0, total = 0, end = -Infinity;
    for (const p of ps) {
      if (p.start - end > SESSION_GAP_MS) { if (total >= SESSION_MIN_MS) sessions++; total = 0; }
      total += p.end - p.start;
      end = p.end;
    }
    if (total >= SESSION_MIN_MS) sessions++;
    buckets[b] = { seconds: secs(ps.reduce((a, p) => a + p.end - p.start, 0)), sessions };
  }

  const byApp = new Map<string, { id: string; name: string; ms: number; used: boolean }>();
  let switches = 0, prev = "";
  for (const s of r.segments) {
    const id = norm(s.app), d = s.end - s.start;
    if (d >= SWITCH_MIN_MS) { if (prev && id !== prev) switches++; prev = id; }
    if (SYSTEM_UI.has(id)) continue;
    const a = byApp.get(id) ?? { id, name: id === CHROME ? "Google Chrome" : s.name.slice(0, 80), ms: 0, used: false };
    a.ms += d;
    a.used ||= d >= USED_MIN_MS;
    byApp.set(id, a);
  }
  const apps = [...byApp.values()].sort((a, b) => b.ms - a.ms).map((a) => ({ id: a.id, name: a.name, seconds: secs(a.ms) }));
  return {
    date: day,
    v: 1,
    recordedSeconds: secs(r.segments.reduce((a, s) => a + s.end - s.start, 0)),
    pausedSeconds: secs(r.paused.reduce((a, [s, e]) => a + e - s, 0)),
    buckets,
    apps,
    appsUsed: [...byApp.values()].filter((a) => a.used).length,
    switches,
    chrome: chromeSegs.length ? chrome.status : "none",
    iconHidden: r.iconHidden,
    warnings: r.warnings.length,
    hasData: r.exists,
  };
}

async function writePrivate(file: string, data: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** A day's summary. Finished days are cached in days/ (aggregates only) once Chrome was read cleanly. */
export async function daySummary(actDir: string, day: string, opts: { now?: number; chrome?: VisitReader } = {}): Promise<DaySummary> {
  if (!DAY_RE.test(day)) throw new Error("bad day");
  const now = opts.now ?? Date.now();
  const cacheFile = path.join(actDir, "days", `${day}.json`);
  const finished = day < today(now);
  if (finished) {
    const cached = await fs.readFile(cacheFile, "utf8").then((s) => JSON.parse(s) as DaySummary).catch(() => null);
    if (cached?.v === 1) return cached;
  }
  const r = await readDay(actDir, day, now);
  const [from, to] = dayBounds(day);
  const needChrome = r.segments.some((s) => isChrome(s.app));
  const chrome = needChrome && opts.chrome ? await opts.chrome(from, to) : { visits: [], status: "none" as ChromeStatus };
  const s = summarize(day, r, chrome);
  if (finished && r.exists && s.chrome !== "error") await writePrivate(cacheFile, s);
  return s;
}

/** Raw files older than 30 days are deleted; older day summaries keep buckets + counts only (Q3/R11). */
export async function retention(actDir: string, now = Date.now()) {
  const cutoff = addDays(today(now), -RAW_DAYS);
  for (const n of await fs.readdir(path.join(actDir, "raw")).catch(() => [] as string[])) {
    if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < cutoff) await fs.rm(path.join(actDir, "raw", n), { force: true });
  }
  for (const n of await fs.readdir(path.join(actDir, "days")).catch(() => [] as string[])) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n) || n.slice(0, 10) >= cutoff) continue;
    const f = path.join(actDir, "days", n);
    const s = await fs.readFile(f, "utf8").then((x) => JSON.parse(x) as DaySummary).catch(() => null);
    if (s?.apps) { delete s.apps; await writePrivate(f, s); }
  }
}

/** Delete one day's records (raw + summary) or everything; the control file stays. */
export async function deleteActivity(actDir: string, which: string) {
  if (which === "all") {
    for (const sub of ["raw", "days", "tmp", "presence"]) for (const n of await fs.readdir(path.join(actDir, sub)).catch(() => [] as string[])) await fs.rm(path.join(actDir, sub, n), { recursive: true, force: true });
    return;
  }
  if (!DAY_RE.test(which)) throw new Error("bad day");
  await fs.rm(path.join(actDir, "raw", `${which}.jsonl`), { force: true });
  await fs.rm(path.join(actDir, "days", `${which}.json`), { force: true });
  await fs.rm(path.join(actDir, "presence", `${which}.json`), { force: true });
}

// ---- control.json (shared with the helper's menu; last writer wins) ----
export interface Control {
  enabled: boolean;
  pausedUntil: string | null;
  updatedAt?: string;
  by?: string;
}
export async function readControl(actDir: string): Promise<Control> {
  const c = await fs.readFile(path.join(actDir, "control.json"), "utf8").then((s) => JSON.parse(s)).catch(() => null);
  if (!c || typeof c.enabled !== "boolean") return { enabled: false, pausedUntil: null }; // like the helper: invalid = off
  return { enabled: c.enabled, pausedUntil: typeof c.pausedUntil === "string" ? c.pausedUntil : null, updatedAt: c.updatedAt, by: c.by };
}
export async function setControl(actDir: string, action: "on" | "off" | "pauseToday" | "resume", by: string, now = Date.now()) {
  const midnight = dayBounds(today(now))[1];
  const next: Control =
    action === "off" ? { enabled: false, pausedUntil: null }
    : action === "pauseToday" ? { enabled: true, pausedUntil: new Date(midnight).toISOString() }
    : { enabled: true, pausedUntil: null };
  await writePrivate(path.join(actDir, "control.json"), { ...next, updatedAt: new Date(now).toISOString(), by });
  return next;
}

export function controlState(c: Control, now = Date.now()): "off" | "paused" | "on" {
  if (!c.enabled) return "off";
  return c.pausedUntil && Date.parse(c.pausedUntil) > now ? "paused" : "on";
}

/** Jarvis-in-front time vs time in the job apps/sites done elsewhere (review R1: a TIME share, never
 * mixed into the count share). Elsewhere = 查记约写回 + 邮件 + 别的助手. */
export function timeShare(days: DaySummary[]) {
  const sum = (b: Bucket) => days.reduce((a, d) => a + (d.buckets[b]?.seconds ?? 0), 0);
  const jarvis = sum("Jarvis");
  const elsewhere = [...JOB_BUCKETS, "邮件", "别的助手"].reduce((a, b) => a + sum(b as Bucket), 0);
  return { jarvis, elsewhere, pct: jarvis + elsewhere ? Math.round((100 * jarvis) / (jarvis + elsewhere)) : null };
}

/** Gohan's share of non-coding computer time. Days after the baseline week use the page's own record; earlier days keep
 * the category their cached summary got from Chrome history. Not comparable with the older timeShare above. */
export function gohanShare(days: DaySummary[], presence: Record<string, { visibleSec: number } | null | undefined>) {
  let gohan = 0, other = 0;
  for (const d of days) {
    const own = presence[d.date]?.visibleSec ?? d.buckets.Jarvis?.seconds ?? 0;
    gohan += own;
    other += Math.max(own, d.recordedSeconds - (d.buckets["编程"]?.seconds ?? 0));
  }
  return { gohanSec: Math.round(gohan), nonCodingSec: Math.round(other), pct: other ? Math.round((100 * gohan) / other) : null };
}
