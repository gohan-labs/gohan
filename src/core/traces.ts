import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { redactText } from "./redaction";
import { claudeProjectsDir, forbiddenDir, memoryOn, underGohanRunDir, type ConsentRecord } from "./sources";
import { codexDay, codexSessionsDir, type CodexSkip } from "./codexHistory";
import { judgeLog } from "./onceReplies";
import type { AgentTask } from "./agents";
import type { DriveChange } from "./cloudDocs";
import type { Session } from "./types";
import { isExampleLine } from "./examples";

// M4.2 PHASE A — TRACES: the raw evidence of one local day, collected for the nightly wiki
// (PLAN_M4_2.md §3.1). No model calls here. Rules this module enforces:
//   - CONSENT FIRST: project sources come from the author's consent records; an undecided or
//     denied project's files are never opened (no discovery scan — that opens every transcript).
//   - every text is redacted and trimmed before it is stored or sent anywhere;
//   - a source that fails is an ERROR, never a quiet day;
//   - stored traces outlive Claude Code's transcript cleanup, so a later re-collect MERGES with
//     what was stored (for still-granted sources) instead of shrinking it.

const run = promisify(execFile);

export type TraceKind = "claude-code" | "codex" | "agent" | "drive" | "git" | "assistant" | "practice" | "answer" | "calendar" | "mark";

export interface Trace {
  id: string;
  source: TraceKind;
  project?: string; // label, for project-scoped traces
  projectId?: string; // "proj:<path>" — lets a revoked project's traces be dropped/purged
  at: string; // ISO
  text: string; // redacted + trimmed
  untrusted: boolean; // may contain web/file content or injected instructions
  /** B14: an agent's whole answer (redacted, ≤ FULL_TEXT_MAX) — kept with the evidence, shown on request, never sent to the model */
  full?: string;
  /** endsSession (F5, author 2026-11-10): set by code at collection on a Claude Code / Codex REPLY that is the last reply of
   * its session that local day with no text from the author after it (tool results and Codex commentary don't count as the
   * author's; any user-turn text does). Lets a nightly 等我处理 rest on "Claude/Codex asked and the author never answered". */
  meta?: { files?: string[]; session?: string; asks?: number; allDay?: boolean; notes?: string; url?: string; folderId?: string; rootFolderId?: string; modifiedBy?: string; task?: string; endsSession?: true; read?: string[]; sources?: string[] };
}

export interface SourceReport {
  name: string;
  count: number;
  truncated: number;
  errors: string[];
  warnings?: string[];
}

export interface DayTraces {
  date: string;
  collectedAt: string;
  traces: Trace[];
  sources: SourceReport[];
}

export const MAX_TEXT = 600;
const ASKS_PER_SESSION = 6;
const REPLIES_PER_SESSION = 4;

