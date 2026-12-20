import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { readJsonStrict, readStore, writeJsonAtomic } from "./jsonFile";
import {
  addDays, answerSource, AUTHOR_LINES_LATE, marksSource, assistantSource, changedTexts, claudeCodeSource, collectDay, fingerprint, fingerprintV1, FP_VERSION, gate, gitSource, grantedProjects, memoryProjects,
  localDay, mergeStored, practiceSource, type DayTraces, type Trace, type TraceSource,
  codexSource, fileReported, agentTaskSource, driveSource, AGENT_RESULT_TRACE, type DriveCheck, type GohanSessions,
} from "./traces";
import { TASKS, buildAskPrompt, buildChangePrompt, type AgentTask } from "./agents";
import { buildRelayDraftPrompt, buildRelayReviewPrompt } from "./relay";
import { ConsentStore, claudeProjectsDir, codexDirFor, discoverSources } from "./sources";
import { JsonStore } from "./store";
import { anthropicParse, costUSD, reviewDay, type DailyDraft, type ParseCall, type Usage } from "./dailyReview";
import { MAX_QUESTIONS, RECENT_DAYS, applyFolds, authorVoiced, candidates, dayReviewFrom, planMerge, proposeMerge, sameCandidates, type HeldSources, type MergePlan, type RecentQuestion } from "./wikiMerge";
import { planStories, proposeStories, storyContext, type StoryWrite } from "./stories";
import { BrokenPage, JsonWikiStore, NotAStory, PURGED_QUESTION, TombstoneError, foldActive, normaliseQuestions, questionId, type CloseProposal, type DayRemoval, type Question, type WikiStore } from "./wikiStore";
import { dormantProposals } from "./weeklyPatterns";
import { CALENDAR_CONSENT_ID, appPath, calendarSource, ensureBuilt, ledgerMatcher, mergeRunners, openRunner, type HelperRunner } from "./calendar";
import { GCalApi, googleCalendarRunner } from "./gcalActions";
import { GoogleAuth, KeychainSecrets, SCOPE_CAL, ensureKeychainHelper, grantedCaps, loadClient, readGrant, type SecretStore } from "./google";
import { CloudDocs, driveTransport } from "./cloudDocs";
import { TeamFolders, boundProject, type TeamFolder } from "./teamFolders";
export type { TeamFolder } from "./teamFolders";
import { loadProviderKeys, type KeySource } from "./connections";

// M4.2 NIGHTLY RUNNER (PLAN_M4_2.md §3). Phase A: collect → gate → store traces + a run record.
// No model calls yet (phase B adds the daily page, phase C the merge into entity pages).
// Layout under the data dir:
//   wiki/traces/D.json   wiki/runs/D.json   nightly/config.json   nightly/lock

export type RunStatus = "collected" | "skipped" | "failed" | "paused" | "writing" | "done" | "undone";
export interface RunRecord {
  review?: { stories?: string[]; storyDropped?: number; closes?: number; staleOffered?: number; staleMarked?: number; model: string; fingerprint: string; items: number; dropped: number; usd: number; at: string; error?: string; calls?: number; pages?: string[]; questions?: number; mergeDropped?: number; writeSkipped?: string[] };
  /** PLAN_IMPROVE 0.2: wiki files that could not be read, so this night's writes there were NOT taken back */
  retractSkipped?: string[];
  date: string;
  runId: string;
  status: RunStatus;
  reason: string;
  fingerprint: string;
  /** 30 §5.1: 2 = `fingerprint` covers content; absent = a v1 print (ids only), upgraded in place without a model call. */
  fpVersion?: number;
  counts: Record<string, number>;
  truncated: number;
  errors: string[];
  warnings?: string[];
  at: string;
}

export interface NightlyConfig {
  enabled: boolean;
  pausedUntil?: string; // YYYY-MM-DD inclusive — "今晚不整理"
  calendarExclude?: string[]; // calendar names never read (e.g. "Birthdays")
  calendarNotes?: boolean; // author opt-in: read notes of events they organised (PLAN_M4_2 §13 E1)
  /** 30 §3: the weekly patterns call (D) — on unless set to false (author 2026-11-24: on by default, can be turned off) */
  weeklyPatterns?: boolean;
  /** 30 §7.4 (author 11-24): show mood and life on the home page — asked at first setup; unanswered = off */
  homeMood?: boolean;
  /** 61 step 4 (第一晚): the local day the nightly was switched on (setNightly). Plain runs never read a day before it.
   * Absent (switched on before step 4) → exactly the old behaviour: no record yet → today only (B15), else 7 days back. */
  enabledOn?: string;
  /** 61 step 4 3a (「今晚先别写」): days whose words never go into the diary — not by any run, manual or not, not by
   * search, the weekly patterns or the seed. Only added to; `resume` takes back today, `--unskip D` any day. */
  skippedDays?: string[];
}

export { writeJsonAtomic, readJsonStrict } from "./jsonFile";

export class NightlyPaths {
  constructor(readonly dataDir: string) {}
  traces = (d: string) => path.join(this.dataDir, "wiki", "traces", `${d}.json`);
  run = (d: string) => path.join(this.dataDir, "wiki", "runs", `${d}.json`);
  config = () => path.join(this.dataDir, "nightly", "config.json");
  lock = () => path.join(this.dataDir, "nightly", "lock");
  draft = (d: string) => path.join(this.dataDir, "wiki", "drafts", `${d}.json`);
}

