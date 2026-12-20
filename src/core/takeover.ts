import { promises as fs, constants as FS } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBillingEnv, type AgentService, type AgentProject } from "./agents";
import { TermRefused, TermUnavailable, type TermService, type TermRow } from "./term";

// PLAN_AGENTS §17i + §17j — 「接手」: a finished Claude Code task resumed interactively by the author, in `jv-<task>`
// on our tmux socket (term.ts), opened in Terminal. The author's click only — no model tool.
//   Probes (research/term-t2-probe-2026-10-31.md): deny rules need `//` to be absolute; read-only commands never ask,
//   so the sandbox's denyRead/denyWrite are the real wall; a worktree loads the MAIN checkout's settings.local.json;
//   `forceLoginMethod` in --settings is ignored (not used).

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Secrets a resumed conversation (it read untrusted text) must not reach — beside the app's own data folder. */
export const SECRET_DIRS = [".ssh", ".codex", ".aws", ".gnupg", ".config/gh", ".netrc", ".claude.json", "Library/Keychains"];
/** Claude Code's managed settings on macOS — the only settings file a --restricted task reads (69b §7) */
export const MANAGED_SETTINGS = "/Library/Application Support/ClaudeCode/managed-settings.json";
/** docs/gohan/69a §1.5: the settings bill an API account and the user hasn't ticked it for this 「接手」 — the page asks */
export class TermNeedsBilling extends Error { constructor(readonly reasons: string[]) { super("Claude Code 的设置会按 API 计费——勾选确认后再接手"); } }

/** The --settings for a take-over. Lists merge across scopes (we can only ADD); single values are ours. */
export function takeoverSettings(o: { dataDir: string; home: string; mode: "read" | "change"; project: string }): string {
  const guarded = [o.dataDir, ...SECRET_DIRS.map((d) => path.join(o.home, d))];
  const abs = (p: string) => `/${p}`; // `//abs/path` — one `/` would anchor at the cwd (probe §4)
  const deny = guarded.flatMap((p) => [`Read(${abs(p)}/**)`, `Edit(${abs(p)}/**)`]);
  // a 改动 take-over is confined to its copy: the main project (and its .git) is off limits, no escape from the sandbox
  if (o.mode === "change") deny.push(`Edit(${abs(o.project)}/**)`, `Read(${abs(o.project)}/.git/**)`, `Edit(${abs(o.project)}/.git/**)`);
  return JSON.stringify({
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable", deny },
    sandbox: {
      enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false,
      ...(o.mode === "change" ? { allowUnsandboxedCommands: false } : {}),
      filesystem: { denyRead: guarded, denyWrite: o.mode === "change" ? [...guarded, o.project] : guarded },
    },
  });
}