/** YYYY-MM-DD of an instant in the Mac's local time zone (respects process.env.TZ). */
export const localDay = (iso: string | Date) => new Date(iso).toLocaleDateString("sv-SE");
export const localTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00`); // noon: immune to DST shifts
  d.setDate(d.getDate() + n);
  return localDay(d);
}
const sha = (s: string, n = 12) => createHash("sha1").update(s).digest("hex").slice(0, n);
// Personal identifiers the secret redactor doesn't cover (found in a real backfill: a home
// address typed into a form-filling request). Over-masking is cheap; a stored address is not.
const PERSONAL: [RegExp, string | ((m: string) => string)][] = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "«email»"],
  // ≥10 digits (so dates like 2026-10-28 and counts survive)
  [/(?<![\w/.:-])\+?\d[\d ()-]{8,}\d(?![\w/.:-])/g, (m) => ((m.match(/\d/g) ?? []).length >= 10 ? "«phone»" : m)],
  [/\b\d+[A-Za-z]?\s*[A-Za-z][A-Za-z' ]{1,30}?\s(?:court|street|road|avenue|lane|close|way|place|square|gardens|drive|crescent|terrace|st|rd|ave)\b\.?/gi, "«address»"],
  [/\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/g, "«postcode»"],
];
export function redactPersonal(s: string): string {
  return PERSONAL.reduce((t, [re, mask]) => t.replace(re, mask as any), s);
}
/** The one redaction + trim every stored or shown text goes through (secrets, then personal identifiers; whitespace
 * folded; cut at `max` characters with "…"). 61 step 6: exported so the day page's 「那天你说的话」 and the quote tool use
 * the same function — a longer `max` there, never a second set of masks. */
export const clean = (s: string, max = MAX_TEXT) => {
  const t = redactPersonal(redactText(s.replace(/\s+/g, " ").trim()).redacted);
  return t.length > max ? t.slice(0, max) + "…" : t;
};

/** Claude Code's folder name for a project path: every non-alphanumeric char becomes "-".
 * Ambiguous by design (two paths can map to one name) — callers filter entries by `cwd`. */
export function encodeProjectDir(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, "-");
}

export interface GrantedProject {
  id: string;
  label: string;
  path: string;
}

/** The projects the author linked — straight from the consent records, nothing discovered. */
export function grantedProjects(records: Record<string, ConsentRecord>): GrantedProject[] {
  return Object.entries(records)
    .filter(([id, r]) => id.startsWith("proj:") && r.granted === true && r.path && !forbiddenDir(r.path))
    .map(([id, r]) => ({ id, label: r.label || path.basename(r.path), path: r.path }));
}

/** docs/gohan/16 §13 B3: the projects whose sessions + commits the nightly job collects and sends to the model — an explicit
 * `memory:proj:` record decides; without one, the read grant does (the author's records need no migration). */
export function memoryProjects(records: Record<string, ConsentRecord>): GrantedProject[] {
  const out = new Map<string, GrantedProject>();
  for (const [key, r] of Object.entries(records)) {
    const id = key.startsWith("memory:proj:") ? key.slice("memory:".length) : key.startsWith("proj:") ? key : null;
    if (!id || out.has(id) || !memoryOn(records, id)) continue;
    const p = records[id]?.path || r.path;
    if (p && !forbiddenDir(p)) out.set(id, { id, label: records[id]?.label || r.label || path.basename(p), path: p });
  }
  return [...out.values()];
}

export interface TraceSource {
  name: string;
  /** errors fail the night (no quiet day stored on missing evidence); warnings are recorded and don't */
  collect(day: string): Promise<{ traces: Trace[]; truncated: number; errors: string[]; warnings?: string[] }>;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n");
  return "";
}

// ---- Claude Code sessions of one granted project ----
/** F7 / S2-A: sessions Gohan itself started with `claude -p` (read tasks, relay steps) — session id → the instant (ms) from
 * which entries are the AUTHOR's again. A 「接手」 resumes the same session in a terminal after the task ended, so entries
 * after the task's end (plus a grace for the process winding down) are hers; a running task, or one known only from a run
 * manifest without an end, is Infinity: nothing in it is hers. Their content reaches the nightly only through the `agent`
 * source (the code-written task record + the untrusted answer). */
export type GohanSessions = Map<string, number>;
export interface ClaudeCodeOpts {
  /** read once per collect; a failure fails this source (never a silent fallback to "nobody's session is Gohan's") */
  gohanSessions?: () => Promise<GohanSessions>;
  /** fallback only (a session missing from the task records): fixed opening lines of Gohan's own prompts — a session
   * whose user turn starts with one is treated as Gohan's from start to end */
  gohanPromptOpenings?: string[];
}

export function claudeCodeSource(p: GrantedProject, ccDir = claudeProjectsDir(), o: ClaudeCodeOpts = {}): TraceSource {
  return {
    name: `claude-code:${p.label}`,
    async collect(day) {
      const dir = path.join(ccDir, encodeProjectDir(p.path));
      if (!existsSync(dir)) return { traces: [], truncated: 0, errors: [] }; // no Claude Code sessions for it
      const traces: Trace[] = [];
      let truncated = 0;
      const errors: string[] = [];
      let names: string[] = [];
      try {
        names = (await fs.readdir(dir)).filter((n) => n.endsWith(".jsonl"));
      } catch (e: any) {
        return { traces: [], truncated: 0, errors: [`${dir}: ${e.code ?? e.message}`] };
      }
      let gohan: GohanSessions = new Map();
      try {
        if (o.gohanSessions) gohan = await o.gohanSessions();
      } catch (e: any) {
        return { traces: [], truncated: 0, errors: [`Gohan's task records: ${String(e?.message ?? e).slice(0, 120)}`] };
      }
      const openings = (o.gohanPromptOpenings ?? []).filter((s) => s.length >= 20);
      const inProject = (cwd: unknown) => typeof cwd === "string" && (cwd === p.path || cwd.startsWith(p.path + "/"));
      for (const name of names) {
        let raw = "";
        try {
          raw = await fs.readFile(path.join(dir, name), "utf8");
        } catch (e: any) {
          errors.push(`${name}: ${e.code ?? e.message}`);
          continue;
        }
        const sessionId = name.replace(/\.jsonl$/, "");
        const entries: any[] = [];
        for (const line of raw.split("\n")) {
          if (!line) continue;
          try {
            entries.push(JSON.parse(line));
          } catch {}
        }
        // S2-A fallback: a session the task records don't name, opened by one of Gohan's own prompts → Gohan's throughout
        // F8 / S3-2: only the FIRST real user line counts (not meta, not a sidechain, not a compaction summary) — a Gohan
        // prompt the author pasted later, or one in a sidechain, doesn't make her session Gohan's
        const first = entries.find((e) => e?.type === "user" && !e.isMeta && !e.isSidechain && e.isCompactSummary !== true && e.isVisibleInTranscriptOnly !== true);
        const byPrompt = openings.length > 0 && !!first && openings.some((l) => textOf(first.message?.content).trimStart().startsWith(l));
        // until when an entry belongs to Gohan: the file's session, or the entry's own sessionId (a resumed copy may keep
        // it), per the task records; only a session they don't name falls back to its opening prompt (then: throughout)
        const gohanUntil = (e: any) => {
          const known = [gohan.get(sessionId), typeof e.sessionId === "string" ? gohan.get(e.sessionId) : undefined].filter((x): x is number => x !== undefined);
          return known.length ? Math.max(...known) : byPrompt ? Infinity : -Infinity;
        };
        let title = "";
        const asks: Trace[] = [];
        const replies: Trace[] = [];
        const files = new Set<string>();
        let start = "";
        let end = "";
        let authorAfterLastReply = false; // F5: did the author write anything after the latest reply?
        for (const e of entries) {
          if (e?.type === "ai-title" && typeof e.aiTitle === "string" && gohanUntil(e) === -Infinity) title = e.aiTitle;
          if (e?.type !== "user" && e?.type !== "assistant") continue;
          // the entry's own cwd decides — the folder name alone is ambiguous
          if (e.isSidechain || e.isMeta || !e.timestamp || !e.uuid || !inProject(e.cwd) || localDay(e.timestamp) !== day) continue;
          // S3-A: Claude Code writes its auto-compaction summary as a user turn. The field names (isCompactSummary,
          // isVisibleInTranscriptOnly) are INFERRED from the transcript format, not checked against a real file — neither
          // entry is the author's words nor a reply, so neither counts as an ask, a reply or "the author wrote after".
          if (e.isCompactSummary === true || e.isVisibleInTranscriptOnly === true) continue;
          // S2-A: Gohan's own dispatched run (its prompt carries git log and project text) is never "the author asked"
          const until = gohanUntil(e);
          if (until !== -Infinity && !(Date.parse(e.timestamp) > until)) continue;
          start ||= e.timestamp;
          end = e.timestamp;
          const content = e.message?.content;
          const t = textOf(content).trim();
          if (e.type === "user") {
            if (t) authorAfterLastReply = true; // any user-turn text, kept as an ask or not (a "<…>" command counts too)
            // tool results come back as user turns without text; "<…>" are commands/reminders
            if (t && !t.startsWith("<")) asks.push({ id: `cc:${e.uuid}`, source: "claude-code", project: p.label, projectId: p.id, at: e.timestamp, text: "author asked: " + clean(t), untrusted: true, meta: { session: sessionId } });
          } else {
            if (t) {
              replies.push({ id: `cc:${e.uuid}`, source: "claude-code", project: p.label, projectId: p.id, at: e.timestamp, text: "Claude said: " + clean(t), untrusted: true, meta: { session: sessionId } });
              authorAfterLastReply = false;
            }
            if (Array.isArray(content))
              for (const b of content)
                if (b?.type === "tool_use" && /^(Edit|Write|NotebookEdit|MultiEdit)$/.test(b.name) && b.input?.file_path)
                  files.add(path.relative(p.path, String(b.input.file_path)) || String(b.input.file_path));
          }
        }
        if (!start) continue;
        if (replies.length && !authorAfterLastReply) replies[replies.length - 1]!.meta!.endsSession = true;
        const keptAsks = asks.slice(0, ASKS_PER_SESSION);
        const keptReplies = replies.slice(-REPLIES_PER_SESSION);
        truncated += asks.length - keptAsks.length + replies.length - keptReplies.length;
        const fileList = [...files].slice(0, 20);
        traces.push({
          id: `cc:session:${sessionId}`,
          source: "claude-code",
          project: p.label,
          projectId: p.id,
          at: start,
          text: clean(`Claude Code session "${title || "untitled"}" ${localTime(start)}–${localTime(end)}${fileList.length ? `; files changed: ${fileList.join(", ")}` : ""}`),
          untrusted: true,
          meta: { session: sessionId, asks: asks.length, ...(fileList.length ? { files: fileList } : {}) },
        });
        traces.push(...keptAsks, ...keptReplies);
      }
      return { traces, truncated, errors };
    },
  };
}