export async function readConfig(p: NightlyPaths): Promise<NightlyConfig> {
  return (await readJsonStrict<NightlyConfig>(p.config())) ?? { enabled: true };
}
export function isPaused(cfg: NightlyConfig, today: string): boolean {
  return !cfg.enabled || (!!cfg.pausedUntil && today <= cfg.pausedUntil);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const SKIPPED_DAYS_BROKEN = "nightly/config.json: skippedDays is not a list — every day is treated as excluded until it is fixed";
/** 61 step 4 3a: the days nothing is written for or sent from — skippedDays ∪ the CURRENT pausedUntil (so a day paused
 * before step 4 shipped counts too; earlier pauses were overwritten and can't be found, 61 §6). A skippedDays that isn't a
 * list throws: the callers fail closed (nothing processed, nothing sent). */
export function excludedDaysOf(cfg: NightlyConfig): Set<string> {
  const raw = (cfg as { skippedDays?: unknown }).skippedDays;
  if (raw !== undefined && !Array.isArray(raw)) throw new Error(SKIPPED_DAYS_BROKEN);
  const out = new Set<string>((Array.isArray(raw) ? raw : []).filter((d): d is string => typeof d === "string" && DAY.test(d)));
  if (typeof cfg.pausedUntil === "string" && DAY.test(cfg.pausedUntil)) out.add(cfg.pausedUntil);
  return out;
}
/** The one place every reader asks (61 step 4 brief §3). An unreadable config THROWS (readJsonStrict) — never "none". */
export async function excludedDays(p: NightlyPaths): Promise<Set<string>> {
  return excludedDaysOf(await readConfig(p));
}
/** The skippedDays to keep when pausedUntil is about to be overwritten or cleared: a pausedUntil that isn't already in the
 * list (one set before step 4) is carried into it, so excludedDays() never shrinks except by `resume` / `--unskip`. */
export function carriedSkips(cfg: NightlyConfig): string[] {
  const list = Array.isArray(cfg.skippedDays) ? cfg.skippedDays : [];
  const p = cfg.pausedUntil;
  return typeof p === "string" && DAY.test(p) && !list.includes(p) ? [...list, p] : [...list];
}
/** `--unskip D` (61 step 4 decision 3): D's words may go into the diary again — out of skippedDays, and pausedUntil cleared
 * when it is D. Returns the new config, or null when D wasn't excluded. */
export function unskipDay(cfg: NightlyConfig, day: string): NightlyConfig | null {
  if (!excludedDaysOf(cfg).has(day)) return null;
  return { ...cfg, skippedDays: carriedSkips(cfg).filter((d) => d !== day), ...(cfg.pausedUntil === day ? { pausedUntil: undefined } : {}) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

/** One nightly at a time. A lock is stale only if its process is gone (not after a timeout). */
export async function withLock<T>(p: NightlyPaths, fn: () => Promise<T>): Promise<T | "locked"> {
  await fs.mkdir(path.dirname(p.lock()), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await fs.open(p.lock(), "wx");
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      await fh.close();
      try {
        return await fn();
      } finally {
        await fs.rm(p.lock(), { force: true });
      }
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const held = await readJsonStrict<{ pid: number }>(p.lock()).catch(() => null);
      if (held && alive(held.pid)) return "locked";
      await fs.rm(p.lock(), { force: true }); // holder died — take over once
    }
  }
  return "locked";
}

/** §13 B1, at the start of a night: with the "all projects" policy, projects found since are granted explicitly (audited)
 * before the sources are built. No policy → nothing is discovered (discovery opens every transcript head). */
export async function reconcileProjects(dataDir: string, extraRepos: string[] = [], ccDir = claudeProjectsDir(), codexDir: string | null = codexDirFor(ccDir)): Promise<string[]> {
  const store = new ConsentStore(dataDir);
  if ((await store.policy())?.scope !== "all") return [];
  return (await store.reconcile(await discoverSources(extraRepos, ccDir, undefined, codexDir))).map((s) => s.label);
}

/** The sources tonight's run will read — consent decided NOW, from the records. */
/** S9's `<dataDir>/cloud/team-folders.json`, read through S9's own store (format untouched). A missing file = no folders.
 * F8 / S3-1: a BROKEN file is null, never "no bindings": that night has no Drive source, the stored `drive:*` records are
 * kept (mergeStored) and the project cards' team-file lines are left as they are (driveCardUpdates); the 连接服务 page
 * shows the error. */
export async function readTeamFolders(dataDir: string): Promise<TeamFolder[] | null> {
  const store = new TeamFolders(path.join(dataDir, "cloud", "team-folders.json"));
  const list = await store.load();
  return store.error() ? null : list;
}
export const TEAM_FOLDERS_BROKEN = "team-folders.json can't be read — stored team-file records and card lines kept as they are; fix it on the 设置 page";

export interface NightState {
  driveCheckedAt?: string;
  /** 61 step 4 decision 5: the last plain run (no --date / --backfill / --dry-run) that finished — when, and the days it
   * looked at. The evidence that "last night ran" even when no day changed (no run record is written then). */
  lastPlainRun?: { at: string; dates: string[] };
}
export const nightStateFile = (p: NightlyPaths) => path.join(p.dataDir, "nightly", "state.json");
const startOfDay = (day: string) => new Date(`${day}T00:00:00`).toISOString();

export interface BuildOpts {
  calendarRunner?: HelperRunner;
  googleRunner?: HelperRunner | null;
  /** tests: a fixture Codex sessions folder */
  codexDir?: string;
  /** B20: the Drive check (built by the caller from the Google grant); absent or null → no Drive source */
  drive?: () => Promise<DriveCheck | null>;
  /** B14: the task records + full answers; defaults to `<dataDir>/agents` */
  agentTasks?: { tasks: () => Promise<AgentTask[]>; fullResult: (id: string) => Promise<string | null> };
  today?: string;
}

/** B14: what Gohan's own task list holds, read the way AgentService reads it (no service started). */
export function storedAgentTasks(dataDir: string): { tasks: () => Promise<AgentTask[]>; fullResult: (id: string) => Promise<string | null> } {
  const dir = path.join(dataDir, "agents");
  return {
    tasks: async () => (existsSync(path.join(dir, "tasks.json")) ? readStore(path.join(dir, "tasks.json"), TASKS) : []),
    fullResult: async (id) => (/^t[0-9a-f]{8}$/.test(id) ? fs.readFile(path.join(dir, "results", `${id}.md`), "utf8").catch(() => null) : null),
  };
}

/** F7 / S2-A: a task's session is Gohan's until this long after the task ended (Stop = SIGINT, SIGTERM 5 s later, SIGKILL
 * 10 s after that; F8 / S3-4: a stopped task's endedAt is moved to when its process actually exited); after it, entries
 * are the author's own 「接手」 in the same session. */
export const GOHAN_SESSION_GRACE_MS = 60_000;
/** F7 / S2-A: the Claude Code sessions Gohan itself started, by the session id each task records from `claude -p`'s init
 * event (`claudeSession`). Both records are read: tasks.json (keeps the last 200 tasks, has the end time) and the per-task
 * run manifests (`agents/run/<id>.json`, pruned with the task list after 30 days; no end time → the whole session is
 * Gohan's). Older sessions are left to the prompt-opening fallback. F8 / S3-3: a manifest folder or file that can't be
 * read or parsed (anything but ENOENT) throws — the Claude Code source fails that night, as with a broken tasks.json.
 * Relay steps are tasks too. Codex tasks run `codex exec --ephemeral` (no session file; the Codex source also skips exec
 * sessions). */
export async function gohanSessions(dataDir: string, tasks: () => Promise<AgentTask[]>): Promise<GohanSessions> {
  const out: GohanSessions = new Map();
  for (const t of await tasks()) {
    if (typeof t.claudeSession !== "string" || !t.claudeSession) continue;
    const until = t.status !== "running" && typeof t.endedAt === "number" ? t.endedAt + GOHAN_SESSION_GRACE_MS : Infinity;
    out.set(t.claudeSession, Math.max(out.get(t.claudeSession) ?? -Infinity, until));
  }
  const run = path.join(dataDir, "agents", "run");
  const missing = (e: any) => { if (e?.code === "ENOENT") return null; throw e; };
  for (const n of (await fs.readdir(run).catch(missing)) ?? []) {
    if (!/^t[0-9a-f]{8}\.json$/.test(n)) continue;
    const raw = await fs.readFile(path.join(run, n), "utf8").catch(missing); // pruned meanwhile → gone, not an error
    if (raw === null) continue;
    let m: any;
    try { m = JSON.parse(raw); } catch { throw new Error(`run manifest ${n} can't be parsed`); }
    const sid = m?.claudeSession;
    if (typeof sid === "string" && sid && !out.has(sid)) out.set(sid, Infinity);
  }
  return out;
}
/** F7 / S2-A fallback only: the fixed first line of each prompt Gohan sends `claude -p` (taken from the builders, so it
 * follows any wording change). A session the task records miss but that opens with one of these is Gohan's. */
export const gohanPromptOpenings = (): string[] =>
  [buildAskPrompt("", ""), buildChangePrompt("", ""), buildRelayDraftPrompt("", "", "codex"), buildRelayReviewPrompt("", "claude", "X")].map((s) => s.split("\n")[0]!.trim());

export async function buildSources(dataDir: string, ccDir = claudeProjectsDir(), opts: BuildOpts = {}): Promise<{ sources: TraceSource[]; granted: Set<string>; keep: Set<string>; labels: string[]; drive?: ReturnType<typeof driveSource>; keepDrive?: boolean; warnings?: string[] }> {
  const records = await new ConsentStore(dataDir).all();
  // §13 B3: collected and sent to the model = project MEMORY only; stored evidence is kept while read OR memory is on
  const projects = memoryProjects(records);
  const granted = new Set(projects.map((p) => p.id));
  const teamFolders = await readTeamFolders(dataDir);
  const folders = teamFolders ?? [];
  // a team folder's stored changes are kept while the folder is still chosen; a broken record keeps every one (F8 / S3-1)
  const keep = new Set([...granted, ...grantedProjects(records).map((p) => p.id), ...folders.map((f) => `drive:${f.id}`)]);
  const keepDrive = teamFolders === null;
  const store = new JsonStore(dataDir);
  const sources: TraceSource[] = [];
  const agentTasks = opts.agentTasks ?? storedAgentTasks(dataDir);
  const cc = { gohanSessions: () => gohanSessions(dataDir, agentTasks.tasks), gohanPromptOpenings: gohanPromptOpenings() };
  for (const p of projects) sources.push(claudeCodeSource(p, ccDir, cc), gitSource(p));
  const codexDir = opts.codexDir ?? codexDirFor(ccDir); // a fixture Claude Code folder → no real Codex sessions
  if (projects.length && codexDir) sources.push(codexSource(projects, { dir: codexDir, reported: fileReported(path.join(dataDir, "nightly", "codex-reported.json")) }));
  sources.push(agentTaskSource(agentTasks, granted));
  sources.push(
    assistantSource(path.join(dataDir, "assistant"), granted),
    practiceSource(path.join(dataDir, "projects"), (pid) => store.listSessions(pid)),
    answerSource(path.join(dataDir, "wiki", "days")),
    marksSource(path.join(dataDir, "marks")),
  );
  const labels = [...projects.map((p) => `${p.label} (Claude Code + Codex + git)`), "tasks sent through Gohan", "assistant conversations", "speaking practice", "answers", "bookmarks"];
  let drive: ReturnType<typeof driveSource> | undefined;
  if (opts.drive && folders.length) {
    const st = new NightlyPaths(dataDir);
    const now = opts.today ?? today();
    drive = driveSource({ drive: opts.drive, since: async () => (await readJsonStrict<NightState>(nightStateFile(st)))?.driveCheckedAt ?? startOfDay(now) });
    sources.push(drive);
    labels.push(`team folders on Google Drive (${folders.length}, names and editors only)`);
  }
  if (records[CALENDAR_CONSENT_ID]?.granted === true) {
    const cfg = await readConfig(new NightlyPaths(dataDir));
    let runner = opts.calendarRunner ?? openRunner(await ensureBuilt(dataDir));
    // the author's Google calendar, read directly when linked (it isn't necessarily in the Mac Calendar app)
    const google = opts.googleRunner !== undefined ? opts.googleRunner : await linkedGoogleRunner(dataDir);
    if (google) runner = mergeRunners(google, runner);
    const ledger = (await fs.readFile(path.join(dataDir, "google", "created.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    sources.push(calendarSource(runner, cfg.calendarExclude, { notes: cfg.calendarNotes === true, isJarvisEvent: ledgerMatcher(ledger) }));
    labels.push((google ? "Google + Apple Calendar" : "Apple Calendar") + (cfg.calendarNotes ? " (+ notes of your own events)" : ""));
  }
  return { sources, granted, keep, labels, ...(drive ? { drive } : {}), ...(keepDrive ? { keepDrive, warnings: [TEAM_FOLDERS_BROKEN] } : {}) };
}

/** B20: after the night's records were stored, the next Drive check starts from this one. */
export async function driveChecked(p: NightlyPaths, src: { drive?: ReturnType<typeof driveSource> }): Promise<void> {
  const at = src.drive?.checkedAt();
  if (!at) return;
  const cur = (await readJsonStrict<NightState>(nightStateFile(p))) ?? {};
  await writeJsonAtomic(nightStateFile(p), { ...cur, driveCheckedAt: at });
}

/** 61 step 4 decision 5: a plain run finished — merged into nightly/state.json (driveCheckedAt and anything else kept). */
export async function plainRunDone(p: NightlyPaths, dates: string[], at: Date = new Date()): Promise<void> {
  const cur = (await readJsonStrict<NightState>(nightStateFile(p))) ?? {};
  await writeJsonAtomic(nightStateFile(p), { ...cur, lastPlainRun: { at: at.toISOString(), dates: [...dates] } });
}

/** A Google runner when the author linked Google with the calendar scope; a data copy never touches it (as the server). */
async function linkedGoogleRunner(dataDir: string): Promise<HelperRunner | null> {
  if (process.env.SP_DATA_DIR && process.env.SP_GOOGLE !== "1") return null;
  try {
    const client = await loadClient(dataDir);
    const store = new KeychainSecrets(await ensureKeychainHelper(dataDir));
    const grant = await readGrant(store);
    if (!grant || !grant.scope.split(" ").includes(SCOPE_CAL)) return null;
    return googleCalendarRunner(new GCalApi(new GoogleAuth({ client, store })));
  } catch { return null; }
}

/** B20: the Drive check for tonight — only with a Google grant that has 读 Google 文档 and at least one chosen team folder.
 * A data copy never touches the Keychain or Google (as the server). Anything missing → null (no Drive source). */
export async function linkedDriveCheck(dataDir: string): Promise<DriveCheck | null> {
  if (process.env.SP_DATA_DIR && process.env.SP_GOOGLE !== "1") return null;
  const folders = await readTeamFolders(dataDir);
  if (!folders?.length) return null;
  const client = await loadClient(dataDir);
  const store = new KeychainSecrets(await ensureKeychainHelper(dataDir));
  const grant = await readGrant(store);
  if (!grant || !grantedCaps(grant.scope).docsRead) return null;
  const auth = new GoogleAuth({ client, store });
  const drive = driveTransport((force) => auth.accessToken(force));
  return new CloudDocs(() => ({ drive, driveFolders: () => folders.map((f) => f.id) }));
}

export interface DayOutcome {
  date: string;
  /** "excluded": a day the author said not to write (3a) — nothing collected, nothing stored */
  action: "written" | "unchanged" | "empty" | "dry-run" | "excluded";
  record?: RunRecord;
  traces?: DayTraces;
}

/** Collect one day and store traces + run record (unless nothing changed or dryRun). */
export async function processDay(p: NightlyPaths, day: string, src: { sources: TraceSource[]; granted: Set<string>; keep?: Set<string>; keepDrive?: boolean; warnings?: string[] }, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<DayOutcome> {
  // 61 step 4 3a: checked here, for every day, right before it is read — whoever called (plain, --date, --backfill,
  // --force, a direct call) and even when the button was pressed while the run was going. Unreadable config → throws.
  if ((await excludedDays(p)).has(day)) return { date: day, action: "excluded" };
  const fresh = await collectDay(day, src.sources);
  const stored = await readJsonStrict<DayTraces>(p.traces(day));
  const merged = mergeStored(fresh, stored, src.keep ?? src.granted, { keepDrive: src.keepDrive === true });
  const errors = merged.sources.flatMap((s) => s.errors.map((e) => `${s.name}: ${e}`));
  const warnings = [...(src.warnings ?? []), ...merged.sources.flatMap((s) => (s.warnings ?? []).map((w) => `${s.name}: ${w}`))];
  const g = gate(merged);
  const counts: Record<string, number> = {};
  for (const t of merged.traces) counts[t.source] = (counts[t.source] ?? 0) + 1;
  const record: RunRecord = {
    date: day,
    runId: `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
    status: errors.length ? "failed" : g.worth ? "collected" : "skipped",
    reason: errors.length ? `source error(s): ${errors.length}` : g.reason,
    fingerprint: fingerprint(merged),
    fpVersion: FP_VERSION,
    counts,
    truncated: merged.sources.reduce((n, s) => n + s.truncated, 0),
    errors,
    ...(warnings.length ? { warnings } : {}),
    at: new Date().toISOString(),
  };
  if (opts.dryRun) return { date: day, action: "dry-run", record, traces: merged };
  if (!merged.traces.length && !errors.length && !stored) return { date: day, action: "empty" };
  let prev = await readJsonStrict<RunRecord>(p.run(day));
  if (prev && prev.fpVersion !== FP_VERSION && !errors.length) {
    // 30 §5.1: a v1 record (ids only). Never re-review a day just because the print changed format: when the stored
    // evidence is what that record described, its v2 baseline is the STORED evidence (so a change made before the upgrade
    // is still seen below); else, ids unchanged → the fresh evidence is the baseline. Neither calls a model.
    const upgraded = stored && fingerprintV1(stored) === prev.fingerprint ? fingerprint(stored)
      : fingerprintV1(merged) === prev.fingerprint ? record.fingerprint : null;
    if (upgraded) {
      prev = { ...prev, fingerprint: upgraded, fpVersion: FP_VERSION };
      if (!opts.dryRun && prev.fingerprint === record.fingerprint) await writeJsonAtomic(p.run(day), prev);
    }
  }
  if (!opts.force && prev && prev.status !== "failed" && prev.fingerprint === record.fingerprint && !errors.length) return { date: day, action: "unchanged", record: prev };
  if (prev?.status === "undone" && !opts.force) return { date: day, action: "unchanged", record: prev }; // the author took it back
  if (prev?.status === "done" && !errors.length && !opts.force) {
    // debounce late activity: re-review a finished night only if the NEW traces alone are worth it
    const before = new Set((stored?.traces ?? []).map((t) => t.id));
    const fresh2 = merged.traces.filter((t) => !before.has(t.id));
    // D3 (30 §1.1): the same id with different text is NOT trivial — the page was written from the old words
    if (!changedTexts(stored, merged).length && !gate({ ...merged, traces: fresh2 }, { authorLines: AUTHOR_LINES_LATE }).worth) {
      await writeJsonAtomic(p.traces(day), merged);
      const kept = { ...prev, fingerprint: record.fingerprint, reason: `${prev.reason}; late trivial activity kept as evidence` };
      await writeJsonAtomic(p.run(day), kept);
      return { date: day, action: "written", record: kept, traces: merged };
    }
  }
  // review S2-1: a draft from before content prints (no fpVersion) is keyed by ids only. Once the same ids carry new words,
  // it no longer matches what will be sent — mark it so runNight never reuses it (the new words reach A).
  if (!errors.length && stored && changedTexts(stored, merged).length) {
    const draft = await readJsonStrict<{ fpVersion?: number; fingerprint?: string }>(p.draft(day)).catch(() => null);
    if (draft && draft.fpVersion !== FP_VERSION) await writeJsonAtomic(p.draft(day), { ...draft, fingerprint: "v1-words-changed", fpVersion: FP_VERSION });
  }
  // a failed collection never replaces good stored evidence with a partial set
  if (!errors.length) await writeJsonAtomic(p.traces(day), merged);
  await writeJsonAtomic(p.run(day), record);
  return { date: day, action: "written", record, traces: merged };
}

export const nightlyModel = () => process.env.MODEL_NIGHTLY || "claude-opus-5-5"; // eval 2026-10-29: Opus 0/0/0 %

/** §13 B3: what may be sent to the model right now — the projects whose memory is on, and whether any project is
 * read-only (reading on, memory off: its records stay on disk as evidence). A broken consent file reads as none. */
export async function sendScope(dataDir: string): Promise<{ memory: Set<string>; readOnly: boolean; broken?: true }> {
  const store = new ConsentStore(dataDir);
  if (await store.broken()) return { memory: new Set(), readOnly: true, broken: true }; // which memory is off is unknown
  const records = await store.all();
  const memory = new Set(memoryProjects(records).map((x) => x.id));
  return { memory, readOnly: grantedProjects(records).some((x) => !memory.has(x.id)) };
}
/** Review S2-2: with an unreadable consent record no review runs — nothing is sent — and the run record says why. */
export const CONSENT_UNREADABLE = "授权记录（consent.json）读不了——今晚没有整理，什么也没送给模型";
/** §13 B3: a day's stored records minus what came from projects whose memory is off NOW (kept on disk while reading is
 * on, never sent): their project records, and assistant replies that read them (`meta.read`). A stored reply from before
 * `meta.read` was recorded can't say what it read: while some project is read-only, an untrusted one is held back too.
 * Team-folder records are left to `forModel` (code-only, never sent either). */
export function memoryOnly(d: DayTraces, s: { memory: Set<string>; readOnly: boolean }, answers?: AnswerGuard & { held?: HeldSources }): DayTraces {
  const ok = (t: Trace) => {
    // review S2/S3: an answer quotes its question, and a question may quote a project's records. While some project is
    // read-only: an answer whose question carries its sources goes only when none of them is held now (`answers.held`, from
    // heldSources); one that can't say (older answers) is held back — fail closed, as for untrusted replies above.
    // 32 §3 (coordinator 11-24): the same holds with NO read-only project left — a project revoked (reading and memory off,
    // records kept) still holds an answer citing its records (`answers.answerHeld`), and an answer without sources goes only
    // when code can show it can't quote a project that is revoked or was purged (`answers.unprovable`, by its question's day).
    if (t.source === "answer") {
      if (!answers) return !s.readOnly; // before the guard is known (the first print): as before
      return answerSendable(t.meta?.sources, /^answer:(\d{4}-\d{2}-\d{2}):/.exec(t.id)?.[1], s, answers);
    }
    if (t.projectId) return t.projectId.startsWith("drive:") || s.memory.has(t.projectId);
    if (t.source !== "assistant" || !t.text.startsWith("assistant replied")) return true;
    const read = t.meta?.read;
    if (Array.isArray(read)) return read.every((id: string) => s.memory.has(id));
    return !(s.readOnly && t.untrusted);
  };
  return { ...d, traces: d.traces.filter(ok) };
}

/** 32 §3 / 33 §1: may an author's answer (its question's sources, the question's day) be sent now — the ONE test for
 * answers, whether they reach A as records or B as "recent questions". */
export function answerSendable(src: unknown, qDay: string | undefined, s: { readOnly: boolean }, answers: AnswerGuard & { held?: HeldSources }): boolean {
  if (Array.isArray(src) && src.length > 0) return !(s.readOnly && answers.held?.(src)) && !answers.answerHeld?.(src);
  if (s.readOnly) return false;
  return !!answers.unprovable && !!qDay && !answers.unprovable(qDay);
}

/** 33 §1: the open questions still hanging and those the author answered in the last RECENT_DAYS days, before `day`.
 * A question's text is content: it is shown to B only when it carries sources and every one may be sent now (the
 * answer test with sources — none held, none missing); the author's answer only when `answerSendable`; a mark's item
 * words only when the item's sources may be sent. Unshown ones still go to code (never asked again). */
export async function recentQuestions(wiki: WikiStore, day: string, s: { readOnly: boolean }, answers: AnswerGuard & { held?: HeldSources }, origin = `nightly:${day}`): Promise<RecentQuestion[]> {
  const from = addDays(day, -RECENT_DAYS);
  const days = (await wiki.listReadableDays()).filter((d) => d.date < day).sort((a, b) => a.date.localeCompare(b.date));
  const out: RecentQuestion[] = [];
  const itemOf = (date: string, id: string) => days.find((d) => d.date === date)?.items.find((i) => i.id === id);
  const okSources = (src: string[] | undefined) => !!src?.length && answerSendable(src, undefined, s, answers);
  // 35 §1: a fold this night made on an earlier run is taken back before tonight writes — judged as if it were not there
  const fold = (q: Question) => !!q.foldedInto && q.foldedInto.origin !== origin && foldActive(q, days.find((d) => d.date === q.foldedInto!.date));
  for (const d of days) {
    const ans = new Map(d.answers.map((a) => [a.questionId ?? questionId(d.date, a.question), a]));
    for (const q of normaliseQuestions(d)) {
      if (q.kind !== "open" || q.text === PURGED_QUESTION) continue;
      const a = ans.get(q.id);
      const shown = okSources(q.sources);
      if (a) {
        if (new Date(a.at).toLocaleDateString("sv-SE") < from) continue;
        out.push({ key: "", date: d.date, id: q.id, text: q.text, state: "answered", shown, ...(shown && answerSendable(a.sources, d.date, s, answers) ? { answer: a.answer } : {}) });
        continue;
      }
      if (q.expiresAt && q.expiresAt < day) continue;
      // a mark this night made on an earlier run is taken back before tonight writes — judged as if it were not there
      // …and an open mark whose item is gone (review r3-1) is no mark: the question is open, and may be marked again
      const mark = q.answeredBy?.status === "open" && (q.answeredBy.origin === origin || !itemOf(q.answeredBy.date, q.answeredBy.itemId)) ? undefined : q.answeredBy;
      if (mark?.status === "open") {
        const it = itemOf(mark.date, mark.itemId);
        out.push({ key: "", date: d.date, id: q.id, text: q.text, state: "looks", shown, by: { date: mark.date, ...(mark.kind === "moot" ? { kind: "moot" as const } : {}), ...(it && okSources(it.sources) ? { text: it.text } : {}) } });
      } else out.push({ key: "", date: d.date, id: q.id, text: q.text, state: "open", shown, ...(mark ? { notYet: true } : {}), ...(fold(q) ? { folded: { date: q.foldedInto!.date } } : {}) });
    }
  }
  out.forEach((q, n) => (q.key = `Q${n + 1}`));
  return out;
}

/** §13 B3 (author 2026-11-24, option a): the stored records — any day — the model must not see now, as a test on a list of
 * source ids. Wiki text written on earlier nights (entries, 等我处理, story steps, earlier daily items; summaries and goals
 * as a whole, the author's own included) citing one of them is not sent. Only while some project is read-only (reading on,
 * memory off: its records are still on disk to recognise); otherwise undefined = everything sent exactly as before. */
export async function heldSources(p: NightlyPaths, scope: { memory: Set<string>; readOnly: boolean }): Promise<HeldSources | undefined> {
  if (!scope.readOnly) return undefined;
  const dir = path.join(p.dataDir, "wiki", "traces");
  const held = new Set<string>();
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) continue;
    let day: DayTraces | null;
    try {
      day = await readDayCached(path.join(dir, n));
    } catch (e: any) { // a broken file fails the night (nothing sent) — and the run record names it (review S3-6)
      throw new Error(`stored records ${n} can't be read, so what to hold back is unknown — nothing sent (${String(e?.message ?? e).slice(0, 120)})`);
    }
    if (!day) continue;
    const sent = new Set(memoryOnly(day, scope).traces.map((t) => t.id));
    for (const t of day.traces) if (t.source !== "answer" && !sent.has(t.id)) held.add(t.id); // answers: judged by their sources
  }
  return held.size ? (s) => !!s?.some((x) => held.has(x)) : undefined;
}
/** 32 §3: what decides whether an author's answer may be sent (answers only — B, C and D keep `heldSources`). */
export interface AnswerGuard {
  /** any stored record that can't be sent now (whatever the read-only state), or a source that is no longer stored at all
   * (purged — what it said is unknown): an answer citing one is held */
  answerHeld?: HeldSources;
  /** an answer WITHOUT sources whose question was asked on day q: true = code can't show it doesn't quote a project that
   * is revoked or was purged → held */
  unprovable?: (q: string) => boolean;
}
/** 32 §3 (fail closed): (b) the earliest day of any stored record that can't be sent now (a project whose memory is off,
 * revoked without purging included) — a question asked that day or later may quote it; (c) every purge: wiki/purges.json
 * ({at, firstRecord}) plus older "purge" lines in audit.jsonl (no firstRecord → from the start) — a question asked between
 * the project's first record and the purge may have quoted it. Anything unreadable → every sourceless answer is held. */
export async function answerGuard(p: NightlyPaths, scope: { memory: Set<string>; readOnly: boolean }): Promise<AnswerGuard> {
  const all = (): AnswerGuard => ({ unprovable: () => true });
  const dir = path.join(p.dataDir, "wiki", "traces");
  const held = new Set<string>();
  const stored = new Set<string>();
  let first: string | undefined;
  for (const n of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) continue;
    let day: DayTraces | null;
    try { day = await readDayCached(path.join(dir, n)); } catch { return all(); }
    if (!day) continue;
    const sent = new Set(memoryOnly(day, scope).traces.map((t) => t.id));
    for (const t of day.traces) stored.add(t.id);
    for (const t of day.traces) if (t.source !== "answer" && !sent.has(t.id)) { held.add(t.id); if (!first || n.slice(0, 10) < first) first = n.slice(0, 10); }
  }
  const spans: { from: string; to: string }[] = [];
  try {
    const log = await readJsonStrict<{ at: string; firstRecord: string | null }[]>(path.join(p.dataDir, "wiki", "purges.json"));
    for (const x of log ?? []) if (x.firstRecord) spans.push({ from: x.firstRecord, to: x.at.slice(0, 10) });
    const audit = await fs.readFile(path.join(p.dataDir, "wiki", "audit.jsonl"), "utf8").catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
    for (const line of audit.split("\n")) {
      if (!line.trim() || !line.includes('"purge"')) continue;
      const a = JSON.parse(line); // a broken line that mentions purge: unknown → caught below, all held
      if (a.action === "purge" && !("firstRecord" in a)) spans.push({ from: "0000-00-00", to: String(a.at).slice(0, 10) }); // before 32 §3: unknown start
    }
  } catch { return { answerHeld: (s: string[] | undefined) => !!s?.some((x) => held.has(x) || !stored.has(x)), unprovable: () => true }; }
  return {
    answerHeld: (s: string[] | undefined) => !!s?.some((x) => held.has(x) || !stored.has(x)),
    unprovable: (q) => (!!first && first <= q) || spans.some((x) => x.from <= q && q <= x.to),
  };
}
/** Review S3-6: a backfill reviews up to 8 days in one process — each stored day file is parsed once while unchanged. */
const dayCache = new Map<string, { mtimeMs: number; size: number; day: DayTraces | null }>();
async function readDayCached(file: string): Promise<DayTraces | null> {
  const st = await fs.stat(file).catch((e) => { if (e?.code === "ENOENT") return null; throw e; });
  if (!st) return null;
  const hit = dayCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.day;
  const day = await readJsonStrict<DayTraces>(file);
  dayCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, day });
  return day;
}

export const MAX_CALLS_PER_DATE = 4; // A (daily) + B (merge) + C (stories) + one retry (PLAN_M4_2 §4, §14)

const wikiOf = (p: NightlyPaths) => new JsonWikiStore(path.join(p.dataDir, "wiki"));

/** Phase B+C: daily page (call A, reused when the evidence is unchanged) → entity merge (call B) →
 * write under the wiki lock with status "writing" first, so a crash is recoverable. A failure
 * writes nothing to the wiki; the next run retries. */
export const NO_ANTHROPIC_KEY = "没有 Anthropic 密钥（.env 和钥匙串里都没有）——今晚只收集了记录，没有整理";

/** B11: before a reviewing night, find the keys the way the server does (environment / .env, then the Keychain).
 * Returns where each key came from, for the log — never a key. */
export async function nightKeys(dataDir: string, env: NodeJS.ProcessEnv = process.env, store?: () => Promise<SecretStore>): Promise<Record<string, KeySource>> {
  return (await loadProviderKeys({ env, dataDir, ...(store ? { store } : {}) })).keySources();
}

export async function runNight(p: NightlyPaths, day: string, opts: { call?: ParseCall; makeCall?: (apiKey: string) => ParseCall; env?: NodeJS.ProcessEnv; model?: string; force?: boolean } = {}): Promise<"no-run" | "not-collected" | "unchanged" | "done" | "failed" | "excluded"> {
  if ((await excludedDays(p)).has(day)) return "excluded"; // 61 step 4 3a: no model call, nothing written (see processDay)
  const rec = await readJsonStrict<RunRecord>(p.run(day));
  if (!rec) return "no-run";
  if (rec.status === "done" && !opts.force) return "unchanged";
  if (rec.status !== "collected" && !(opts.force && rec.status === "done")) return "not-collected";
  const stored = (await readJsonStrict<DayTraces>(p.traces(day)))!;
  // §13 B3: the store keeps read ∪ memory; what reaches the model is re-checked against the CURRENT memory grants
  const scope = await sendScope(p.dataDir);
  // (answers are judged once what is held is known — below, inside the try: a broken record fails the night)
  let traces = memoryOnly(stored, scope);
  // nothing held back → exactly as before (same key, a stored draft is reused); else a key that changes with the sent set
  const prints = () => ({
    sent: traces.traces.length === stored.traces.length ? rec.fingerprint : `${rec.fingerprint}~${fingerprint(traces)}`,
    // 30 §5.1: a draft written before content prints (no fpVersion) is reused when its v1 key matches what is sent now
    legacy: traces.traces.length === stored.traces.length ? fingerprintV1(stored) : `${fingerprintV1(stored)}~${fingerprintV1(traces)}`,
  });
  let { sent: sentPrint, legacy: legacyPrint } = prints();
  const model = opts.model ?? nightlyModel();
  const wiki = wikiOf(p);
  let calls = 0;
  let usd = 0;
  let call: ParseCall;
  const once = async <T,>(f: () => Promise<{ usage: Usage } & T>): Promise<{ usage: Usage } & T> => {
    for (;;) {
      if (calls >= MAX_CALLS_PER_DATE) throw new Error(`call budget (${MAX_CALLS_PER_DATE}) exhausted`);
      calls++;
      try {
        const r = await f();
        usd += costUSD(model, r.usage);
        return r;
      } catch (e) {
        if (calls >= MAX_CALLS_PER_DATE) throw e;
      }
    }
  };
  try {
    const key = (opts.env ?? process.env).ANTHROPIC_API_KEY;
    if (opts.call) call = opts.call;
    else if (!key) throw new Error(NO_ANTHROPIC_KEY);
    else call = (opts.makeCall ?? ((k) => anthropicParse({ effort: "medium", apiKey: k })))(key);
    if (scope.broken) throw new Error(CONSENT_UNREADABLE);
    // B/C context: earlier nights' wiki text citing those records (author 11-24); a broken record fails the night
    const held = await heldSources(p, scope);
    const guard = await answerGuard(p, scope);
    traces = memoryOnly(stored, scope, { held, ...guard }); // 32 §3: answers are judged on their own
    ({ sent: sentPrint, legacy: legacyPrint } = prints());
    // step 3 — daily page (reuse the stored draft only if it was made from exactly the records sent now: a memory grant
    // switched off since then changes the sent set, so a draft that may quote that project is never reused)
    let draft = await readJsonStrict<DailyDraft & { fingerprint?: string; fpVersion?: number; usage?: Usage }>(p.draft(day));
    if (draft && !opts.force && draft.fpVersion !== FP_VERSION && draft.fingerprint === legacyPrint) {
      draft = { ...draft, fingerprint: sentPrint, fpVersion: FP_VERSION };
      await writeJsonAtomic(p.draft(day), draft);
    }
    if (!draft || draft.fingerprint !== sentPrint || opts.force) {
      const ctx = await reviewContext(p);
      const r = await once(() => reviewDay(traces, ctx, call, model));
      draft = { ...r.draft, fingerprint: sentPrint, fpVersion: FP_VERSION };
      await writeJsonAtomic(p.draft(day), { ...draft, usage: r.usage });
    }
    // step 4 — entity merge (skipped when nothing was kept)
    const origin = `nightly:${day}`;
    let plan: MergePlan = { inputs: [], questions: [], dropped: [] };
    // 30 §5.2: stale pages / stories are offered for a rewrite tonight — even on a night with nothing new for them
    const staleAll = (await wiki.listReadablePages()).filter((pg) => pg.stale && !(pg.type === "story" && pg.status === "done"));
    const offered: string[] = [];
    if (draft.items.length || staleAll.some((pg) => pg.type !== "story")) {
      const { list, tombstoned } = await candidates(wiki, draft, held, `nightly:${day}`);
      offered.push(...list.filter((c) => c.stale).map((c) => c.slug));
      const recent = await recentQuestions(wiki, day, scope, { held, ...guard }); // 33 §1
      const m = await once(() => proposeMerge(call, model, draft!, list, recent));
      plan = planMerge(m.raw, draft, list, tombstoned, new Map(traces.traces.map((t) => [t.id, t])), origin, recent);
    }
    // step 4b — story lines (call C), from the kept items + earlier days + active stories
    let storyWrites: StoryWrite[] = [];
    let storyDropped = 0;
    let storyCloses: { slug: string; title: string; proposal: CloseProposal }[] = [];
    if (draft.items.some((i) => i.kind !== "felt") || staleAll.some((pg) => pg.type === "story")) {
      const ctx = await storyContext(wiki, draft, held, `nightly:${day}`, (d) => readJsonStrict<DailyDraft>(p.draft(d))); // 32 §1: earlier days' entities, for topics
      offered.push(...ctx.stories.filter((s) => s.stale).map((s) => s.slug));
      const sent = new Map(traces.traces.map((t) => [t.id, t]));
      ctx.voiced = (srcs) => srcs.some((s) => authorVoiced(sent.get(s))); // 30 §4 rule 5
      if (ctx.earlier.length || ctx.stories.length) {
        const sc = await once(() => proposeStories(call, model, ctx, day));
        const sp = planStories(sc.raw, ctx, origin);
        storyWrites = sp.writes;
        storyDropped = sp.dropped.length;
        storyCloses = sp.closes;
      }
    }
    // step 5 — write: "writing" first, then retract this night's previous version, then write
    const written: string[] = [];
    const writeSkipped = new Set<string>(); // 0.2: a broken page is never written over — recorded, not fatal
    await wiki.locked(async () => {
      rec.status = "writing";
      await writeJsonAtomic(p.run(day), rec);
      const rr = await wiki.retractOrigin(origin);
      // 30 §2.3 / §4 rules 6–8: close proposals — C's (reached / ended) and code's (dormant: 21 days without a step; not
      // for a story getting steps tonight). Each one placed becomes a question, after conflicts, within the ≤2 a night.
      const growing = new Set(storyWrites.map((w) => w.slug).filter(Boolean));
      const dormant = dormantProposals((await wiki.listReadablePages()).filter((pg) => pg.type === "story" && !growing.has(pg.slug)), day)
        .map((d) => ({ ...d, proposal: { ...d.proposal, origin } }));
      const closeQs: Question[] = [];
      for (const c of [...storyCloses, ...dormant.map((d) => ({ ...d, title: "" }))]) {
        const pg = await wiki.proposeClose(c.slug, c.proposal);
        if (!pg) continue;
        const text = c.proposal.kind === "dormant" ? `「${pg.title}」${c.proposal.reason}。要把这条故事线收起来吗？` : `「${pg.title}」看起来${c.proposal.kind === "reached" ? "有结果了" : "结束了"}：${c.proposal.reason}。要把这条故事线收起来吗？`;
        closeQs.push({ id: questionId(day, `close:${pg.slug}:${c.proposal.kind}`), date: day, kind: "close", slug: pg.slug, text, expiresAt: addDays(day, 7), sources: pg.closeProposal?.sources ?? [] });
      }
      // an open 等我处理 that looks done: the ask is recorded on the item (once; quiet for 30 days after "not yet")
      const refused = new Set<string>();
      for (const pd of plan.pendingDone ?? []) if (!(await wiki.askPendingDone(pd.slug, pd.pendingId, day, origin, pd.item))) refused.add(pd.pendingId);
      const asked = plan.questions.filter((q) => !(q.kind === "pending" && refused.has(q.pendingId ?? "")));
      // 35 §1 / review S3-1: folds hold only into a question asked tonight — then (only then) its text and the marks change
      const folded = applyFolds([...asked.filter((q) => q.kind === "conflict"), ...closeQs, ...asked.filter((q) => q.kind !== "conflict")].slice(0, MAX_QUESTIONS), plan.answered ?? [], plan.folds ?? []);
      const questions = folded.questions;
      // D2 (30 §1.1): an empty re-review still replaces an earlier page of this day — its items no longer rest on anything
      // (saveDay keeps the author's answers and the questions they answered)
      if (draft!.items.length || draft!.observed.length || (await wiki.getDay(day))) await wiki.saveDay(dayReviewFrom(draft!, questions, rec.runId));
      if (folded.answered.length) await wiki.markAnswered(folded.answered, origin); // 33 §1 (after the retraction above)
      if (folded.folds.length) await wiki.markFolded(folded.folds, day, origin); // 35 §1
      const rb = await wiki.reconcileBeats(day, draft!.items); // earlier nights' beats of this day follow its (re)written items
      const skipped = [...new Set([...rr.skipped, ...rb.skipped])];
      if (skipped.length) rec.retractSkipped = skipped;
      else delete rec.retractSkipped;
      for (const input of plan.inputs) {
        try {
          written.push((await wiki.upsertPage(input, `nightly ${day} run ${rec.runId}`)).slug);
        } catch (e) {
          if (e instanceof BrokenPage) { e.slugs.forEach((x) => writeSkipped.add(x)); continue; }
          if (!(e instanceof TombstoneError)) throw e;
        }
      }
      const stories: string[] = [];
      for (const w of storyWrites) {
        try {
          stories.push((await wiki.upsertStory({ ...w, origin }, `nightly ${day} run ${rec.runId}`)).slug);
        } catch (e) {
          if (e instanceof BrokenPage) { e.slugs.forEach((x) => writeSkipped.add(x)); continue; }
          if (e instanceof NotAStory) { writeSkipped.add(e.slug); continue; } // D4: one story skipped, not the whole night
          if (!(e instanceof TombstoneError)) throw e;
        }
      }
      // 32 §2: after tonight's writes, at most one "are these two pages the same thing?" — within the night's questions
      const sameQ = await wiki.askSame(day, origin, plan.sameHints ?? [], MAX_QUESTIONS, sameCandidates).catch(() => null);
      // 30 §5.2: what was offered tonight is no longer stale (rewritten, or judged still true); then mark anything that
      // now points at a daily item that is gone (this night may have rewritten its own day)
      if (offered.length) await wiki.clearStale(offered);
      const nowStale = await wiki.staleGone();
      rec.status = "done";
      rec.review = { stories, storyDropped, ...(offered.length ? { staleOffered: offered.length } : {}), ...(nowStale.length ? { staleMarked: nowStale.length } : {}), ...(storyCloses.length ? { closes: storyCloses.length } : {}), ...(sameQ ? { sameAsked: 1 } : {}), model, fingerprint: rec.fingerprint, items: draft!.items.length, dropped: draft!.dropped.length, usd: Number(usd.toFixed(4)), at: new Date().toISOString(), calls, pages: written, questions: plan.questions.length, mergeDropped: plan.dropped.length, ...(writeSkipped.size ? { writeSkipped: [...writeSkipped] } : {}) };
      await writeJsonAtomic(p.run(day), rec);
    });
    return "done";
  } catch (e: any) {
    const cur = (await readJsonStrict<RunRecord>(p.run(day))) ?? rec;
    if (cur.status === "writing") await recoverInterrupted(p); // a crash mid-write: undo the partial night
    const after = (await readJsonStrict<RunRecord>(p.run(day))) ?? rec;
    after.status = "collected"; // evidence is fine; the next run retries the review
    // 61 step 4 postreview S3-2: this failure is the cause now — no longer "recovered from an interrupted write" (the pages
    // would keep saying 「没写完」 and hide a cause they can name)
    if (after.reason === "recovered from an interrupted write") after.reason = "review failed after an interrupted write";
    after.review = { model, fingerprint: rec.fingerprint, items: 0, dropped: 0, usd: Number(usd.toFixed(4)), at: new Date().toISOString(), calls, error: String(e?.message ?? e).slice(0, 300) };
    await writeJsonAtomic(p.run(day), after);
    return "failed";
  }
}

/** B14: the whole stored answer behind an 「任务回答」 chip. Only a day name and a trace id from fixed patterns reach the
 * file system (the id is looked up inside that day's file, never used as a path). null = bad request or not stored. */
export async function storedAgentResult(dataDir: string, date: string, id: string): Promise<"bad" | null | { id: string; text: string; project: string | null; at: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !AGENT_RESULT_TRACE.test(id)) return "bad";
  const day = await readJsonStrict<DayTraces>(path.join(dataDir, "wiki", "traces", `${date}.json`)).catch(() => null);
  const t = day?.traces.find((x) => x.id === id && x.source === "agent");
  return t?.full ? { id: t.id, text: t.full, project: t.project ?? null, at: t.at } : null;
}

/** B20: Drive changes reach a project card by CODE, not the model: one entry a night per bound page
 * ("团队资料：王某改了「报价单」「排期」"), origin `drive:D` (undo takes it back). Only pages that exist and are projects;
 * a folder bound to a missing page counts as unbound. Unchanged evidence → nothing rewritten (no false 「新」 on the card). */
export const DRIVE_NAMES_PER_ENTRY = 6;
export async function driveCardUpdates(p: NightlyPaths, day: string, traces: DayTraces, folders: TeamFolder[] | null): Promise<string[]> {
  if (folders === null) return []; // F8 / S3-1: a broken team-folders.json — which cards are bound is unknown: change nothing
  const wiki = wikiOf(p);
  const origin = `drive:${day}`;
  const want = new Map<string, { title: string; text: string; sources: string[] }>();
  const projects = new Map((await wiki.listReadablePages()).filter((pg) => pg.type === "project").map((pg) => [pg.slug, pg]));
  for (const f of folders) {
    const slug = boundProject(f, new Set(projects.keys())); // S9: a card that is gone (or not a project) = not bound
    if (!slug) continue;
    const ts = traces.traces.filter((t) => t.source === "drive" && t.projectId === `drive:${f.id}`).sort((a, b) => a.at.localeCompare(b.at));
    if (!ts.length) continue;
    const pg = projects.get(slug)!;
    const cur = want.get(pg.slug) ?? { title: pg.title, text: "", sources: [] };
    cur.sources.push(...ts.map((t) => t.id));
    want.set(pg.slug, cur);
  }
  const byId = new Map(traces.traces.map((t) => [t.id, t]));
  for (const w of want.values()) {
    const by = new Map<string, string[]>();
    for (const id of w.sources) {
      const t = byId.get(id)!;
      const who = t.meta?.modifiedBy === "我" ? "你" : t.meta?.modifiedBy || "有人";
      const name = /「(.*?)」/.exec(t.text)?.[1] ?? "";
      const list = by.get(who) ?? [];
      if (name && !list.includes(name)) list.push(name);
      by.set(who, list);
    }
    const parts = [...by].map(([who, names]) => `${who}改了${names.slice(0, DRIVE_NAMES_PER_ENTRY).map((n) => `「${n}」`).join("")}${names.length > DRIVE_NAMES_PER_ENTRY ? `等 ${names.length} 个文件` : ""}`);
    w.text = `团队资料：${parts.join("；")}`;
  }
  // already written exactly so? leave it (a rewrite would mark it new again)
  const pages = await wiki.listReadablePages();
  const have = pages.flatMap((pg) => pg.timeline.filter((e) => e.origin === origin && !e.deleted).map((e) => `${pg.slug}|${e.text}|${[...e.sources].sort().join(",")}`)).sort();
  const next = [...want].map(([slug, w]) => `${slug}|${w.text}|${[...w.sources].sort().join(",")}`).sort();
  if (have.join("\n") === next.join("\n")) return [];
  await wiki.retractOrigin(origin);
  const written: string[] = [];
  for (const [slug, w] of want) {
    try {
      await wiki.upsertPage({ slug, title: w.title, type: "project", origin, timeline: [{ date: day, text: w.text, provenance: "observed", sources: w.sources, derivedFrom: "untrusted" }] }, `drive ${day}`);
      written.push(slug);
    } catch (e) {
      if (!(e instanceof BrokenPage) && !(e instanceof TombstoneError)) throw e;
    }
  }
  return written;
}

async function reviewContext(p: NightlyPaths) {
  const wiki = wikiOf(p);
  const pages = await wiki.listReadablePages();
  const trashed = await fs.readdir(path.join(p.dataDir, "wiki", "trash", "pages")).catch(() => [] as string[]);
  const about = (await wiki.readableAbout()).filter((a) => a.status === "confirmed").map((a) => a.text);
  return { pageTitles: pages.filter((x) => x.type !== "story").map((x) => x.title), about, trashed: trashed.map((n) => n.replace(/\.json$/, "")) };
}

/** Step 0 of every invocation: a run left in "writing" (crash, power loss) is rolled back. */
export async function recoverInterrupted(p: NightlyPaths): Promise<string[]> {
  const dir = path.join(p.dataDir, "wiki", "runs");
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const fixed: string[] = [];
  for (const n of names) {
    const rec = await readJsonStrict<RunRecord>(path.join(dir, n));
    if (rec?.status !== "writing") continue;
    const wiki = wikiOf(p);
    const skipped = new Set((await wiki.retractOrigin(`nightly:${rec.date}`)).skipped);
    try {
      if ((await wiki.getDay(rec.date))?.runId === rec.runId) await wiki.removeDay(rec.date); // the half-written daily page — answers merged into it stay (26 §5)
    } catch (e) {
      if (!(e instanceof BrokenPage)) throw e;
      skipped.add(rec.date); // a broken day file: left as it is (0.2)
    }
    if (skipped.size) rec.retractSkipped = [...skipped];
    rec.status = "collected";
    rec.reason = "recovered from an interrupted write";
    await writeJsonAtomic(path.join(dir, n), rec);
    fixed.push(rec.date);
  }
  return fixed;
}

/** `--undo D`: take back everything that night wrote that the author hasn't touched. */
export async function undoNight(p: NightlyPaths, day: string): Promise<{ entries: number; pages: string[]; skipped: string[]; day: DayRemoval | { action: "skipped"; answers: 0 } }> {
  const wiki = wikiOf(p);
  const r = await wiki.retractOrigin(`nightly:${day}`);
  const rd = await wiki.retractOrigin(`drive:${day}`); // B20: the code-written team-file lines of that night
  r.entries += rd.entries;
  const skipped = new Set([...r.skipped, ...rd.skipped]);
  let dayOut: DayRemoval | { action: "skipped"; answers: 0 };
  try {
    dayOut = await wiki.removeDay(day); // 26: the author's answers stay on the page; a full copy goes to trash/days
  } catch (e) {
    if (!(e instanceof BrokenPage)) throw e;
    skipped.add(day);
    dayOut = { action: "skipped", answers: 0 };
  }
  for (const x of (await wiki.reconcileBeats(day, [])).skipped) skipped.add(x); // beats pointing at that day's items are now orphaned
  await wiki.staleGone(); // 30 §5.2: what rested on that night's items is rewritten the next night
  const rec = await readJsonStrict<RunRecord>(p.run(day));
  if (rec) await writeJsonAtomic(p.run(day), { ...rec, status: "undone", reason: "undone by the author", ...(skipped.size ? { retractSkipped: [...skipped] } : {}) });
  return { ...r, skipped: [...skipped], day: dayOut };
}

/** Dates a normal nightly invocation looks at: the last `scanDays` days plus today, oldest first
 * (a run that fires after midnight on wake still covers yesterday; Mac-off nights get caught up). */
export function datesToScan(today: string, scanDays = 7): string[] {
  const out: string[] = [];
  for (let i = scanDays; i >= 0; i--) out.push(addDays(today, -i));
  return out;
}

export const today = () => localDay(new Date());

/** Any run record yet? (B15's "new install", and setNightly's "never ran" for enabledOn) */
export async function hasRunRecords(p: NightlyPaths): Promise<boolean> {
  return (await fs.readdir(path.join(p.dataDir, "wiki", "runs")).catch(() => [] as string[])).some((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n));
}

/** What a plain run (no --date / --backfill) covers.
 *   · 61 step 4 (第一晚): with `enabledOn`, the last 7 days + today from that day on — first night or not (review S1-1: a
 *     day before the switch is never read, not on the second night either), so a run after midnight still writes the
 *     first day; at most 8 days however long nothing was recorded (S1-3).
 *   · no `enabledOn` (switched on before step 4): unchanged — §13 B15, no run record yet → TONIGHT only, else 7 days back.
 *   · 3a: the excluded days are left out (processDay checks again). */
export async function nightDates(p: NightlyPaths, now: string, cfg?: NightlyConfig): Promise<string[]> {
  const c = cfg ?? (await readConfig(p));
  const ex = excludedDaysOf(c);
  const on = typeof c.enabledOn === "string" && DAY.test(c.enabledOn) ? c.enabledOn : null;
  const dates = on ? datesToScan(now).filter((d) => d >= on) : (await hasRunRecords(p)) ? datesToScan(now) : [now];
  return dates.filter((d) => !ex.has(d));
}

/** `--link-calendar`: build the helper, let macOS ask the author once, record consent only on success. */
export async function linkCalendar(dataDir: string, runner?: HelperRunner): Promise<string> {
  const r = await (runner ?? openRunner(await ensureBuilt(dataDir, { rebuild: true }), 300_000))(["--request-access"]);
  const consent = new ConsentStore(dataDir);
  if (r.status === "fullAccess") {
    await consent.decideOne(CALENDAR_CONSENT_ID, "Apple 日历", true);
    return "fullAccess";
  }
  return r.status + (r.error ? ` (${r.error})` : "");
}
export async function unlinkCalendar(dataDir: string) {
  await new ConsentStore(dataDir).decideOne(CALENDAR_CONSENT_ID, "Apple 日历", false);
}
export { appPath };
