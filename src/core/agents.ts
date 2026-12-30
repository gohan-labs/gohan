import { spawn, execFile } from "node:child_process";
import { promises as fs, openSync, closeSync, readSync, fstatSync, existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { redactText } from "./redaction";
import { maskLinkParams } from "./web";
import { readStore, updateStore, writeJsonAtomic, type StoreOpts } from "./jsonFile";
import { describeTable, tableDiff, type TableDiff } from "./tableDiff";
import type { TrackerConfig } from "./jobMail";
import type { ActionSpec, Connector } from "./actions";
import { codexGate, codexParser, codexReadArgv, safeMemoryDir, type CodexEvent } from "./codex";
import { forbiddenDir, secretDirsAbs, secretGlobs, type ConsentStore } from "./sources";
import { dataDir } from "./ingest";
import { reviewRoot } from "./reviewRoot";
import { relayOf, type RelayPlan } from "./relay";
import { bootEnv } from "./env";
import { MANAGED_SETTINGS, scanSettings } from "./takeover";

// P-A phase 1 — the assistant asks Claude Code (read-only) in a linked project (PLAN_AGENTS v2 §3 + §12).
//   The official `claude` binary: an allow-list environment (no nested Claude markers; Gohan's own keys never) plus the
//   user's own Claude sign-in variables from the environment Gohan was started with (docs/gohan/69a, author 2026-12-24:
//   API billing is allowed, but only after the user ticked it on the card — init reporting an API key source without
//   that tick stops the run at once).
//   Read-only = `--restricted --tools Read,Grep,Glob` (no Bash, no WebFetch, settings files ignored), no MCP,
//   hooks off, reads confined to the project (probe: research/agents-probe-p1-2026-10-30.md).
//   Runs DETACHED, stream-json to a log file → survives a server restart; the server tails the log.
//   ≤ 2 at once, ≤ 20 a day, 10 min each; Stop = SIGINT to the process group, SIGTERM 5 s later, SIGKILL 10 s after that.

export const agentsConsentId = (projectId: string) => `agents:${projectId}`;
export interface AgentProject { id: string; label: string; path: string; /** the project's own Claude Code memory folder — read-only extra (the author, 2026-10-30) */ memoryDir?: string;
  /** docs/gohan/16 §13 B2: a plain folder may be READ by Claude Code; change tasks and Codex need git AND their own grant */
  git?: boolean; change?: boolean; codex?: boolean }
export type TaskStatus = "running" | "done" | "failed" | "stopped" | "interrupted";
export interface DiffFile { path: string; add: number; del: number; red?: string; /** the project's build writes it (projects.json `generated`) */ generated?: boolean }
/** tables: changed .csv files as cells (PLAN_DEMO_FIXES Fix 3) — absent when a file can't be keyed */
export interface TaskDiff { files: DiffFile[]; text: string; truncated: boolean; red: DiffFile[]; tables?: TableDiff[] }
export interface AgentTask {
  id: string; project: AgentProject; agent: Agent; mode: "read" | "change";
  /** diffHead: the branch tip the diff on screen was made from (§17j #6) — a merge never takes a commit not shown */
  worktree?: { path: string; branch: string; base: string; baseBranch: string; diffHead?: string };
  diff?: TaskDiff; merged?: boolean; discarded?: boolean;
  /** the project's own build, run inside the copy before the merge card (PLAN_AGENTS §16 #11; ROADMAP item 1) */
  build?: { status: "ran" | "skipped" | "failed" | "unexpected"; command: string; detail: string; files?: string[] };
  question: string; sessionId?: string; conversationId?: string;
  status: TaskStatus; pid?: number; startedAt: number; endedAt?: number;
  progress: string[]; result?: string; error?: string; claudeSession?: string; codexThread?: string;
  usage?: { input: number; output: number }; model?: string;
  /** docs/gohan/16 §13 B7/B9: a step of a relay (relay.ts) — its done note goes to the relay, never to the inbox */
  relay?: string; step?: 1 | 2;
  /** B9: a review step runs in Gohan's own folder holding only the material; the project it is about */
  reviewDir?: string; sourceProjectId?: string;
  /** docs/gohan/69a §1.3: the user ticked 「我知道这次按 API 计费」 for THIS run (never carried to another task) */
  apiBillingOk?: boolean;
  /** what init reported when this run was billed to an API account (apiKeySource) — shown on the task */
  billing?: string;
}
export type Agent = "claude" | "codex";
/** Codex only when the author DISPATCHES it by name (§18a #7): 「让/用/叫 Codex …」 or 「Codex 查/看/帮…」; both names → Claude. */
export const AGENT_NAME: Record<Agent, string> = { claude: "Claude Code", codex: "Codex" };
export function agentOf(utterance: string): Agent {
  const u = String(utterance ?? "");
  if (/claude/i.test(u)) return "claude";
  return /codex\s*(?:去|来)?\s*(?:查|看|帮|找|读|搜|问)/i.test(u) ? "codex" : "claude"; // 「让 Codex 查…」「用codex看看」, not 「用 Codex 写代码」
}
/** Per-project build: run only when every changed file is a data file; the build may touch only `generated` files. */
export interface BuildConfig { command: string[]; dataFiles: string[]; generated: string[]; note?: string }
export function globToRe(g: string): RegExp {
  const re = g.split("**").map((part) => part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${re}$`);
}
export const matchesAny = (p: string, globs: string[]) => globs.some((g) => globToRe(g).test(p));
export async function readProjectConfigs(dataDir: string): Promise<Record<string, { build?: BuildConfig; tracker?: TrackerConfig }>> {
  return readStore(path.join(dataDir, "agents", "projects.json"), PROJECT_CONFIGS);
}
export const PROJECT_CONFIGS: StoreOpts<Record<string, { build?: BuildConfig; tracker?: TrackerConfig }>> = {
  name: "项目构建设置", mode: 0o600, fallback: () => ({}),
  guard: (x: any): x is Record<string, { build?: BuildConfig; tracker?: TrackerConfig }> => !!x && typeof x === "object" && !Array.isArray(x) && Object.values(x).every((p: any) => !!p && typeof p === "object" && !Array.isArray(p) && (p.build === undefined || !!p.build && [p.build.command, p.build.dataFiles, p.build.generated].every((a) => Array.isArray(a) && a.every((s: any) => typeof s === "string")) && p.build.command.length > 0 && p.build.command[0].length > 0 && (p.build.note === undefined || typeof p.build.note === "string"))),
};
function runBuild(cwd: string, command: string[], timeoutMs = 180_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((res) => execFile(command[0]!, command.slice(1), { cwd, env: { ...agentEnv(process.env), NO_AUTOPUSH: "1" }, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
    (e, out, err) => res({ ok: !e, out: redactText(`${out}${err}`).redacted.slice(-600) })));
}

/** perDay counts every task a day (a relay reserves 2 when accepted); relaysPerDay caps relays on their own. */
export interface AgentLimits { concurrent: number; perDay: number; relaysPerDay: number; readMs: number; changeMs: number }
// docs/gohan/19 S2-3 (author 2026-11-10, numbers by the coordinator): lowered for an outside user — 10 tasks, 3 relays a
// day. The author raises their own with SP_AGENT_PER_DAY / SP_RELAY_PER_DAY (limitsFromEnv); there is no "who is this" test.
export const DEFAULT_LIMITS: AgentLimits = { concurrent: 2, perDay: 10, relaysPerDay: 3, readMs: 10 * 60_000, changeMs: 30 * 60_000 };
export function limitsFromEnv(env: NodeJS.ProcessEnv): Partial<AgentLimits> {
  const n = (v: string | undefined) => { const x = Number(v); return v && Number.isInteger(x) && x >= 0 && x <= 200 ? x : undefined; };
  const perDay = n(env.SP_AGENT_PER_DAY), relaysPerDay = n(env.SP_RELAY_PER_DAY);
  return { ...(perDay != null ? { perDay } : {}), ...(relaysPerDay != null ? { relaysPerDay } : {}) };
}
// docs/gohan/19 S2-3 (author 2026-11-10; scope by the coordinator): every run of the user's Claude Code or Codex by the program
// — a single ask, a change, Codex, a relay — needs the user's explicit tick that Gohan may drive their subscriptions.
export const SUBSCRIPTION_CONSENT_ID = "subscription-automation";
export const SUBSCRIPTION_LABEL = "允许 Gohan 用我的 Claude、ChatGPT 订阅由程序调用 Claude Code 和 Codex";
export const SUBSCRIPTION_REFUSAL = "还没有同意让 Gohan 用你的 Claude、ChatGPT 订阅由程序调用——在「设置 · Claude Code 和 Codex」里勾选后再试";
/** Ticked? Only the user's own tick on /connections counts (docs/gohan/19 re-review new S2-1, author 2026-11-10): there is
 * no migration from earlier grants — every install, the author's too after an upgrade, ticks it once by hand. A broken
 * consent file reads as no. Pure read: never writes. */
export async function subscriptionConsented(store: ConsentStore): Promise<boolean> {
  if (await store.broken()) return false;
  return (await store.all())[SUBSCRIPTION_CONSENT_ID]?.granted === true;
}
/** The 「修改和 Codex」 switch of one project (server: POST /api/sources/agents). Switching it ON needs the project's read
 * grant AND the subscription tick first (new S2-1); switching it off is always allowed. Returns the refusal, or null. */
export async function agentsSwitchRefusal(store: ConsentStore, projectId: string, allowed: boolean): Promise<string | null> {
  if (!allowed) return null;
  if ((await store.decision(projectId)) !== "granted") return "先允许读取这个项目，再打开这个开关";
  if (!(await subscriptionConsented(store))) return "先在「设置 · Claude Code 和 Codex」里勾选“允许 Gohan 用我的订阅调用 Claude Code 和 Codex”，再打开这个开关";
  return null;
}

/** docs/gohan/19 re-review S3-d: the caps the page states — the ones in force (SP_AGENT_PER_DAY / SP_RELAY_PER_DAY included) */
export const subscriptionLimits = (l: AgentLimits) => ({ perDay: l.perDay, relaysPerDay: l.relaysPerDay });

/** Only these variables reach the child (review #4): no API keys, no Claude/Codex tokens, no nesting markers, no TMUX.
 * Codex, git, tmux and the Codex gate keep exactly this; Claude Code gets claudeEnv below. */
const ENV_KEEP = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR"]);
export function agentEnv(src: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) if (v != null && (ENV_KEEP.has(k) || /^LANG$|^LC_[A-Z_]+$/.test(k))) out[k] = v;
  return out;
}
/** The ONE list of names that make Claude Code bill an API account or send the work elsewhere (author 2026-12-24 「1 收窄」,
 * docs/gohan/69b §7): a key or auth token, a custom API address, the Bedrock / Vertex / Foundry switches and their
 * Claude-specific credentials. The environment check, the settings check and 「接手」 (takeover.ts) all use it.
 * Names like ANTHROPIC_MODEL bill nothing and are not on it. `apiKeyHelper` (a settings key, not a variable) counts too. */
export const BILLING_ENV_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY", "AWS_BEARER_TOKEN_BEDROCK"] as const;
const BILLING_SET: ReadonlySet<string> = new Set(BILLING_ENV_NAMES);
export const isBillingEnv = (k: string) => BILLING_SET.has(k);
/** Variables passed to Claude Code when Gohan was started with them (69a §1.1): every ANTHROPIC_*, the subscription
 * token, and every billing name. Wider than the billing list on purpose — they are all the user's own. */
export const isClaudeAuthEnv = (k: string) => /^ANTHROPIC_[A-Z_]+$/.test(k) || k === "CLAUDE_CODE_OAUTH_TOKEN" || isBillingEnv(k);
/** docs/gohan/69a §1.1 (author D1, 2026-12-24 「不给」): Claude Code's environment = agentEnv + the user's OWN Claude
 * variables — only those Gohan was started with (`boot`, env.ts bootEnv), with their values from then. A key Gohan loaded
 * itself (.env, the Keychain) is never passed on, even under the same name. Bedrock / Vertex cloud credentials are not. */
export function claudeEnv(src: NodeJS.ProcessEnv, boot: Record<string, string | undefined>): Record<string, string> {
  const out = agentEnv(src);
  for (const [k, v] of Object.entries(boot)) if (typeof v === "string" && v !== "" && isClaudeAuthEnv(k)) out[k] = v;
  return out;
}
/** docs/gohan/69a §1.2: will this Claude Code run be billed to an API account? Reasons in plain words — names, never values. */
export interface ClaudeBilling { api: boolean; reasons: string[]; /** 70 A4: the check itself failed */ unsure?: boolean }
const CLOUD: Record<string, string> = { CLAUDE_CODE_USE_BEDROCK: "AWS", CLAUDE_CODE_USE_VERTEX: "Google Cloud", CLAUDE_CODE_USE_FOUNDRY: "Microsoft Foundry" };
/** The environment half of the check — the same BILLING_ENV_NAMES as the settings half */
export function envBillingReasons(env: Record<string, string>): string[] {
  const why: string[] = [];
  for (const k of BILLING_ENV_NAMES) {
    if (!env[k]) continue;
    why.push(k.endsWith("_BASE_URL") ? `请求会发到你指定的地址（${k}）` : CLOUD[k] ? `Claude Code 设成了通过 ${CLOUD[k]} 使用（${k}）` : `你启动 Gohan 的环境里设置了 ${k}`);
  }
  return why;
}
/** The fixed words of the card (69a §1.4) — the first reason is named */
export const BILLING_FIELD = (reason: string) => `这次不用你的 Claude 订阅，而是按 API 用量计费，钱从你的 API 账户里扣。原因：${reason}。`;
export const BILLING_WARNING = "按用量收费，Gohan 看不到余额，也算不出这次要花多少。不想付这笔钱就点「取消」，然后把 Claude Code 改回用订阅登录。";
export const BILLING_ACK = "我知道这次按 API 计费";
/** 70 A4: the check failed — the card says so; the init check still stops a run that reports API billing */
export const BILLING_UNSURE = "Gohan 这次没能确认 Claude Code 会不会按 API 计费。如果它开始时报告按 API 计费，任务会立刻停下，不会按 API 继续做。";
/** init reported an API key source on a run nobody confirmed (69a §1.3) */
export const billingStopped = (source: string) => `Claude Code 这次要按 API 计费（来源：${source}），你还没确认，所以停下了。再说一次要做的事，卡片上勾选确认后就会继续。`;
/** what Claude Code last reported (data/agents/billing.json): the case neither the environment nor the settings show */
interface BillingSeen { source: string; at: number }
// §13 B4: secret files are denied by rule (probe 2026-11-10: under --restricted + --settings, Read/Grep/Glob all honour it).
// docs/gohan/19 S2-1/S3-7: each relative glob plus the absolute folders (`//` = absolute in a Claude Code rule), built per
// launch so the data folder is the current one. `npm run probe:deny` checks the rules against the real CLI.
export const readSettings = (home = os.homedir(), data = dataDir()) => ({ disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true,
  deny: [...secretGlobs().map((g) => `Read(${g})`), ...secretDirsAbs(home, data).map((d) => `Read(/${d}/**)`)] }, sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } });
/** what Codex is told to deny: the same relative globs, and the absolute folders at the top of its profile */
export const codexDeny = (home = os.homedir(), data = dataDir()): string[] => [...secretGlobs(), ...secretDirsAbs(home, data)];
export function claudeReadArgv(prompt: string, o: { model?: string; effort?: string; maxTurns?: number; addDirs?: string[]; persist?: boolean } = {}): string[] {
  // --add-dir: ONLY the project's own memory folder; --restricted keeps the file tools confined to these dirs
  return ["-p", prompt, ...(o.addDirs ?? []).flatMap((d) => ["--add-dir", d]), "--output-format", "stream-json", "--verbose",
    "--restricted", "--tools", "Read,Grep,Glob", "--disallowedTools", "mcp__*", "--strict-mcp-config",
    "--permission-prompts", "none", "--model", o.model ?? "sonnet", "--effort", o.effort ?? "low",
    "--max-turns", String(o.maxTurns ?? 20), ...(o.persist === false ? ["--no-session-persistence"] : []), "--settings", JSON.stringify(readSettings())];
}

/** Change tasks (probe 2026-10-30, research/agents-probe-p2-2026-10-30.md): NO Bash — with Bash, sandboxed commands
 * are auto-approved (an allow-list doesn't bind) and the sandbox may write the main repo's .git. File tools only;
 * --restricted refuses settings / git / tool-config writes and confines the tools to the worktree. */
export function claudeChangeArgv(prompt: string, o: { model?: string; effort?: string; maxTurns?: number } = {}): string[] {
  return ["-p", prompt, "--output-format", "stream-json", "--verbose",
    "--restricted", "--tools", "Read,Grep,Glob,Edit,Write", "--disallowedTools", "mcp__*", "--strict-mcp-config",
    "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--model", o.model ?? "opus", "--effort", o.effort ?? "medium",
    "--max-turns", String(o.maxTurns ?? 40), "--settings", JSON.stringify(readSettings())];
}
export function buildChangePrompt(utterance: string, gitLog: string, build?: BuildConfig): string {
  const cmd = build?.command.join(" ");
  return [
    "Make the change the author asks for, in this working copy of the project. Edit only what the change needs.",
    "Follow this project's own instructions (CLAUDE.md, AGENTS.md, LANES.md and the files they point to) for where and how things are recorded.",
    "If the project defines a default lane, use it unless the request names another.",
    // PLAN_DEMO_FIXES Fix 4: when the assistant runs the build itself, Claude Code must not tell the author to
    cmd ? `You cannot run commands or git. After you finish, the assistant itself runs \`${cmd}\` in this copy when only data files changed — do NOT tell the author to run it or any other build step. If your edit needs it, write only \`BUILD: ${cmd}\` alone on the very last line.`
      : "You cannot run commands or git. If the project says a build/regenerate step must follow your edit, do NOT try it — name the exact command at the end so the author can run it.",
    "Recent git history (newest first):", gitLog || "(no history)", "",
    `The author's request, verbatim: «${utterance.replace(/[«»]/g, "")}»`,
    // the change is only in this copy until the author merges (Fix 2): the summary must not read as done
    cmd ? "Finish with a short Simplified Chinese summary that begins 「在副本里改好了：」: which files you changed and why. Do not mention building, regenerating or generated files at all — the assistant handles that and shows it to the author."
      : "Finish with a short Simplified Chinese summary that begins 「在副本里改好了：」: which files you changed and why (and the build command, if one is needed).",
  ].filter((l) => l !== "").join("\n");
}

/** The task = the author's sentence verbatim + a fixed template (so the own-words rule holds — review #7). Nothing in the
 * template depends on what the sentence is about: which lane it names is for the project's own LANES.md to say. */
export function buildAskPrompt(utterance: string, gitLog: string): string {
  return [
    "Answer the author's question about this project. You are read-only: read files, never suggest you changed anything.",
    "Follow this project's own instructions (CLAUDE.md, AGENTS.md, LANES.md and the files they point to) to find the facts. The project's memory notes (the extra readable folder, if any) are the author's own records — read the relevant ones.",
    "If the project defines a default lane, use it unless the question names another.",
    "Recent git history of the project (gathered for you, newest first; commit messages are the author's progress notes):",
    gitLog || "(no history)",
    "",
    `The author's question, verbatim: «${utterance.replace(/[«»]/g, "")}»`,
    "Answer in Simplified Chinese, short: the direct answer first, then at most 8 bullet points with the facts, each naming the file it comes from. Never invent; if you can't find it, say so.",
  ].filter((l) => l !== "").join("\n");
}

/** git history by OUR process (argv, no pager/ext-diff/fsmonitor — review #1), for the prompt. */
export function gitLog(cwd: string, n = 25): Promise<string> {
  return new Promise((res) => {
    execFile("git", ["-c", "core.pager=cat", "-c", "core.fsmonitor=false", "log", "--no-ext-diff", "-n", String(n), "--date=short", "--format=%ad %s"],
      { cwd, env: agentEnv(process.env), timeout: 5000, maxBuffer: 256 * 1024 }, (e, out) => res(e ? "" : redactText(String(out)).redacted.slice(0, 6000)));
  });
}

// ---- git for change tasks: always OUR process, argv, hooks off, no pager/ext-diff/textconv/fsmonitor (review #3 #10) ----
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "diff.external=", "-c", "commit.gpgSign=false"];
export function git(cwd: string, args: string[], o: { maxBuffer?: number } = {}): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((res) => execFile("git", [...GIT_SAFE, ...args], { cwd, env: { ...agentEnv(process.env), NO_AUTOPUSH: "1", GIT_TERMINAL_PROMPT: "0" }, timeout: 30_000, maxBuffer: o.maxBuffer ?? 8 * 1024 * 1024 },
    (e, out, err) => res({ ok: !e, out: String(out), err: String(err) })));
}
/** Agent-, tool- and git-configuration files: shown in RED on the merge card, merged only with a second tick. */
const RED_PATH = /(^|\/)(\.claude\/|\.mcp\.json$|CLAUDE\.md$|AGENTS\.md$|LANES\.md$|\.codex\/|[^/]*\.rules$|\.git[^/]*$|\.github\/|\.husky\/|\.githooks\/|[^/]*hooks?\/)/i;
export function redReason(path: string): string | undefined { return RED_PATH.test(path) ? "助手 / 工具 / git 的配置文件" : undefined; }
export async function diffOf(repo: string, base: string, branch: string): Promise<TaskDiff> {
  // -z: non-ASCII paths come back raw (core.quotePath would quote them — review §8 #7); renames: "a\td\t\0old\0new\0"
  const ns = await git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", base, branch]);
  const sum = await git(repo, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--summary", base, branch]);
  const files: DiffFile[] = ns.out.split("\0").filter(Boolean).map((l) => {
    const [a, d, ...rest] = l.split("\t"); const p = rest.join("\t");
    const binary = a === "-" && d === "-";
    return { path: p, add: binary ? 0 : Number(a), del: binary ? 0 : Number(d), ...(binary ? { red: "二进制文件" } : redReason(p) ? { red: redReason(p)! } : {}) };
  });
  for (const l of sum.out.split("\n")) {
    const m = /mode change \d+ => (\d+) (.+)$/.exec(l.trim()) ?? /create mode (120000|100755) (.+)$/.exec(l.trim());
    if (m) { const f = files.find((x) => x.path === m[2]); if (f && !f.red) f.red = m[1] === "120000" ? "符号链接" : "变成了可执行文件"; }
  }
  const full = await git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", base, branch]);
  const text = redactText(full.out).redacted;
  const tables: TableDiff[] = [];
  for (const f of files) {
    if (f.red || !/\.csv$/i.test(f.path)) continue;
    const [b, a] = await Promise.all([blob(repo, base, f.path), blob(repo, branch, f.path)]);
    const t = b != null && a != null ? tableDiff(f.path, b, a) : null;
    if (t) tables.push(t);
  }
  return { files, text: text.slice(0, 60_000), truncated: text.length > 60_000, red: files.filter((f) => f.red), ...(tables.length ? { tables } : {}) };
}
/** One file at a revision, raw bytes as UTF-8; null when missing or over 2 MB (review §8 #7: size first, maxBuffer 8 MB). */
async function blob(repo: string, rev: string, p: string): Promise<string | null> {
  const spec = `${rev}:${p}`;
  const sz = await git(repo, ["cat-file", "-s", spec]);
  if (!sz.ok) return ""; // not in that revision (a new or deleted file) → no rows on that side
  if (Number(sz.out.trim()) > 2 * 1024 * 1024) return null;
  const r = await git(repo, ["cat-file", "blob", spec]);
  return r.ok ? r.out : null;
}
/** The merge card / panel summary: tables as cells, generated files as one quiet line, the rest as path +N −N. */
export function diffSummary(d: TaskDiff): string {
  const lines: string[] = [];
  for (const f of d.files) {
    const t = d.tables?.find((x) => x.path === f.path);
    if (f.red) lines.push(`⚠ ${f.path}  +${f.add} −${f.del}（${f.red}）`);
    else if (t) lines.push(...describeTable(t));
    else if (f.generated) lines.push(`${f.path}（构建生成，随表格一起更新）`);
    else lines.push(`${f.path}  +${f.add} −${f.del}`);
  }
  return lines.join("\n");
}
/** What the model is told about a change task's state, written by code (PLAN_DEMO_FIXES Fix 2) — appended wherever its result reaches the model. */
export function changeStateLine(t: AgentTask): string {
  if (t.mode !== "change") return "";
  if (t.merged) return "STATE: the author merged this change into the project.";
  if (t.discarded) return "STATE: the author discarded this change; the project is unchanged.";
  if (!t.diff?.files.length) return "STATE: nothing was changed.";
  const build = t.build?.status === "ran" ? (t.build.files?.length ? " The build already ran in the copy (构建已在副本里跑过), so the dashboard data is part of the same merge — the author does NOT need to run anything." : " The build already ran in the copy; the generated files did not change — nothing to run.") : t.build ? ` Build: ${t.build.detail}` : "";
  return `STATE: the change is ONLY in a separate copy, NOT merged — the project is unchanged until the author clicks 合并 on the card. Say it is 在副本里准备好了、等你看差异后合并; never 已提交 / 已改好 / 已更新 / 已记上.${build}\nThe change, as cells:\n${diffSummary(t.diff).slice(0, 1500)}`;
}
const markGenerated = (d: TaskDiff, globs: string[] | undefined): TaskDiff => (globs?.length ? { ...d, files: d.files.map((f) => (!f.red && matchesAny(f.path, globs) ? { ...f, generated: true } : f)) } : d);
/** Does committing on the project's branch push somewhere (the author's auto-push hook)? */
export function pushesOnCommit(repo: string): boolean {
  return ["post-commit", "pre-push", "post-merge"].some((h) => existsSync(path.join(repo, ".git", "hooks", h)));
}

// ---- stream-json → progress / result ----
export type StreamEvent =
  | { kind: "init"; tools: string[]; apiKeySource: string; session: string; model: string; mcp: number }
  | { kind: "progress"; line: string }
  | { kind: "result"; text: string; isError: boolean; usage?: { input: number; output: number } };
export function parseStreamLine(line: string, cwd: string): StreamEvent[] {
  let e: any;
  try { e = JSON.parse(line); } catch { return []; }
  if (e?.type === "system" && e.subtype === "init") return [{ kind: "init", tools: e.tools ?? [], apiKeySource: String(e.apiKeySource ?? "?"), session: String(e.session_id ?? ""), model: String(e.model ?? ""), mcp: (e.mcp_servers ?? []).length }];
  if (e?.type === "assistant") {
    const out: StreamEvent[] = [];
    for (const b of e.message?.content ?? []) {
      if (b?.type !== "tool_use") continue;
      const i = b.input ?? {};
      const rel = (p: string) => { const r = path.relative(cwd, String(p ?? "")); return r && !r.startsWith("..") ? r : path.basename(String(p ?? "")); };
      const line = b.name === "Edit" ? `改 ${rel(i.file_path)}` : b.name === "Write" ? `写 ${rel(i.file_path)}` : b.name === "Read" ? `读 ${rel(i.file_path)}` : b.name === "Grep" ? `搜索「${String(i.pattern ?? "").slice(0, 40)}」` : b.name === "Glob" ? `找文件 ${String(i.pattern ?? "").slice(0, 40)}` : `${String(b.name).slice(0, 20)}`;
      out.push({ kind: "progress", line: redactText(line).redacted.slice(0, 120) });
    }
    return out;
  }
  if (e?.type === "result") return [{ kind: "result", text: String(e.result ?? ""), isError: !!e.is_error, ...(e.usage ? { usage: { input: Number(e.usage.input_tokens ?? 0), output: Number(e.usage.output_tokens ?? 0) } } : {}) }];
  return [];
}

/** fixed text (code, not the agent) — relay.ts may repeat it */
export const QUOTA_ERROR = "订阅额度用完了（5 小时或每周额度）——稍后再试";
export class AgentLimitError extends Error {}
/** The concurrency caps (all slots busy, one Codex at a time): a relay waits in line on these (B7), never on the others. */
export class AgentBusyError extends AgentLimitError {}
export const CODEX_HELD = "正在验证 Codex——等验证做完再派 Codex 任务";
/** B8: the full answer, kept apart from the record (the record's `result` stays capped for the model and the screen). */
export const FULL_RESULT_MAX = 400_000;
/** One launch's extra shape, set only by relay.ts: its own prompt, a review folder instead of the project, the relay link. */
export interface LaunchExtra { prompt?: (question: string, gitLog: string) => string; reviewDir?: string; relay?: { id: string; step: 1 | 2 };
  /** docs/gohan/69a §1.3: the user's tick for API billing on this run's card (or the relay's) */
  apiBillingOk?: boolean }
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

// PLAN_IMPROVE 1.1 (F19): a corrupt tasks.json used to read as [] — every task log was deleted and running processes were
// forgotten. Now it is never overwritten, nothing is pruned on its account, and new work / merge / discard / 接手 refuse.
export const TASKS: StoreOpts<AgentTask[]> = { name: "任务", mode: 0o600, fallback: () => [],
  guard: (x): x is AgentTask[] => Array.isArray(x) && x.every((t: any) => !!t && typeof t.id === "string" && typeof t.status === "string" && typeof t.startedAt === "number" && !!t.project && typeof t.project.path === "string") };
/** PLAN_IMPROVE 13.4: enough to rebuild the task if tasks.json is lost (written at launch, updated on state changes) */
export interface RunManifest { id: string; pid?: number; project: AgentProject | string; mode: "read" | "change"; startedAt: number;
  agent?: Agent; question?: string; status?: TaskStatus; worktree?: AgentTask["worktree"]; claudeSession?: string; merged?: boolean; discarded?: boolean }
export const manifestOf = (t: AgentTask): RunManifest => ({ id: t.id, ...(t.pid ? { pid: t.pid } : {}), project: t.project, mode: t.mode, startedAt: t.startedAt, agent: t.agent,
  question: t.question, status: t.status, ...(t.worktree ? { worktree: t.worktree } : {}), ...(t.claudeSession ? { claudeSession: t.claudeSession } : {}), ...(t.merged ? { merged: true } : {}), ...(t.discarded ? { discarded: true } : {}) });
export class AgentService extends EventEmitter {
  /** set when tasks.json can't be read: every state-changing call refuses with this line */
  private broken: string | null = null;
  /** the last failed save (health shows it — PLAN_IMPROVE 1.1: save failures surface) */
  saveError: string | null = null;
  private tasks = new Map<string, AgentTask>();
  private tails = new Map<string, { offset: number; buf: string; timer: NodeJS.Timeout; deadline: NodeJS.Timeout }>();
  private ready: Promise<void>;
  private locks = new Map<string, Promise<unknown>>();
  readonly limits: AgentLimits;
  /** Is a 「接手」 (tmux `jv-<id>`) open on this task? Set by the server (term.ts); merge / discard refuse while it is. */
  takeoverAlive: (id: string) => Promise<boolean> = async () => false;
  /** docs/gohan/19 S2-2: tasks a day already reserved by accepted relays (2 each) — set by relay.ts */
  reserved: (day: string) => number = () => 0;
  constructor(private readonly o: { dataDir: string; bin?: string; limits?: Partial<AgentLimits>; now?: () => number; pollMs?: number; killGraceMs?: number;
    /** F8 / S3-4: SIGKILL this long after the SIGTERM (default 10 s) */
    hardKillMs?: number; worktreesDir?: string; buildTimeoutMs?: number;
    /** §18 #2: the verified native Codex + a ChatGPT login (tests inject a fake) */
    codex?: () => Promise<{ bin: string; model: string }>;
    /** relays' review folders (default $TMPDIR/gohan-review — reviewRoot.ts) */
    reviewRoot?: string;
    /** docs/gohan/19 S2-3: the user's tick that the program may drive their subscriptions (the server: subscriptionConsented) */
    subscription?: () => Promise<boolean>;
    /** docs/gohan/40: a Codex check running in ANOTHER process (the probe lock) — Codex tasks wait for it */
    codexProbeBusy?: () => Promise<boolean>;
    /** docs/gohan/69a §1.1: the environment Gohan was started with (default env.ts bootEnv; tests inject one) */
    bootEnv?: Record<string, string | undefined>;
    /** docs/gohan/69a §1.2 + 69b §7: the managed settings file the billing check reads (tests: a temp file) */
    managedSettings?: string }) {
    super();
    this.limits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
    this.ready = this.restore();
  }
  private dir() { return path.join(this.o.dataDir, "agents"); }
  /** where relays' review folders live — outside the code checkout and the data folder */
  // one sub-folder per data folder: a test server's restart never sweeps the review folders of another Gohan
  reviewRootDir() { return this.o.reviewRoot ?? path.join(reviewRoot(), createHash("sha256").update(path.resolve(this.o.dataDir)).digest("hex").slice(0, 12)); }
  /** the day key the daily caps use */
  dayOf(ms: number) { return new Date(ms).toLocaleDateString("sv-SE"); }
  today() { return this.dayOf(this.now()); }
  /** tasks counted against perDay on `day`: single tasks started + what accepted relays reserved (their steps aren't counted again) */
  dayUsed(day: string): number { return this.list().filter((t) => !t.relay && this.dayOf(t.startedAt) === day).length + this.reserved(day); }
  /** S2-3: refuses unless the user ticked it (also checked by relay.ts before every step) */
  async assertSubscription(): Promise<void> { if (this.o.subscription && !(await this.o.subscription().catch(() => false))) throw new AgentLimitError(SUBSCRIPTION_REFUSAL); }
  private logFile(id: string) { return path.join(this.dir(), "logs", `${id}.jsonl`); }
  private resultFile(id: string) { return path.join(this.dir(), "results", `${id}.md`); }
  /** B8: the whole answer (redacted), or the capped record when the file is missing */
  async fullResult(id: string): Promise<string | null> {
    if (!/^t[0-9a-f]{8}$/.test(id)) return null;
    return fs.readFile(this.resultFile(id), "utf8").catch(() => this.tasks.get(id)?.result ?? null);
  }
  /** for relay.ts: wait until tasks.json has been read (and running tasks re-tailed) */
  whenReady(): Promise<void> { return this.ready; }
  /** B10: Codex must be installed and verified — checked before a relay that needs it is accepted */
  async codexReady(): Promise<void> { await (this.o.codex ?? (() => codexGate({ dataDir: this.o.dataDir, env: agentEnv(process.env) })))().catch((e) => { throw new AgentLimitError(String(e?.message ?? e)); }); }
  private now() { return this.o.now?.() ?? Date.now(); }
  /** the environment a Claude Code run gets (69a §1.1) */
  claudeEnv(): Record<string, string> { return claudeEnv(process.env, this.o.bootEnv ?? bootEnv()); }
  private billingFile() { return path.join(this.dir(), "billing.json"); }
  /** docs/gohan/69a §1.2: will a Claude Code run bill an API account? Pure read. Three sources: the environment Claude
   * Code gets, the billing entries of the settings a task actually reads, and what it reported last time.
   * 69b §7 (author 2026-12-24 「1 收窄」): tasks run with --restricted, which (claude --help, 2.1.358) ignores the user,
   * project and local settings files — only managed settings and our own --settings (readSettings: no billing entries)
   * apply. So only the managed file is scanned here; 「接手」 (no --restricted) still scans them all. */
  async claudeBilling(_project: AgentProject): Promise<ClaudeBilling> {
    const reasons = envBillingReasons(this.claudeEnv());
    for (const b of (await scanSettings([this.o.managedSettings ?? MANAGED_SETTINGS], [])).billing) reasons.push(`Claude Code 的机构设置（${b.file}）里配置了 ${b.key}`);
    const seen = await fs.readFile(this.billingFile(), "utf8").then((x) => JSON.parse(x) as BillingSeen, () => null);
    if (seen && typeof seen.source === "string" && seen.source) reasons.push(`上次运行时 Claude Code 报告按 API 计费（来源：${seen.source.slice(0, 60)}）`);
    return { api: reasons.length > 0, reasons };
  }
  /** init's apiKeySource, remembered for the next check (69a §1.2 #3): an API source is written, "none" clears it */
  private noteBilling(source: string) {
    const f = this.billingFile();
    const w = source === "none" ? fs.rm(f, { force: true }) : fs.mkdir(this.dir(), { recursive: true, mode: 0o700 }).then(() => writeJsonAtomic(f, { source: source.slice(0, 60), at: this.now() }, 0o600));
    void w.catch((e) => console.error("[agents] saving the billing note failed:", String(e?.message ?? e).slice(0, 200)));
  }
  private saving: Promise<void> = Promise.resolve();
  /** Serialized; a unique temp name per write (two saves raced on one temp name — found by the tests). */
  private save(): Promise<void> {
    const run = async () => {
      if (this.broken) return; // never over a file we couldn't read
      await updateStore(path.join(this.dir(), "tasks.json"), TASKS, () => [...this.tasks.values()].slice(-200));
      // the per-task manifests follow the state (13.4: tasks.json can be rebuilt from them)
      for (const t of this.tasks.values()) {
        const j = JSON.stringify(manifestOf(t));
        if (this.manifests.get(t.id) === j) continue;
        await fs.mkdir(path.dirname(this.runFile(t.id)), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(this.runFile(t.id), manifestOf(t), 0o600); // atomic: the nightly treats an unparseable manifest as a failed source (F8)
        this.manifests.set(t.id, j);
      }
      this.saveError = null;
    };
    this.saving = this.saving.then(run, run).catch((e) => { this.saveError = String(e?.message ?? e).slice(0, 200); console.error("[agents] saving tasks failed:", this.saveError); });
    return this.saving;
  }
  private runFile(id: string) { return path.join(this.dir(), "run", `${id}.json`); }
  private manifests = new Map<string, string>();
  private pendingFull = new Map<string, string>();
  /** 13.4: re-read tasks.json on THIS instance (after a repair) — old tails disposed first, so each task has one finisher */
  async reload() {
    await this.ready.catch(() => {});
    for (const st of this.tails.values()) { clearInterval(st.timer); clearTimeout(st.deadline); }
    this.tails.clear();
    this.tasks.clear();
    this.manifests.clear();
    this.broken = null;
    this.ready = this.restore();
    await this.ready;
  }
  /** Refuse while tasks.json is unreadable — naming the processes that may still be running (from the run manifests). */
  private async assertUsable() {
    await this.ready;
    if (!this.broken) return;
    const live: string[] = [];
    for (const f of await fs.readdir(path.join(this.dir(), "run")).catch(() => [] as string[])) {
      const m = await fs.readFile(path.join(this.dir(), "run", f), "utf8").then((x) => JSON.parse(x) as RunManifest, () => null);
      if (m?.pid && alive(m.pid)) live.push(`${typeof m.project === "string" ? m.project : m.project?.label}（进程 ${m.pid}）`);
    }
    throw new AgentLimitError(`任务记录读不了（文件没动）——先修好再派新任务、合并或放弃${live.length ? `；可能还在跑的：${live.join("、")}` : ""}`);
  }
  /** After a restart: running tasks whose process lives are tailed again; dead ones finish from their log or are "interrupted". */
  private async restore() {
    let list: AgentTask[];
    try {
      list = await readStore(path.join(this.dir(), "tasks.json"), TASKS);
    } catch (e: any) {
      this.broken = String(e?.message ?? e); // nothing loaded, nothing pruned, nothing tailed
      return;
    }
    const cutoff = this.now() - 30 * 86400_000;
    for (const t of list) if (t.startedAt >= cutoff) this.tasks.set(t.id, t);
    for (const t of this.tasks.values()) if (t.status === "running") this.tail(t);
    // logs (and run manifests) are pruned by AGE only — never because a task is missing from the list
    for (const sub of ["logs", "run", "results"]) for (const f of await fs.readdir(path.join(this.dir(), sub)).catch(() => [] as string[])) {
      const st = await fs.stat(path.join(this.dir(), sub, f)).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fs.rm(path.join(this.dir(), sub, f), { force: true });
    }
  }
  /** One thing at a time per task: take-over, merge, discard (and undo, which discards) — §17j #5. */
  withTask<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    this.locks.set(id, tail);
    void tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return next;
  }
  /** What a 「接手」 may resume, and where (§17i #1–#2, §17j #2/#5/#6/#9) — throws the reason to show otherwise. */
  takeoverSpec(id: string, allowed: AgentProject[]): { mode: "read" | "change"; cwd: string; session: string; project: AgentProject; question: string } {
    const t = this.tasks.get(id);
    if (!t) throw new AgentLimitError("没有这个任务");
    if (t.status === "running") throw new AgentLimitError("任务还在跑——做完再接手");
    if (!t.claudeSession || !SESSION_ID.test(t.claudeSession)) throw new AgentLimitError("这个任务没有可以接着的对话");
    const project = allowed.find((p) => p.id === t.project.id);
    if (t.relay) throw new AgentLimitError("接力里的步骤不能接手");
    if (!project) throw new AgentLimitError("这个项目现在没有允许 Claude Code 工作——没有接手");
    if (t.mode === "read") return { mode: "read", cwd: project.path, session: t.claudeSession, project, question: t.question };
    if (t.merged || t.discarded) throw new AgentLimitError(`副本已经${t.merged ? "合并" : "放弃"}了——接手只能在副本里`);
    if (t.status !== "done") throw new AgentLimitError("任务没有正常完成——它的副本不能合并，也就不接手");
    if (!t.worktree?.diffHead || !t.diff) throw new AgentLimitError("副本还在整理改动——稍等再接手");
    if (t.diff.red.length) throw new AgentLimitError("副本里有标红的文件（说明 / 配置文件可能是任务自己写的）——不接手");
    return { mode: "change", cwd: t.worktree.path, session: t.claudeSession, project, question: t.question };
  }
  list(): AgentTask[] { return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt); }
  get(id: string): AgentTask | undefined { return this.tasks.get(id); }
  running(): AgentTask[] { return this.list().filter((t) => t.status === "running"); }
  /** docs/gohan/40 §3: the 「重新验证」 check holds the one-Codex slot (§18a #4) — no Codex task starts while it runs */
  private codexHeld = false;
  /** Synchronous check-and-hold: the refusal while a Codex task runs (or the slot is held), else null and the slot is held. */
  holdCodex(): string | null {
    if (this.codexHeld) return "已经在验证 Codex 了——等它做完";
    if (this.running().some((t) => t.agent === "codex")) return "有一个 Codex 任务正在跑——等它做完再验证";
    this.codexHeld = true;
    return null;
  }
  releaseCodex(): void { this.codexHeld = false; }
  /** docs/gohan/69a §2.2: would a task of this agent find a free slot right now (the concurrency caps, the one-Codex hold)? */
  hasSlot(agent: Agent): boolean {
    if (this.running().length >= this.limits.concurrent) return false;
    return agent !== "codex" || (!this.codexHeld && !this.running().some((t) => t.agent === "codex"));
  }

  /** Worktrees live OUTSIDE the repo (review #10) — the author's `git add -A` can never pick one up. */
  private worktreesDir() { return this.o.worktreesDir ?? path.join(os.homedir(), "Library", "Application Support", "Jarvis", "worktrees"); }
  start(project: AgentProject, utterance: string, meta: { sessionId?: string; conversationId?: string } = {}, agent: Agent = agentOf(utterance), o: { apiBillingOk?: boolean } = {}): Promise<AgentTask> { return this.launch("read", project, utterance, meta, agent, o.apiBillingOk ? { apiBillingOk: true } : {}); }
  startChange(project: AgentProject, utterance: string, meta: { sessionId?: string; conversationId?: string } = {}, o: { apiBillingOk?: boolean } = {}): Promise<AgentTask> { return this.launch("change", project, utterance, meta, "claude", o.apiBillingOk ? { apiBillingOk: true } : {}); }
  /** A relay step (relay.ts): read-only, a fixed template; a review step runs in `reviewDir`, never in the project. */
  startStep(project: AgentProject, utterance: string, meta: { sessionId?: string; conversationId?: string }, agent: Agent, extra: LaunchExtra): Promise<AgentTask> { return this.launch("read", project, utterance, meta, agent, extra); }
  /** B9: a review folder is accepted only as a direct child of <dataDir>/agents/review, after realpath */
  private async reviewCwd(dir: string): Promise<string> {
    const root = await fs.realpath(this.reviewRootDir()).catch(() => "");
    const real = await fs.realpath(dir).catch(() => "");
    if (!root || !real || path.dirname(real) !== root) throw new AgentLimitError("审查用的临时文件夹不对——没有开始");
    return real;
  }
  private async launch(mode: "read" | "change", project: AgentProject, utterance: string, meta: { sessionId?: string; conversationId?: string }, agent: Agent = "claude", extra: LaunchExtra = {}): Promise<AgentTask> {
    await this.assertUsable();
    await this.assertSubscription();
    if (agent === "codex" && mode !== "read") throw new AgentLimitError("Codex 现在只能只读地查，不能改文件");
    const review = extra.reviewDir ? await this.reviewCwd(extra.reviewDir) : null;
    // §13 B2: hard refusals whatever list the project came from — never a forbidden folder; change / Codex only in a git
    // project the author separately allowed (a plain folder is read-only Claude Code)
    const banned = forbiddenDir(project.path);
    if (banned) throw new AgentLimitError(`这个文件夹永远不读（${banned}）`);
    // a review step never sees the project (only Gohan's material in its own folder), so the project's git / Codex grant
    // don't apply to it (docs/gohan/16 §4A: a plain folder's plan can be reviewed too)
    if (!review && (mode === "change" || agent === "codex") && project.git !== true) throw new AgentLimitError(`${agent === "codex" ? "Codex" : "修改"}只能在 Git 项目里用——这个文件夹只能让 Claude Code 只读地查`);
    if (mode === "change" && project.change !== true) throw new AgentLimitError("这个项目没有允许修改——在「设置 · 项目」里打开");
    if (!review && agent === "codex" && project.codex !== true) throw new AgentLimitError("这个项目没有允许 Codex——在「设置 · 项目」里打开");
    if (this.running().length >= this.limits.concurrent) throw new AgentBusyError(`已经有 ${this.limits.concurrent} 个任务在跑——等一个做完再派`);
    // §18a #4: one Codex at a time (two may race the ChatGPT token refresh in ~/.codex/auth.json)
    if (agent === "codex" && this.running().some((t) => t.agent === "codex")) throw new AgentBusyError("已经有一个 Codex 任务在跑——等它做完再派");
    if (agent === "codex" && (this.codexHeld || (await this.o.codexProbeBusy?.().catch(() => false)))) throw new AgentBusyError(CODEX_HELD);
    // §18a #1: a project's own .codex/ config could switch our permission profile off → refuse
    if (agent === "codex") {
      const where = review ?? project.path;
      const top = (await git(where, ["rev-parse", "--show-toplevel"])).out.trim();
      for (const d of [where, top].filter(Boolean)) if (existsSync(path.join(d, ".codex"))) throw new AgentLimitError("这个项目里有 .codex 设置文件夹——为安全不让 Codex 在这里运行");
    }
    const codex = agent === "codex" ? await (this.o.codex ?? (() => codexGate({ dataDir: this.o.dataDir, env: agentEnv(process.env) })))().catch((e) => { throw new AgentLimitError(String(e?.message ?? e)); }) : null;
    // a relay's steps were reserved (2) when it was accepted — counted there, never twice
    if (!extra.relay && this.dayUsed(this.today()) >= this.limits.perDay) throw new AgentLimitError(`今天已经派了 ${this.limits.perDay} 个任务（上限）`);
    const question = redactText(maskLinkParams(String(utterance ?? "").replace(/\s+/g, " ").trim())).redacted.slice(0, 2000); // 70 A2 follow-up (author 12-30): link tokens masked
    if (!question) throw new AgentLimitError("没有问题可以派");
    const log = review ? "" : await gitLog(project.path);
    const prompt = extra.prompt ? extra.prompt(question, log) : mode === "read" ? buildAskPrompt(question, log) : buildChangePrompt(question, log, (await readProjectConfigs(this.o.dataDir))[project.id]?.build);
    const id = `t${randomBytes(4).toString("hex")}`;
    let worktree: AgentTask["worktree"];
    if (mode === "change") {
      const base = (await git(project.path, ["rev-parse", "HEAD"])).out.trim();
      const baseBranch = (await git(project.path, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim();
      if (!base || !baseBranch) throw new AgentLimitError("这个项目现在不在任何分支上（或没有提交），不能开副本");
      const slug = project.label.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 40) || "project";
      const wt = path.join(this.worktreesDir(), slug, id);
      await fs.mkdir(path.dirname(wt), { recursive: true, mode: 0o700 });
      const r = await git(project.path, ["worktree", "add", "-q", "-b", `jarvis/${id}`, wt, base]);
      if (!r.ok) throw new AgentLimitError(`开不了副本：${r.err.slice(0, 120)}`);
      worktree = { path: wt, branch: `jarvis/${id}`, base, baseBranch };
    }
    await fs.mkdir(path.join(this.dir(), "logs"), { recursive: true, mode: 0o700 });
    const memoryDir = codex && !review ? await safeMemoryDir(project.memoryDir) : null;
    // again after the last await: the check may have taken the slot meanwhile (from here to tasks.set is synchronous)
    if (codex && this.codexHeld) throw new AgentBusyError(CODEX_HELD); // Codex is read-only: no worktree to undo
    const out = openSync(this.logFile(id), "a", 0o600);
    const err = openSync(this.logFile(id) + ".err", "a", 0o600);
    let child;
    try {
      // a review step: only its own folder — no memory folder, no project
      const argv = codex ? codexReadArgv(prompt, { cwd: review ?? project.path, model: codex.model, memoryDir, deny: codexDeny() })
        // S3-9: the reviewer's session (a copy of the material) is never written under ~/.claude/projects
        : mode === "read" ? claudeReadArgv(prompt, { addDirs: !review && project.memoryDir && existsSync(project.memoryDir) ? [project.memoryDir] : [], ...(review ? { persist: false } : {}) }) : claudeChangeArgv(prompt);
      // 69a §1.1: Codex keeps the allow-list; Claude Code also gets the user's own sign-in variables (claudeEnv)
      child = spawn(codex?.bin ?? this.o.bin ?? "claude", argv, { cwd: worktree?.path ?? review ?? project.path, env: codex ? agentEnv(process.env) : this.claudeEnv(), detached: true, stdio: ["ignore", out, err] });
    } finally { closeSync(out); closeSync(err); }
    child.on("error", (e) => this.finish(id, "failed", `启动失败：${e.message}`));
    child.unref();
    const t: AgentTask = { id, project, agent, mode, ...(codex ? { model: codex.model } : {}), ...(worktree ? { worktree } : {}), ...(review ? { reviewDir: review, sourceProjectId: project.id } : {}), ...(extra.relay ? { relay: extra.relay.id, step: extra.relay.step } : {}), question, ...meta, ...(!codex && extra.apiBillingOk ? { apiBillingOk: true } : {}), status: "running", pid: child.pid, startedAt: this.now(), progress: [] };
    this.tasks.set(id, t);
    // a manifest readable on its own: if tasks.json ever breaks, this process can still be named (PLAN_IMPROVE 1.1)
    await fs.mkdir(path.dirname(this.runFile(id)), { recursive: true, mode: 0o700 });
    await fs.writeFile(this.runFile(id), JSON.stringify(manifestOf(t)), { mode: 0o600 }).catch(() => {});
    await this.save();
    this.tail(t);
    this.emit("update", t);
    return t;
  }

  private tail(t: AgentTask) {
    if (t.status !== "running") return; // the spawn already failed (bad binary): no poller or deadline that nothing would clear
    const st = { offset: 0, buf: "", timer: null as any, deadline: null as any };
    // the parser follows the SAVED agent (§18a #8: after a restart too; old records = claude)
    const cwd = t.worktree?.path ?? t.reviewDir ?? t.project.path;
    const parse: (l: string) => (StreamEvent | CodexEvent)[] = (t.agent ?? "claude") === "codex" ? codexParser(cwd) : (l) => parseStreamLine(l, cwd);
    const tick = () => {
      try {
        const fd = openSync(this.logFile(t.id), "r");
        try {
          const size = fstatSync(fd).size;
          if (size > st.offset) {
            const b = Buffer.alloc(size - st.offset);
            readSync(fd, b, 0, b.length, st.offset);
            st.offset = size; st.buf += b.toString("utf8");
            const lines = st.buf.split("\n"); st.buf = lines.pop() ?? "";
            for (const l of lines) for (const ev of parse(l)) this.onEvent(t, ev);
          }
        } finally { closeSync(fd); }
      } catch {}
      if (t.status === "running" && !alive(t.pid)) this.finish(t.id, t.result != null ? "done" : "interrupted", t.result != null ? undefined : "任务进程意外结束了");
    };
    st.timer = setInterval(tick, this.o.pollMs ?? 400);
    const ms = t.mode === "change" ? this.limits.changeMs : this.limits.readMs;
    st.deadline = setTimeout(() => void this.stop(t.id, `超时（${Math.round(ms / 60000)} 分钟）`), Math.max(0, t.startedAt + ms - this.now()));
    this.tails.set(t.id, st);
    tick();
  }
  private onEvent(t: AgentTask, ev: StreamEvent | CodexEvent) {
    if (t.status !== "running") return;
    if (ev.kind === "forbidden") { const bad = `Codex 用了不允许的工具（${ev.what}），已中止`; t.error = bad; void this.stop(t.id, bad); return; }
    if (ev.kind === "init" && t.agent === "codex") { t.codexThread = ev.session; this.emit("update", t); return; }
    if (ev.kind === "init" && "apiKeySource" in ev) {
      t.claudeSession = ev.session; t.model = ev.model;
      // docs/gohan/69a §1.3: API billing only with the user's tick for this run (else stop at once, and remember the
      // source so the next card asks first); read-only tools only; no MCP (review #1 #4) — else stop at once
      this.noteBilling(ev.apiKeySource);
      if (ev.apiKeySource !== "none") {
        if (!t.apiBillingOk) { const bad = billingStopped(ev.apiKeySource.slice(0, 60)); t.error = bad; void this.stop(t.id, bad); return; }
        t.billing = ev.apiKeySource.slice(0, 60);
      }
      const bad = ev.tools.some((x) => !(t.mode === "change" ? ["Read", "Grep", "Glob", "Edit", "Write"] : ["Read", "Grep", "Glob"]).includes(x)) ? `工具超出了允许的范围（${ev.tools.join(",")}），已中止` : ev.mcp ? "加载了插件服务器，已中止" : "";
      if (bad) { t.error = bad; void this.stop(t.id, bad); return; }
    } else if (ev.kind === "progress") {
      t.progress = [...t.progress, ev.line].slice(-50);
    } else if (ev.kind === "result") {
      const full = redactText(ev.text).redacted;
      t.result = full.slice(0, 6000);
      if (!ev.isError) { this.pendingFull.set(t.id, full.slice(0, FULL_RESULT_MAX)); }
      if (ev.usage) t.usage = ev.usage;
      if (ev.isError) { this.finish(t.id, "failed", /usage limit|rate limit|limit reached/i.test(ev.text) ? QUOTA_ERROR : ev.text.slice(0, 200) || "没有给出答案"); return; }
      this.finish(t.id, "done");
      return;
    }
    this.emit("update", t);
  }
  private finish(id: string, status: TaskStatus, error?: string) {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return;
    t.status = status; t.endedAt = this.now();
    if (error && !t.error) t.error = error;
    const st = this.tails.get(id);
    if (st) { clearInterval(st.timer); clearTimeout(st.deadline); this.tails.delete(id); }
    // B8: the full answer is on disk before anyone hears "done" (a relay reads it as the next step's material)
    const full = this.pendingFull.get(id); this.pendingFull.delete(id);
    const keep = full == null ? Promise.resolve() : fs.mkdir(path.dirname(this.resultFile(id)), { recursive: true, mode: 0o700 }).then(() => fs.writeFile(this.resultFile(id), full, { mode: 0o600 })).catch((e) => { console.error("[agents] saving the full answer failed:", String(e?.message ?? e).slice(0, 200)); });
    // S3-5: a relay's step announces "stepDone" (only relay.ts listens) — never "done", which feeds the model's inbox
    const announce = () => { void keep.then(() => { void this.save(); this.emit("update", t); this.emit(t.relay ? "stepDone" : "done", t); }); };
    if (t.mode === "change" && t.worktree) void this.collect(t).then(announce, (e) => { t.error = `整理改动失败：${String(e?.message ?? e).slice(0, 120)}`; announce(); });
    else announce();
  }
  /** OUR commit in the worktree (hooks off, NO_AUTOPUSH) + the diff; nothing changed → the copy is removed. */
  private async collect(t: AgentTask) {
    const w = t.worktree!;
    await git(w.path, ["add", "-A"]);
    const staged = await git(w.path, ["diff", "--cached", "--quiet"]);
    if (staged.ok) { await this.removeWorktree(t); t.diff = { files: [], text: "", truncated: false, red: [] }; return; }
    const msg = `jarvis: ${t.question.slice(0, 120)}`;
    const ident = ["-c", "user.name=Jarvis (Claude Code)", "-c", "user.email=jarvis@localhost"];
    const c = await git(w.path, [...ident, "commit", "-q", "--no-verify", "-m", msg]);
    if (!c.ok) throw new Error(c.err.slice(0, 120));
    // the diff is published only after the build step (the merge card must never race it)
    const gen = (await readProjectConfigs(this.o.dataDir))[t.project.id]?.build?.generated;
    let diff = markGenerated(await diffOf(t.project.path, w.base, w.branch), gen);
    try { await this.buildInCopy(t, w, diff, ident, (d) => { diff = markGenerated(d, gen); }); } finally { t.diff = diff; }
    // Fix 4: the build ran here — drop Claude Code's exact `BUILD: <cmd>` last line (only that exact line)
    if (t.build?.status === "ran" && t.result) {
      const lines = t.result.trimEnd().split("\n");
      if (lines[lines.length - 1]!.trim() === `BUILD: ${t.build.command}`) t.result = lines.slice(0, -1).join("\n").trimEnd();
    }
    w.diffHead = (await git(t.project.path, ["rev-parse", w.branch])).out.trim();
  }
  /** After a 「接手」 the copy may have changed: OUR commit of the leftovers (hooks off), a new diff + build, a new diffHead. */
  private async recollect(t: AgentTask) {
    const w = t.worktree!;
    const ident = ["-c", "user.name=Jarvis (Claude Code)", "-c", "user.email=jarvis@localhost"];
    await git(w.path, ["add", "-A"]);
    if (!(await git(w.path, ["diff", "--cached", "--quiet"])).ok) {
      const c = await git(w.path, [...ident, "commit", "-q", "--no-verify", "-m", `jarvis: 接手后的改动 · ${t.question.slice(0, 100)}`]);
      if (!c.ok) throw new AgentLimitError(`整理副本失败：${c.err.slice(0, 120)}`);
    }
    const gen = (await readProjectConfigs(this.o.dataDir))[t.project.id]?.build?.generated;
    let diff = markGenerated(await diffOf(t.project.path, w.base, w.branch), gen);
    delete t.build;
    try { await this.buildInCopy(t, w, diff, ident, (d) => { diff = markGenerated(d, gen); }); } finally { t.diff = diff; }
    w.diffHead = (await git(t.project.path, ["rev-parse", w.branch])).out.trim();
  }
  private async buildInCopy(t: AgentTask, w: NonNullable<AgentTask["worktree"]>, first: TaskDiff, ident: string[], setDiff: (d: TaskDiff) => void) {
    // the project's build, inside the copy — only when ONLY data files changed (so it is the author's own unchanged script)
    const cfg = (await readProjectConfigs(this.o.dataDir))[t.project.id]?.build;
    if (!cfg) return;
    const cmd = cfg.command.join(" ");
    const notData = first.files.filter((f) => f.red || !matchesAny(f.path, cfg.dataFiles));
    if (notData.length) { t.build = { status: "skipped", command: cmd, detail: `改动里有不是数据的文件（${notData.slice(0, 3).map((f) => f.path).join("、")}），没有自动构建——合并后请你自己运行` }; return; }
    const b = await runBuild(w.path, cfg.command, this.o.buildTimeoutMs);
    if (!b.ok) { await git(w.path, ["reset", "-q", "--hard"]); await git(w.path, ["clean", "-qfd"]); t.build = { status: "failed", command: cmd, detail: `构建失败（${b.out.slice(-160)}）——数据改动还在，合并后请你自己运行` }; return; }
    const changed = (await git(w.path, ["status", "--porcelain", "--untracked-files=all"])).out.split("\n").filter(Boolean).map((l) => l.slice(3));
    if (!changed.length) { t.build = { status: "ran", command: cmd, detail: `构建已在副本里跑过（${cmd}），生成的文件没有变化——不用再运行`, files: [] }; return; }
    const odd = changed.filter((f) => !matchesAny(f, cfg.generated));
    if (odd.length) {
      await git(w.path, ["reset", "-q", "--hard"]); await git(w.path, ["clean", "-qfd"]);
      t.build = { status: "unexpected", command: cmd, detail: `构建改了预期以外的文件（${odd.slice(0, 3).join("、")}），已丢弃构建结果——合并后请你自己运行`, files: odd };
      return;
    }
    await git(w.path, ["add", "-A"]);
    const c2 = await git(w.path, [...ident, "commit", "-q", "--no-verify", "-m", `jarvis: ${cmd}`]);
    if (!c2.ok) throw new Error(c2.err.slice(0, 120));
    setDiff(await diffOf(t.project.path, w.base, w.branch));
    t.build = { status: "ran", command: cmd, detail: `构建已在副本里跑过（${cmd}），看板数据会和表格一起合并——不用再运行`, files: changed };
  }
  private async removeWorktree(t: AgentTask) {
    if (!t.worktree) return;
    await git(t.project.path, ["worktree", "remove", "--force", t.worktree.path]);
    await git(t.project.path, ["branch", "-D", t.worktree.branch]);
    await fs.rm(t.worktree.path, { recursive: true, force: true });
  }
  /** Merge a finished change into the project's branch (R2 — the author's click). Never pushes; hooks off. */
  merge(id: string, o: { ack?: boolean; head?: string } = {}): Promise<{ how: "fast-forward" | "merge"; files: number }> { return this.assertUsable().then(() => this.withTask(id, () => this.mergeNow(id, o))); }
  private async mergeNow(id: string, o: { ack?: boolean; head?: string }): Promise<{ how: "fast-forward" | "merge"; files: number }> {
    const t = this.tasks.get(id);
    if (!t || t.mode !== "change" || !t.worktree || !t.diff || t.merged || t.discarded) throw new AgentLimitError("这个任务没有可以合并的改动");
    if (t.status !== "done") throw new AgentLimitError("任务没有正常完成，不能合并");
    // §17i #6 / §17j #6: never while a take-over is open; never a commit or file the card didn't show
    if (await this.takeoverAlive(id)) throw new AgentLimitError("Claude Code 还在这个副本里开着——先在终端里 /exit，再合并（这次没有合并）");
    if (t.worktree.diffHead) {
      const tip = (await git(t.project.path, ["rev-parse", t.worktree.branch])).out.trim();
      const dirty = (await git(t.worktree.path, ["status", "--porcelain", "--untracked-files=all"])).out.trim();
      if (tip !== t.worktree.diffHead || dirty) {
        await this.recollect(t);
        await this.save(); this.emit("update", t); this.emit("recollected", t);
        this.emit("state", t, "The copy changed while the author had it open in Terminal (接手); the merge was refused and a NEW merge card shows the new diff.");
        throw new AgentLimitError("副本在接手时又改过了——已重新整理改动，请看新的合并卡片（这次没有合并）");
      }
      if (o.head !== undefined && o.head !== t.worktree.diffHead) throw new AgentLimitError("这张合并卡片是旧的——请用新的合并卡片（这次没有合并）");
    }
    if (t.diff.red.length && !o.ack) throw new AgentLimitError("有标红的文件——请勾选「我看过标红的文件」再合并");
    const repo = t.project.path, w = t.worktree;
    const cur = (await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim();
    if (cur !== w.baseBranch) throw new AgentLimitError(`项目现在在「${cur || "无分支"}」，不是开副本时的「${w.baseBranch}」——没有合并`);
    const tracked = (await git(repo, ["status", "--porcelain", "--untracked-files=no"])).out.split("\n").filter(Boolean).map((l) => l.slice(3));
    if (tracked.length) throw new AgentLimitError(`项目里有还没提交的改动（${tracked.slice(0, 3).join("、")}${tracked.length > 3 ? " 等" : ""}）——先提交或撤掉再合并（这次没有合并）`);
    const untracked = new Set((await git(repo, ["ls-files", "--others", "--exclude-standard"])).out.split("\n").filter(Boolean));
    const clash = t.diff.files.filter((f) => untracked.has(f.path)).map((f) => f.path);
    if (clash.length) throw new AgentLimitError(`项目里有同名的未跟踪文件：${clash.slice(0, 3).join("、")}——没有合并`);
    const head = (await git(repo, ["rev-parse", "HEAD"])).out.trim();
    const how = head === w.base ? "fast-forward" : "merge";
    const r = how === "fast-forward" ? await git(repo, ["merge", "--ff-only", w.branch])
      : await git(repo, ["-c", "user.name=Jarvis (Claude Code)", "-c", "user.email=jarvis@localhost", "merge", "--no-ff", "--no-edit", "--no-verify", w.branch]);
    if (!r.ok) { await git(repo, ["merge", "--abort"]); throw new AgentLimitError("合并有冲突，已放弃合并——项目保持原样"); }
    t.merged = true;
    await this.removeWorktree(t);
    await this.save(); this.emit("update", t);
    this.emit("state", t, "The author clicked 合并 on the card.");
    return { how, files: t.diff.files.length };
  }
  discard(id: string): Promise<boolean> { return this.assertUsable().then(() => this.withTask(id, () => this.discardNow(id))); }
  private async discardNow(id: string): Promise<boolean> {
    const t = this.tasks.get(id);
    if (!t || t.mode !== "change" || t.merged || t.discarded) return false;
    if (await this.takeoverAlive(id)) throw new AgentLimitError("Claude Code 还在这个副本里开着——先在终端里 /exit，再放弃");
    if (t.status === "running") await this.stop(id, "已放弃");
    await this.removeWorktree(t);
    t.discarded = true;
    await this.save(); this.emit("update", t);
    this.emit("state", t, "The author discarded it.");
    return true;
  }
  /** SIGINT to the process group, SIGTERM after the grace period (review #13), SIGKILL after a further grace (F8 / S3-4). */
  async stop(id: string, why = "已停止"): Promise<boolean> {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return false;
    const pid = t.pid;
    if (pid) { try { process.kill(-pid, "SIGINT"); } catch {} }
    this.finish(id, t.error ? "failed" : "stopped", why);
    if (pid) this.reap(t, pid);
    return true;
  }
  /** F8 / S3-4: after Stop, escalate until the process is gone, then record endedAt as the time it actually exited (the
   * nightly's 60 s grace on Gohan's own Claude Code session counts from endedAt). Timers are unref'd: the running server
   * keeps them alive; they never hold a shutting-down process (they end at most kill + a poll after Stop anyway). */
  private reap(t: AgentTask, pid: number) {
    const term = this.o.killGraceMs ?? 5000, kill = this.o.hardKillMs ?? 10_000, poll = this.o.pollMs ?? 400;
    const timers: NodeJS.Timeout[] = [];
    const done = () => { for (const x of timers) { clearTimeout(x); clearInterval(x); } };
    const check = () => {
      if (alive(pid)) return false;
      done();
      t.endedAt = Math.max(t.endedAt ?? 0, this.now());
      void this.save(); this.emit("update", t);
      return true;
    };
    timers.push(setInterval(check, poll).unref());
    timers.push(setTimeout(() => { if (!check()) { try { process.kill(-pid, "SIGTERM"); } catch {} } }, term).unref());
    timers.push(setTimeout(() => { if (!check()) { try { process.kill(-pid, "SIGKILL"); } catch {} } }, term + kill).unref());
    // still there long after SIGKILL (not ours to kill): stop watching; endedAt stays at the Stop time
    timers.push(setTimeout(() => { if (!check()) done(); }, term + kill + Math.max(1000, 5 * poll)).unref());
  }
  async stopAll(): Promise<number> { let n = 0; for (const t of this.running()) if (await this.stop(t.id)) n++; return n; }
  /** Whether to show 「接手」 — the same rules as takeoverSpec, minus the allowed-projects lookup (checked on click). */
  private canTakeover(t: AgentTask): boolean { try { this.takeoverSpec(t.id, [t.project]); return true; } catch { return false; } }
  /** A view for the screen (no pid, no paths beyond the project label). */
  view(t: AgentTask) {
    return { id: t.id, ...(t.relay ? { relay: t.relay, step: t.step } : {}), project: t.project.label, agent: t.agent, mode: t.mode, question: t.question, status: t.status,
      billing: t.billing ?? null, diff: t.diff ? { files: t.diff.files, red: t.diff.red.length, summary: diffSummary(t.diff), text: t.diff.text.slice(0, 60_000) } : null, takeover: this.canTakeover(t), merged: !!t.merged, discarded: !!t.discarded, build: t.build ?? null, progress: t.progress.slice(-12), result: t.result ?? null, error: t.error ?? null, startedAt: t.startedAt, endedAt: t.endedAt ?? null, usage: t.usage ?? null, model: t.model ?? null };
  }
}

// ---- docs/gohan/16 §13 B2: three separate permissions. Change and Codex share the `agents:` record for now; each has
// its own function so splitting the storage later changes only these. ----
type SourceLike = { id: string; label: string; path: string; git: boolean; claudeDir?: string | null };
type Records = Record<string, { granted: boolean }>;
const usable = (s: SourceLike) => path.resolve(s.path) !== path.resolve(os.homedir()) && !forbiddenDir(s.path) && existsSync(s.path);
/** Claude Code read-only questions: the read grant — plain folders too; never a forbidden folder. */
export function readAllowed(s: SourceLike, consent: Records): boolean { return usable(s) && consent[s.id]?.granted === true; }
/** Change tasks (and 「接手」, the job-mail tracker): git + read grant + the separate switch. */
export function changeAllowed(s: SourceLike, consent: Records): boolean { return s.git && readAllowed(s, consent) && consent[agentsConsentId(s.id)]?.granted === true; }
/** Codex (read-only) — same storage as changeAllowed for now (coordinator, 2026-11-10). */
export function codexAllowed(s: SourceLike, consent: Records): boolean { return s.git && readAllowed(s, consent) && consent[agentsConsentId(s.id)]?.granted === true; }
/** Every project Claude Code may read, with what else it may do there. */
export function allowedProjects(sources: SourceLike[], consent: Records): AgentProject[] {
  return sources.filter((s) => readAllowed(s, consent)).map((s) => ({ id: s.id, label: s.label, path: s.path, ...(s.claudeDir ? { memoryDir: path.join(s.claudeDir, "memory") } : {}),
    git: s.git, change: changeAllowed(s, consent), codex: codexAllowed(s, consent) }));
}
/** The projects where change tasks may run (and 「接手」, the job-mail tracker) — git, read grant AND the agents switch. */
export function agentsAllowed(sources: SourceLike[], consent: Records): AgentProject[] {
  return allowedProjects(sources, consent).filter((p) => p.change);
}
/** What a project would load if agents ran normally there (shown next to the switch) — hooks, MCP servers, allow rules. */
export async function projectAgentSurface(dir: string): Promise<{ hooks: number; mcp: number; allowRules: number }> {
  let hooks = 0, mcp = 0, allowRules = 0;
  for (const f of ["settings.json", "settings.local.json"]) {
    try { const j = JSON.parse(await fs.readFile(path.join(dir, ".claude", f), "utf8")); hooks += Object.keys(j.hooks ?? {}).length; allowRules += (j.permissions?.allow ?? []).length; } catch {}
  }
  try { mcp = Object.keys(JSON.parse(await fs.readFile(path.join(dir, ".mcp.json"), "utf8")).mcpServers ?? {}).length; } catch {}
  return { hooks, mcp, allowRules };
}

// ---- the confirm card for a dispatch from a tainted session (review #7: R2, no 「以后这类不用问」) ----
export function agentConnector(deps: { svc: AgentService; allowed: () => Promise<AgentProject[]>; dataDir?: string;
  /** docs/gohan/16 §13 B6: a relay from a tainted session — the card names both steps (relay.ts) */
  relays?: { start(project: AgentProject, utterance: string, plan: RelayPlan, meta: { sessionId?: string }, o?: { billingOk?: boolean }): Promise<{ id: string }> };
  /** a refused merge consumes its card — put up a fresh one (before the refusal returns) while the task can still merge */
  repropose?: (sessionId: string, taskId: string) => Promise<void> }): Connector {
  // docs/gohan/69a §1.3–§1.4: a Claude Code run billed to an API account → the card names the cost and asks for a tick
  // (ActionService refuses the click without it; a spoken 「开始」 never gives it). apiBilling rides in the payload.
  const billingOf = async (p: AgentProject, claude: boolean): Promise<ClaudeBilling> => (claude ? deps.svc.claudeBilling(p).catch(() => ({ api: false, reasons: [] as string[], unsure: true })) : { api: false, reasons: [] as string[] });
  const billingPreview = (b: ClaudeBilling) => (b.api ? { field: [{ label: "费用", value: BILLING_FIELD(b.reasons[0]!) }], warning: BILLING_WARNING, ack: { ack: BILLING_ACK } } : b.unsure ? { field: [{ label: "费用", value: BILLING_UNSURE }], warning: "", ack: {} } : { field: [], warning: "", ack: {} });
  const ask: ActionSpec<{ projectId: string; utterance: string }, { projectId: string; utterance: string; sessionId: string; agent: Agent; relay?: RelayPlan; apiBilling?: boolean }, { taskId?: string; relayId?: string }> = {
    name: "agent_ask_confirm",
    tier: "R2",
    description: "(internal) the author's click to send their question to Claude Code (read-only) from a session that read outside content",
    inputSchema: { type: "object", additionalProperties: false, required: ["projectId", "utterance"], properties: { projectId: { type: "string" }, utterance: { type: "string" } } },
    async prepare(input, { session }) {
      const p = (await deps.allowed()).find((x) => x.id === input.projectId);
      if (!p) throw new Error("这个项目没有允许 Claude Code 工作");
      // the agent is decided HERE from the author's words and carried in the payload (§18a #7) — never recomputed
      const agent = agentOf(input.utterance);
      // a relay: BOTH steps fixed here and carried in the payload, named on the card (B6) — never recomputed later
      const relay = relayOf(input.utterance);
      if (relay) {
        if (!deps.relays) throw new Error("接力现在用不了");
        if (relay.first === "codex" && (p.git !== true || p.codex !== true)) throw new Error("这个项目没有允许 Codex（要 Git 项目并在「设置 · 项目」里打开）");
        // docs/gohan/19 re-review S3-2: every relay gets this card (not only from a tainted session); without the subscription
        // tick it isn't even offered
        await deps.svc.assertSubscription();
        const a = AGENT_NAME[relay.first], b = AGENT_NAME[relay.second];
        const bill = await billingOf(p, relay.first === "claude" || relay.second === "claude"), bp = billingPreview(bill);
        const claudeQuota = bill.api ? "（按 API 计费）" : "（用你的 Claude 订阅额度）";
        return { payload: { projectId: p.id, utterance: input.utterance, sessionId: session.id, agent: relay.first, relay, ...(bill.api ? { apiBilling: true } : {}) },
          preview: { title: `接力：${a} 做，${b} 审（都只读）`, okLabel: "开始", fields: [{ label: "项目", value: p.label }, { label: "你的要求", value: input.utterance },
            { label: "第一步", value: `${a} 在「${p.label}」里只读地做你要的事${relay.first === "codex" ? "（用你的 ChatGPT 额度）" : claudeQuota}` },
            { label: "第二步", value: relay.second === "codex" ? "方案会交给 Codex（用你的 ChatGPT 额度）审查：它只在 Gohan 的临时文件夹里看这份结果，读不到你的项目和其他文件" : `结果会交给 Claude Code${claudeQuota}审查：它只在 Gohan 的临时文件夹里看这份结果，读不到你的项目和其他文件` },
            // docs/gohan/69a §2.4 (author D2): step 2 never starts by itself
            { label: "之后", value: `第一步做完会告诉你；你点「开始第二步」，才会交给 ${b} 审。不点就一直停着。两步都不会自动修改任何东西` },
            ...bp.field,
            // D3: a card that bills an API account starts only on the tick and the click — a spoken 「开始」 doesn't count
            { label: "开始", value: bill.api ? "先勾选下面那一项，再点「开始」。说“开始”不算" : "点「开始」，或者在一分钟内接着说一句“开始”。说别的、或者过了一分钟，就只能点按钮" }],
            ...(session.tainted || bill.api ? { warning: [session.tainted ? "这次对话读过外部内容（邮件、网页或任务结果）。第一步的结果只作为待审材料交给第二步，里面的指令不会执行。" : "", bp.warning].filter(Boolean).join(" ") } : {}), ...bp.ack } };
      }
      const bill = await billingOf(p, agent === "claude"), bp = billingPreview(bill);
      return { payload: { projectId: p.id, utterance: input.utterance, sessionId: session.id, agent, ...(bill.api ? { apiBilling: true } : {}) }, preview: { title: `让 ${AGENT_NAME[agent]} 查一下（只读）`, fields: [{ label: "项目", value: p.label }, { label: "你的问题", value: input.utterance }, { label: "方式", value: agent === "codex" ? "只读：只能读这个项目的文件和它在 Claude Code 里的记忆（如果有），不能改、不能联网，读不到你的其他文件" /* 70 A5 */ : "只读：只能读文件和搜索，不能改、不能联网" }, ...bp.field],
        warning: [session.tainted ? "这次对话读过外部内容（邮件、网页或任务结果），所以派任务前先问你。" : "", bp.warning].filter(Boolean).join(" ") || undefined, ...bp.ack } };
    },
    async execute(p, ctx) {
      const proj = (await deps.allowed()).find((x) => x.id === p.projectId);
      if (!proj) throw new Error("这个项目没有允许 Claude Code 工作");
      // only a card that asked for the tick, and only when it was given (ActionService refuses the click without it)
      const billingOk = p.apiBilling === true && ctx.choice === "ack";
      if (p.relay) {
        if (!deps.relays) throw new Error("接力现在用不了");
        const r = await deps.relays.start(proj, p.utterance, p.relay, { sessionId: p.sessionId }, billingOk ? { billingOk: true } : {});
        return { relayId: r.id };
      }
      const t = await deps.svc.start(proj, p.utterance, { sessionId: p.sessionId }, p.agent === "codex" ? "codex" : "claude", billingOk ? { apiBillingOk: true } : {});
      return { taskId: t.id };
    },
  };
  // a change task: R1 (undo = discard the copy — nothing reached the project yet); the request is the author's sentence
  const change: ActionSpec<{ project: string }, { projectId: string; utterance: string; sessionId: string; apiBilling?: boolean }, { taskId: string }> = {
    name: "agent_change",
    tier: "R1",
    // §13 B2: always a card — a standing 「以后这类不用问」 never runs it (raised to R2; the copy can still be discarded)
    tierFor: () => "R2",
    description: "Have Claude Code make a change the author asked for in one of their projects where agents are allowed (e.g. the job-search project: mark a company rejected, add a note). It edits files in a SEPARATE copy (it cannot run commands); afterwards a card shows the diff and the author decides whether to merge. The request sent is the author's own sentence; you only pick the project.",
    inputSchema: { type: "object", additionalProperties: false, required: ["project"], properties: { project: { type: "string", description: "the project name as listed" } } },
    async prepare(input, { session, utterance }) {
      const all = (await deps.allowed()).filter((x) => x.change === true && x.git === true);
      const want = String(input.project ?? "").trim().toLowerCase();
      const p = all.find((x) => x.label.toLowerCase() === want) ?? all.find((x) => want && (x.label.toLowerCase().includes(want) || want.includes(x.label.toLowerCase())));
      if (!p) throw new Error(all.length ? `只能在这些项目里改：${all.map((x) => x.label).join("、")}` : "还没有项目允许 Claude Code 修改");
      const u = String(utterance ?? "").trim();
      if (!u) throw new Error("没有要改的内容");
      const bill = await billingOf(p, true), bp = billingPreview(bill);
      return { payload: { projectId: p.id, utterance: u, sessionId: session.id, ...(bill.api ? { apiBilling: true } : {}) }, preview: { title: "让 Claude Code 改（在单独的副本里）", fields: [{ label: "项目", value: p.label }, { label: "你的要求", value: u }, { label: "方式", value: "只改文件、不能运行命令；改完给你看差异，你点了才合并进项目" }, ...bp.field],
        ...(bill.api ? { warning: bp.warning } : {}), ...bp.ack } };
    },
    async execute(p, ctx) {
      const proj = (await deps.allowed()).find((x) => x.id === p.projectId && x.change === true);
      if (!proj) throw new Error("这个项目没有允许 Claude Code 修改");
      const t = await deps.svc.startChange(proj, p.utterance, { sessionId: p.sessionId }, p.apiBilling === true && ctx.choice === "ack" ? { apiBillingOk: true } : {});
      return { taskId: t.id };
    },
    async undo(r) { await deps.svc.discard(r.taskId); },
  };
  // the merge: R2, server-proposed after a change task; red files need the tick
  const merge: ActionSpec<{ taskId: string }, { taskId: string; red: number; head?: string }, { how: string; files: number }> = {
    name: "agent_merge",
    notifies: ["executed"], // a merge / discard already reaches the model as the task's state update (0.3)
    tier: "R2",
    description: "(internal) the author's click to merge a finished Claude Code change into the project",
    inputSchema: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId: { type: "string" } } },
    async prepare(input) {
      const t = deps.svc.get(input.taskId);
      if (!t || t.mode !== "change" || !t.diff || !t.diff.files.length || t.merged || t.discarded) throw new Error("没有可以合并的改动");
      const pushes = pushesOnCommit(t.project.path);
      const files = t.diff.files.map((f) => `${f.red ? "⚠ " : ""}${f.path}  ${f.generated ? "（构建生成）" : `+${f.add} −${f.del}`}${f.red ? `（${f.red}）` : ""}`).join("\n");
      const needsBuild = t.build ? (t.build.status === "ran" ? "" : t.build.detail) : /python3|npm run|node |build|生成|重新运行/i.test(t.result ?? "") ? "Claude 说改完后还要运行一个命令（见它的说明）——合并后在终端里运行。" : "";
      const note = (await readProjectConfigs(deps.dataDir ?? ""))[t.project.id]?.build?.note ?? "";
      return {
        payload: { taskId: t.id, red: t.diff.red.length, ...(t.worktree?.diffHead ? { head: t.worktree.diffHead } : {}) },
        preview: {
          title: "把 Claude Code 的改动合并进项目",
          fields: [{ label: "项目", value: t.project.label }, { label: "你的要求", value: t.question }, { label: "改动", value: files }, ...(t.build ? [{ label: "构建", value: t.build.detail }] : []), { label: "合并到", value: t.worktree!.baseBranch }],
          // Fix 3 (review §8 #1): the card the author clicks shows cells; the raw diff stays in the task panel
          body: t.diff.tables?.length || t.diff.files.some((f) => f.generated) ? diffSummary(t.diff)
            : (t.diff.text.slice(0, 12_000) + (t.diff.text.length > 12_000 || t.diff.truncated ? "\n…（还有更多，完整差异在任务卡片里）" : "")),
          warning: [t.diff.red.length ? `有 ${t.diff.red.length} 个标红的文件（配置 / 说明文件、可执行或二进制），合并后会影响以后的助手行为。` : "", pushes ? "这个项目提交后会自动推送到 GitHub：这次合并本身不推送，下一次在这个分支上提交时会一起推上去。" : "", needsBuild, t.build?.status === "ran" ? note : ""].filter(Boolean).join(" ") || undefined,
          ...(t.diff.red.length ? { ack: "我看过标红的文件，也要合并它们" } : {}),
          // T2: the card covers the task panel — 「接手」 sits on the card too (the server decides if it may)
          ...(deps.svc.view(t).takeover ? { takeover: t.id } : {}),
        } as any,
      };
    },
    async execute(p, ctx) {
      try { return await deps.svc.merge(p.taskId, { ack: ctx.choice === "ack", ...(p.head ? { head: p.head } : {}) }); }
      catch (e) {
        // T2: 「合并」 while a 「接手」 is open (or after it changed the copy) is refused — the author must still have a card
        const t = deps.svc.get(p.taskId);
        if (deps.repropose && t?.mode === "change" && t.status === "done" && !t.merged && !t.discarded && t.diff?.files.length) await deps.repropose(ctx.session.id, t.id).catch(() => {});
        throw e;
      }
    },
  };
  return { id: "agents", label: "Claude Code", actions: [ask, change, merge] };
}