// ---- Codex sessions (16 §4.4, §13 B12; S3's parser) — every granted project at once ----
/** What a night has already reported about Codex files (skips + warnings), so the same file isn't flagged every
 * night (codexDay re-lists every recently modified file for each day it is asked about). */
export interface ReportedStore { load(): Promise<string[]>; save(keys: string[]): Promise<void> }
export const fileReported = (file: string): ReportedStore => ({
  load: async () => JSON.parse(await fs.readFile(file, "utf8").catch(() => "[]")),
  save: async (keys) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(keys.slice(-500)), { mode: 0o600 }); },
});
/** Rule-based exclusions are not problems: they are counted by S3's parser and never reported. */
const QUIET_SKIPS = new Set<CodexSkip["reason"]>(["excluded-exec", "excluded-subagent"]);

/** The project a Codex working folder belongs to: the deepest granted project that contains it (never a Gohan run folder). */
export function projectOfCwd(cwd: string, projects: GrantedProject[], runDirs?: string[]): GrantedProject | null {
  if (underGohanRunDir(cwd, runDirs) || forbiddenDir(cwd)) return null;
  let best: GrantedProject | null = null;
  for (const p of projects) if ((cwd === p.path || cwd.startsWith(p.path + "/")) && (!best || p.path.length > best.path.length)) best = p;
  return best;
}