/** The settings files Claude Code would merge for this cwd — incl. the main checkout's local file for a copy (probe §4). */
export function settingsFiles(o: { home: string; cwd: string; main: string; managed?: string }): string[] {
  const proj = (d: string) => [path.join(d, ".claude", "settings.json"), path.join(d, ".claude", "settings.local.json")];
  return [...new Set([path.join(o.home, ".claude", "settings.json"), ...proj(o.cwd), ...proj(o.main), o.managed ?? MANAGED_SETTINGS])];
}
const inside = (a: string, b: string) => { const r = path.relative(b, a); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
const overlaps = (p: string, guarded: string[]) => { const x = path.resolve(p.replace(/^\/\//, "/")); return guarded.some((g) => inside(x, g) || inside(g, x)); };

/** Two kinds (docs/gohan/69a §1.5): `bypass` — entries our flags can't take away (§17j #4), always a refusal; `billing` —
 * API-key billing (§17j #7 as revised by the author 2026-12-24: asked first, not refused). Unreadable = absent. */
export async function scanSettings(files: string[], guarded: string[]): Promise<{ bypass: string[]; billing: { file: string; key: string }[] }> {
  const why: string[] = [];
  const billing: { file: string; key: string }[] = [];
  for (const f of files) {
    let j: any;
    try { j = JSON.parse(await fs.readFile(f, "utf8")); } catch { continue; }
    if (!j || typeof j !== "object") continue;
    const at = (k: string) => why.push(`${f.replace(os.homedir(), "~")}：${k}`);
    if (j.apiKeyHelper != null) billing.push({ file: f, key: "apiKeyHelper" });
    // the same names as the environment check (agents.ts BILLING_ENV_NAMES — narrowed 2026-12-24, 69b §7)
    for (const k of Object.keys(j.env ?? {})) if (isBillingEnv(k)) billing.push({ file: f, key: `env.${k}` });
    const sb = j.sandbox ?? {};
    if ((sb.excludedCommands ?? []).length) at("sandbox.excludedCommands");
    if ((sb.network?.allowUnixSockets ?? []).length || sb.network?.allowAllUnixSockets) at("sandbox.network.allowUnixSockets");
    for (const k of ["allowWrite", "allowRead"]) if ((sb.filesystem?.[k] ?? []).some((p: unknown) => typeof p === "string" && overlaps(p, guarded))) at(`sandbox.filesystem.${k}`);
    if ((j.permissions?.additionalDirectories ?? []).some((p: unknown) => typeof p === "string" && overlaps(p, guarded))) at("permissions.additionalDirectories");
  }
  return { bypass: why, billing };
}

/** An absolute, regular-file `claude` — the stable link, never the shell's PATH or an alias (like findTmux). */
export async function findClaude(candidates = [path.join(os.homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]): Promise<string | null> {
  for (const c of candidates) { try { const st = await fs.stat(c); if (st.isFile()) { await fs.access(c, FS.X_OK); return c; } } catch {} }
  return null;
}

export interface TakeoverDeps {
  agents: AgentService; term: TermService; dataDir: string;
  /** the agents-allowed projects, now (a project switched off since the task → no take-over) */
  allowed: () => Promise<AgentProject[]>;
  home?: string; claude?: string | null; managed?: string;
}
/** The whole 「接手」, under the task's lock (merge / discard / undo wait for it — §17j #5). `billingOk`: the user ticked
 * 「按 API 计费接手」 for THIS click (69a §1.5) — never remembered. */
export function takeOver(d: TakeoverDeps, taskId: string, o: { billingOk?: boolean } = {}): Promise<TermRow> {
  return d.agents.withTask(taskId, async () => {
    const home = d.home ?? os.homedir();
    const spec = d.agents.takeoverSpec(taskId, await d.allowed());
    const claude = d.claude === undefined ? await findClaude() : d.claude;
    if (!claude) throw new TermUnavailable("没有找到 claude（~/.local/bin/claude）——不能接手");
    const cwd = await fs.realpath(spec.cwd).catch(() => null);
    if (!cwd || !(await fs.stat(cwd)).isDirectory()) throw new TermRefused(spec.mode === "change" ? "副本不在了" : "项目文件夹不在了");
    const dataDir = await fs.realpath(d.dataDir).catch(() => path.resolve(d.dataDir));
    const main = await fs.realpath(spec.project.path).catch(() => path.resolve(spec.project.path));
    if (inside(dataDir, cwd) || inside(dataDir, main)) throw new TermRefused("这个项目里有助理自己的数据——不能在这里接手");
    const guarded = [dataDir, ...SECRET_DIRS.map((x) => path.join(home, x))];
    const scan = await scanSettings(settingsFiles({ home, cwd, main, ...(d.managed ? { managed: d.managed } : {}) }), guarded);
    const why = scan.bypass;
    if (why.length) throw new TermRefused(`Claude Code 的设置里有会绕开保护的条目（${why.slice(0, 3).join("；")}）——没有接手`);
    // the tmux environment stays clean (§17f #3): only the settings files can bill here
    if (scan.billing.length && o.billingOk !== true) throw new TermNeedsBilling(scan.billing.slice(0, 3).map((b) => `Claude Code 的设置（${b.file.replace(home, "~")}）里配置了 ${b.key}`));
    return d.term.takeover({ task: taskId, cwd, claude, session: spec.session, project: spec.project.label, label: `Claude · ${spec.question.slice(0, 24)}${spec.question.length > 24 ? "…" : ""}`,
      settings: takeoverSettings({ dataDir, home, mode: spec.mode, project: main }) });
  });
}