export function codexSource(projects: GrantedProject[], o: { dir?: string; reported?: ReportedStore; runDirs?: string[] } = {}): TraceSource {
  const seenThisRun = new Set<string>();
  return {
    name: "codex",
    async collect(day) {
      if (!projects.length) return { traces: [], truncated: 0, errors: [] };
      const r = await codexDay(day, { dir: o.dir ?? codexSessionsDir(), accept: (cwd) => !!projectOfCwd(cwd, projects, o.runDirs) });
      const traces: Trace[] = [];
      let truncated = 0;
      for (const s of r.sessions) {
        const p = projectOfCwd(s.head.cwd, projects, o.runDirs)!;
        const sid = s.head.sessionId;
        const asks = s.messages.filter((m) => m.role === "user");
        // commentary is Codex thinking aloud between tool calls; the answers are what it told the user
        const replies = s.messages.filter((m) => m.role === "assistant" && (!m.phase || m.phase === "final_answer"));
        const keptAsks = asks.slice(0, ASKS_PER_SESSION);
        const keptReplies = replies.slice(-REPLIES_PER_SESSION);
        truncated += asks.length - keptAsks.length + replies.length - keptReplies.length;
        const base = { source: "codex" as const, project: p.label, projectId: p.id, untrusted: true };
        traces.push({ ...base, id: `cx:session:${sid}`, at: s.start, text: clean(`Codex session ${localTime(s.start)}–${localTime(s.end)}`), meta: { session: sid, asks: asks.length } });
        for (const m of keptAsks) traces.push({ ...base, id: `cx:${m.id}`, at: m.at, text: "author asked: " + clean(m.text + (m.images ? ` (+${m.images} image${m.images > 1 ? "s" : ""})` : "")), meta: { session: sid } });
        // F5: the last answer ends the session for the day only if no message from the author follows it (messages are time-sorted)
        const lastReply = replies[replies.length - 1];
        const ends = !!lastReply && !s.messages.slice(s.messages.indexOf(lastReply) + 1).some((m) => m.role === "user");
        for (const m of keptReplies) traces.push({ ...base, id: `cx:${m.id}`, at: m.at, text: "Codex said: " + clean(m.text), meta: { session: sid, ...(ends && m === lastReply ? { endsSession: true as const } : {}) } });
      }
      // report each problem once: not again for the next day in this run, nor on later nights
      const before = new Set(o.reported ? await o.reported.load().catch(() => [] as string[]) : []);
      const fresh: string[] = [];
      const warn = (key: string, line: string) => {
        if (seenThisRun.has(key) || before.has(key)) return;
        seenThisRun.add(key);
        fresh.push(line);
        before.add(key);
      };
      for (const k of r.skipped) if (!QUIET_SKIPS.has(k.reason)) warn(`skip|${k.file}|${k.reason}|${k.detail ?? ""}`, `${path.basename(k.file)}: skipped (${k.reason}${k.detail ? `: ${k.detail}` : ""})`);
      for (const w of r.warnings) warn(`warn|${w}`, w);
      if (fresh.length && o.reported) await o.reported.save([...before]).catch(() => {});
      return { traces, truncated, errors: [], ...(fresh.length ? { warnings: fresh } : {}) };
    },
  };
}

// ---- tasks the author sent through Gohan (16 §13 B14) ----
export const FULL_TEXT_MAX = 400_000;
export const AGENT_TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** the stored trace id of a task's answer — what /api/wiki/agent-result accepts (nothing path-like) */
export const AGENT_RESULT_TRACE = /^agent:[A-Za-z0-9_-]{1,80}:result$/;
const STATUS_ZH: Record<string, string> = { done: "完成了", failed: "失败了", stopped: "被停下了", interrupted: "中断了", running: "还在运行" };

/** Ended tasks of a day whose project (or, for a relay's review step, the project it is about) has memory on.
 * The record line is written by code from Gohan's own task record; the answer is the agents' words → untrusted. */
export function agentTaskSource(o: { tasks: () => Promise<AgentTask[]>; fullResult: (id: string) => Promise<string | null> }, granted: Set<string>): TraceSource {
  return {
    name: "gohan-tasks",
    async collect(day) {
      let tasks: AgentTask[];
      try {
        tasks = await o.tasks();
      } catch (e: any) {
        return { traces: [], truncated: 0, errors: [`tasks: ${String(e?.message ?? e).slice(0, 120)}`] };
      }
      const traces: Trace[] = [];
      for (const t of tasks) {
        if (t.status === "running" || !t.endedAt || localDay(new Date(t.endedAt)) !== day || !AGENT_TASK_ID.test(t.id)) continue;
        const pid = t.sourceProjectId ?? t.project?.id;
        if (!pid || !granted.has(pid)) continue;
        const label = t.project?.label ?? pid;
        const at = new Date(t.endedAt).toISOString();
        const who = t.agent === "codex" ? "Codex" : "Claude Code";
        const kind = t.relay ? `接力第 ${t.step ?? "?"} 步` : t.mode === "change" ? "修改任务" : "提问任务";
        const merge = t.mode === "change" && t.status === "done" ? (t.merged ? "，修改已合并" : t.discarded ? "，修改已放弃" : t.diff?.files.length ? "，修改还没合并" : "，没有改动") : "";
        const base = { source: "agent" as const, project: label, projectId: pid, at };
        traces.push({ ...base, id: `agent:${t.id}`, text: clean(`Gohan 派给 ${who} 的${kind}「${t.question}」${STATUS_ZH[t.status] ?? t.status}${merge}`), untrusted: false, meta: { task: t.id } });
        const full = (await o.fullResult(t.id).catch(() => null)) ?? t.result ?? t.error ?? "";
        if (!full.trim()) continue;
        const red = redactPersonal(redactText(full.slice(0, FULL_TEXT_MAX)).redacted);
        traces.push({ ...base, id: `agent:${t.id}:result`, text: `${who} answered: ${clean(red)}`, full: red, untrusted: true, meta: { task: t.id } });
      }
      return { traces, truncated: 0, errors: [] };
    },
  };
}

// ---- team files changed in the chosen Drive folders (16 §4.5, §13 B20): metadata only ----
export interface DriveCheck { changedSince(since: string): Promise<{ changes: DriveChange[]; notes: string[] }> }
/** One Drive check per run (changes are dated by their own modifiedTime, not by the day asked about). `checkedAt` is the
 * time to store as the next `since` — the caller stores it only after the night's records were written, so a failed
 * night re-reads the same window. A failure is a warning, never a failed night. */
export function driveSource(o: { drive: () => Promise<DriveCheck | null>; since: () => Promise<string>; now?: () => Date }): TraceSource & { checkedAt(): string | null } {
  let ran: Promise<{ traces: Trace[]; warnings: string[]; at: string | null }> | null = null;
  let reported = false;
  let checked: string | null = null;
  const check = async () => {
    try {
      const d = await o.drive();
      if (!d) return { traces: [], warnings: [], at: null };
      const at = (o.now?.() ?? new Date()).toISOString();
      const r = await d.changedSince(await o.since());
      const traces = r.changes.filter((c) => c.fileId && !Number.isNaN(Date.parse(c.modifiedTime))).map((c): Trace => {
        const root = c.rootFolderId; // the chosen top-level folder (S9) — the one bound to a card
        const url = /^https:\/\/(docs|drive)\.google\.com\//.test(c.url) ? c.url : undefined;
        return {
          id: `drive:${c.fileId}:${c.modifiedTime}`, source: "drive", at: new Date(c.modifiedTime).toISOString(), untrusted: true,
          ...(root ? { projectId: `drive:${root}` } : {}),
          text: clean(`${c.modifiedBy === "我" ? "你" : c.modifiedBy || "有人"} 改了${c.type || "文件"}「${c.name}」${c.folder ? `（文件夹「${c.folder}」）` : ""}`, 300),
          meta: { ...(url ? { url } : {}), ...(c.folderId ? { folderId: c.folderId } : {}), ...(root ? { rootFolderId: root } : {}), ...(c.modifiedBy ? { modifiedBy: c.modifiedBy } : {}) },
        };
      });
      return { traces, warnings: r.notes.filter((n) => !/还没有选定团队文件夹/.test(n)).map((n) => `drive: ${n}`), at };
    } catch (e: any) {
      return { traces: [], warnings: [`drive: ${String(e?.message ?? e).slice(0, 160)}`], at: null }; // not connected / offline
    }
  };
  return {
    name: "drive",
    checkedAt: () => checked,
    async collect(day) {
      const r = await (ran ??= check());
      checked = r.at;
      const warnings = reported ? [] : r.warnings; // said once per run, not once per day
      reported = true;
      return { traces: r.traces.filter((t) => localDay(t.at) === day), truncated: 0, errors: [], ...(warnings.length ? { warnings } : {}) };
    },
  };
}

// ---- git commits of one granted project (author date, local day, all branches) ----
export function gitSource(p: GrantedProject): TraceSource {
  return {
    name: `git:${p.label}`,
    async collect(day) {
      if (!existsSync(path.join(p.path, ".git"))) return { traces: [], truncated: 0, errors: [] };
      try {
        const email = (await run("git", ["-C", p.path, "config", "user.email"]).catch(() => ({ stdout: "" }))).stdout.trim();
        const args = ["-C", p.path, "log", "--branches", "--remotes", `--since=${addDays(day, -1)} 00:00:00`, "--pretty=%H|%aI|%s"];
        if (email) args.push(`--author=${email}`);
        const { stdout } = await run("git", args, { maxBuffer: 16 * 1024 * 1024 });
        const traces: Trace[] = [];
        for (const l of stdout.split("\n")) {
          const [hash = "", at = "", ...rest] = l.split("|");
          if (!hash || !at || localDay(at) !== day) continue; // committer-date window, AUTHOR-date day
          traces.push({ id: `git:${p.label}:${hash.slice(0, 10)}`, source: "git", project: p.label, projectId: p.id, at: new Date(at).toISOString(), text: clean(`commit ${hash.slice(0, 7)}: ${rest.join("|")}`, 300), untrusted: false });
        }
        return { traces, truncated: 0, errors: [] };
      } catch (e: any) {
        // e.g. macOS privacy (TCC) blocking ~/Documents under launchd, git missing from PATH
        return { traces: [], truncated: 0, errors: [`git ${p.path}: ${String(e.stderr || e.message).trim().slice(0, 200)}`] };
      }
    },
  };
}

// ---- assistant conversations (the app's own log) ----
// Log files are named by UTC date, so a local day can span two files: read D-1..D+1, filter.
// A reply that may hold a project the author allowed only once is dropped — a one-time permission must not become
// permanent wiki text. Which replies those are is onceReplies.ts (shared with 「看文字」, docs/gohan/50): one that read a
// project whose memory is not on now (`granted` here = memoryProjects, nightly.ts buildSources), a legacy one (before
// `read` existed) that put a note on screen, and every LATER reply of the same conversation (the history keeps what was
// read; `read` is per turn). Judged in time order from where each conversation began, even days before. The author's
// own words stay.
export function assistantSource(logDir: string, granted: Set<string>): TraceSource {
  return {
    name: "assistant",
    async collect(day) {
      const traces: Trace[] = [];
      const errors: string[] = [];
      const readDay = async (d: string): Promise<any[] | null> => {
        let raw = "";
        try {
          raw = await fs.readFile(path.join(logDir, `${d}.jsonl`), "utf8");
        } catch (e: any) {
          if (e.code === "ENOENT") return [];
          errors.push(`assistant log ${d}: ${e.code ?? e.message}`);
          return null;
        }
        const out: any[] = [];
        for (const line of raw.split("\n")) {
          if (!line) continue;
          let e: any;
          try {
            e = JSON.parse(line);
          } catch {
            continue;
          }
          if (e && typeof e === "object" && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))) out.push(e);
        }
        return out;
      };
      const { lines, hidden } = await judgeLog(day, granted, readDay);
      lines.forEach((e: any, i) => {
        // 61 step 3: a home-page example turn (author line and Gohan's lines) is not the author's — skipped HERE, after
        // judgeLog, never in readDay: its reply still hides the later replies of its conversation (「只这一次」)
        if (hidden[i] || isExampleLine(e) || localDay(e.at) !== day || !e.text) return;
        const who = e.role === "user" ? "author said" : "assistant replied";
        // a reply from a session that had read untrusted content (project transcripts, the web…)
        // is untrusted too — it must never become "the author's" fact (PLAN_M5 §10.6 B1)
        traces.push({ id: `chat:${e.conversationId}:${e.at}`, source: "assistant", at: e.at, text: `${who}: ${clean(String(e.text))}`, untrusted: e.role === "assistant" && e.tainted === true, meta: { session: e.conversationId, ...(e.role === "assistant" && Array.isArray(e.read) ? { read: e.read.map(String) } : {}) } });
      });
      traces.sort((a, b) => a.at.localeCompare(b.at));
      return { traces, truncated: 0, errors };
    },
  };
}

// ---- speaking-practice sessions (real ones: ≥3 spoken turns) ----
export function practiceSource(projectsDir: string, listSessions: (projectId: string) => Promise<Session[]>): TraceSource {
  return {
    name: "practice",
    async collect(day) {
      let ids: string[] = [];
      try {
        ids = (await fs.readdir(projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch (e: any) {
        return { traces: [], truncated: 0, errors: e.code === "ENOENT" ? [] : [`practice: ${e.code ?? e.message}`] };
      }
      const traces: Trace[] = [];
      for (const pid of ids)
        for (const s of await listSessions(pid)) {
          if (localDay(s.started_at) !== day || s.turns.filter((t) => t.role === "user").length < 3) continue;
          const done = s.recap?.completed ?? [];
          const missed = s.recap?.not_completed ?? [];
          const parts = [`speaking practice "${s.recap?.practiced ?? s.unit_id}"`];
          if (done.length) parts.push(`managed unaided: ${done.join(", ")}`);
          if (missed.length) parts.push(`not yet: ${missed.join(", ")}`);
          if (!s.recap) parts.push("not finished");
          traces.push({ id: `practice:${s.id}`, source: "practice", at: s.started_at, text: clean(parts.join("; ")), untrusted: false });
        }
      return { traces, truncated: 0, errors: [] };
    },
  };
}

// ---- the author's answers to earlier questions (wiki days/*.json) ----
/** The stored record id of an answer — it changes with the question's text (purge rewrites that text: merge review S2). */
export const answerTraceId = (date: string, question: string, qHash?: string) => `answer:${date}:${sha(qHash ? `${question}|${qHash}` : question)}`;
/** merge re-review 3: a purged answer keeps a hash of its original question, so two of them on one day keep distinct ids */
export const questionHash = (question: string) => sha(question);
export function answerSource(daysDir: string): TraceSource {
  return {
    name: "answers",
    async collect(day) {
      let names: string[] = [];
      try {
        names = (await fs.readdir(daysDir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)); // a stray copy is not a day
      } catch {
        return { traces: [], truncated: 0, errors: [] };
      }
      const traces: Trace[] = [];
      for (const n of names) {
        const d = JSON.parse(await fs.readFile(path.join(daysDir, n), "utf8").catch(() => "{}"));
        for (const a of d.answers ?? [])
          if (a.at && localDay(a.at) === day)
            traces.push({ id: answerTraceId(d.date, a.question, a.qHash), source: "answer", at: a.at, text: clean(`Q: ${a.question} — author answered: ${a.answer}`), untrusted: false,
              ...(Array.isArray(a.sources) && a.sources.length ? { meta: { sources: a.sources } } : {}) }); // review S2/S3
      }
      return { traces, truncated: 0, errors: [] };
    },
  };
}

// ---- "记一下" bookmarks (M5-P0 wiki_bookmark): high-priority traces for tonight ----
export function marksSource(marksDir: string): TraceSource {
  return {
    name: "marks",
    async collect(day) {
      const raw = await fs.readFile(path.join(marksDir, `${day}.jsonl`), "utf8").catch(() => "");
      const traces: Trace[] = [];
      for (const l of raw.split("\n")) {
        if (!l) continue;
        try {
          const m = JSON.parse(l);
          traces.push({ id: `mark:${m.id}`, source: "mark", at: m.at, text: clean(`author bookmarked: ${m.note}`), untrusted: m.tainted === true });
        } catch {}
      }
      return { traces, truncated: 0, errors: [] };
    },
  };
}

export async function collectDay(day: string, sources: TraceSource[]): Promise<DayTraces> {
  const out: DayTraces = { date: day, collectedAt: new Date().toISOString(), traces: [], sources: [] };
  for (const s of sources) {
    let r: { traces: Trace[]; truncated: number; errors: string[]; warnings?: string[] };
    try {
      r = await s.collect(day);
    } catch (e: any) {
      r = { traces: [], truncated: 0, errors: [String(e?.message ?? e)] };
    }
    out.traces.push(...r.traces);
    out.sources.push({ name: s.name, count: r.traces.length, truncated: r.truncated, errors: r.errors, ...(r.warnings?.length ? { warnings: r.warnings } : {}) });
  }
  return out;
}

/** Union with what was stored before (transcripts get deleted; evidence must not shrink).
 * Stored project traces survive only while their project is still granted. */
export function mergeStored(fresh: DayTraces, stored: DayTraces | null, granted: Set<string>, o: { keepDrive?: boolean } = {}): DayTraces {
  if (!stored) return fresh;
  const have = new Set(fresh.traces.map((t) => t.id));
  // F8 / S3-1: keepDrive — the team-folder record is broken tonight, so which folders are chosen is unknown: keep them all
  const kept = stored.traces.filter((t) => !have.has(t.id) && (!t.projectId || granted.has(t.projectId) || (o.keepDrive === true && t.projectId.startsWith("drive:"))));
  return { ...fresh, traces: [...fresh.traces, ...kept].sort((a, b) => a.at.localeCompare(b.at)) };
}

/** 30 §5.1: the day's evidence, CONTENT included (v2) — the same id with different text (a task's status, an answer edited)
 * is a change. Run records and drafts carry `fpVersion: 2`; records without it hold a v1 print (ids only). */
export const FP_VERSION = 2;
export const fingerprint = (d: DayTraces) => sha(d.traces.map((t) => `${t.id}\u0000${t.text}`).sort().join("\n"), 16);
/** v1, ids only — kept to recognise records and drafts written before 30 §5.1, never to write new ones. */
export const fingerprintV1 = (d: DayTraces) => sha(d.traces.map((t) => t.id).sort().join("\n"), 16);
/** D3: stored traces whose text differs from the fresh collection under the same id. */
export function changedTexts(before: DayTraces | null, after: DayTraces): Trace[] {
  const old = new Map((before?.traces ?? []).map((t) => [t.id, t.text]));
  return after.traces.filter((t) => old.has(t.id) && old.get(t.id) !== t.text);
}

/** 57 §1 (1a): how many of the author's own sentences in one conversation make a day worth a review.
 * The first review of a day: 1 (setup promises "随便说一句……当晚会写进日记"). New sentences on a day already reviewed
 * (the late-activity debounce in processDay): still 3 — a "晚安" after 23:00 must not review every day twice. */
export const AUTHOR_LINES_FIRST = 1;
export const AUTHOR_LINES_LATE = 3;
/** 57 1a (coordinator, after review): fixed sentences the PAGE or SERVER sends as the author's turn — not the author's
 * own words, so the gate never counts them. Matched on the start of the text; the log format is unchanged.
 *   server/index.ts POST /api/clips/read · web/assistant.js answerPermit (deny / once / always) · practice end · search card */
export const GENERATED_AUTHOR_PREFIXES = [
  "（我从浏览器发来了一个网页，请读一下）",
  "（练习结束：",
  "（我确认了这次搜索）",
  "（我允许你读取 ",
  "（我不允许读取 ",
] as const;
const AUTHOR = "author said: ";
/** an "author said" trace whose words are the author's own (not one of the generated sentences above) */
export const authorOwnLine = (text: string) => text.startsWith(AUTHOR) && !GENERATED_AUTHOR_PREFIXES.some((g) => text.slice(AUTHOR.length).startsWith(g));

/** Deterministic "is there anything worth reviewing?" (PLAN_M4_2 §3.2). No model.
 * `authorLines`: sentences of the author's own one conversation needs (AUTHOR_LINES_FIRST, or AUTHOR_LINES_LATE for late activity). */
export function gate(d: DayTraces, o: { authorLines?: number } = {}): { worth: boolean; reason: string } {
  const need = o.authorLines ?? AUTHOR_LINES_FIRST;
  const by = (k: TraceKind) => d.traces.filter((t) => t.source === k);
  const commits = by("git").length;
  if (commits) return { worth: true, reason: `${commits} commit(s)` };
  const cc = by("claude-code").filter((t) => t.id.startsWith("cc:session:") && (t.meta?.asks ?? 0) >= 2).length;
  if (cc) return { worth: true, reason: `${cc} Claude Code session(s)` };
  const cx = by("codex").filter((t) => t.id.startsWith("cx:session:") && (t.meta?.asks ?? 0) >= 2).length;
  if (cx) return { worth: true, reason: `${cx} Codex session(s)` };
  const tasks = by("agent").filter((t) => !t.id.endsWith(":result")).length;
  if (tasks) return { worth: true, reason: `${tasks} task(s) sent through Gohan` };
  if (by("practice").length) return { worth: true, reason: "speaking practice" };
  // 57 §1 (1a): only the author's own words count — never Gohan's replies, never the sentences the page sends for them
  const conv = new Map<string, number>();
  for (const t of by("assistant")) if (authorOwnLine(t.text)) conv.set(t.meta?.session ?? "", (conv.get(t.meta?.session ?? "") ?? 0) + 1);
  if ([...conv.values()].some((n) => n >= need)) return { worth: true, reason: "assistant conversation" };
  if (by("answer").length) return { worth: true, reason: "answers" };
  if (by("mark").length) return { worth: true, reason: "bookmarks" };
  const meetings = by("calendar").filter((t) => !t.meta?.allDay).length; // holidays/birthdays don't count
  if (meetings) return { worth: true, reason: `${meetings} calendar event(s)` };
  return { worth: false, reason: d.traces.length ? "only trivial activity" : "no activity" };
}
