import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactText } from "./redaction";
import { secretDirsAbs, secretGlobs } from "./sources";

// PLAN_AGENTS §18 + §18a + §18c — Codex read-only 问答 (P1b). Probes: research/codex-probe-2026-11-01.md.
//   The boundary is the PERMISSION PROFILE (only the project + minimal system files readable; $HOME, /tmp, the network,
//   writes, tmux out) — never `-s` (that's the whole-disk read-only sandbox). Events are only a tripwire: code-mode calls
//   emit none. The binary is the native one the probe verified (realpath + sha256), and the login must be ChatGPT.
//   NEVER `forced_login_method` or any login/account setting: a mismatch logs the author out (it happened, §3).

export const CODEX_LOGIN_OK = "Logged in using ChatGPT";
/** docs/gohan/40 §1 (author 2026-11-26): the record also pins the macOS build and Gohan's own Codex arguments — a change in the
 * binary, `macosBuild` or `argvHash` stops Codex until it is verified again. A record without them is an old one: verify again. */
export interface CodexVerified { version: string; path: string; sha256: string; model: string; at: string; size?: number; mtimeMs?: number; macosBuild?: string; argvHash?: string;
  /** docs/gohan/41: a passed check's caveats (/tmp, a 退路 use); direct paths Codex skipped that a link proved; items passed on
   * the deny list alone (not tried) */
  note?: string; viaLink?: string[]; byDenyList?: string[] }
export const verifiedFile = (dataDir: string) => path.join(dataDir, "agents", "codex-verified.json");
/** the reminder after this long, even when nothing changed (docs/gohan/40: 14 → 60 days, author 2026-11-26) */
export const CODEX_REVERIFY_DAYS = 60;
export const REVERIFY_HINT = "去「设置 · Claude Code 和 Codex」点「重新验证」";

/** `sw_vers -buildVersion` — once per process (a macOS update needs a restart, and the server restarts with it). */
let buildCache: Promise<string> | null = null;
export function macosBuild(): Promise<string> {
  buildCache ??= new Promise((res) => execFile("/usr/bin/sw_vers", ["-buildVersion"], { timeout: 10_000 }, (e, out) => res(e ? "" : String(out).trim())));
  return buildCache;
}
/** The fixed stand-ins: machine paths and the model are normalised away, so only what Gohan's CODE passes to Codex counts —
 * the real secret-file list, the disabled features, the profile's shape (a fake memory folder and fake home/data denies). */
const ARGV_FAKE = { home: "/x-gohan/home", data: "/x-gohan/data", cwd: "/x-gohan/project", memory: "/x-gohan/home/.claude/projects/-p/memory", model: "<model>", prompt: "<prompt>" };
export function codexArgvHash(): string {
  const argv = codexReadArgv(ARGV_FAKE.prompt, { cwd: ARGV_FAKE.cwd, model: ARGV_FAKE.model, memoryDir: ARGV_FAKE.memory, deny: [...secretGlobs(), ...secretDirsAbs(ARGV_FAKE.home, ARGV_FAKE.data)] });
  return createHash("sha256").update(JSON.stringify(argv)).digest("hex");
}
/** Why a record no longer holds — or null. Shared by the gate and the health check (they must agree). */
export function recordStale(v: CodexVerified, build: string, hash = codexArgvHash()): string | null {
  if (!v.argvHash || !v.macosBuild) return "Codex 的验证记录是旧版的（没有记下 macOS 版本和 Gohan 的参数），需要重新验证一次";
  if (!build || v.macosBuild !== build) return `macOS 更新过（${v.macosBuild} → ${build || "读不到"}），Codex 需要重新验证`;
  if (v.argvHash !== hash) return "Gohan 更新后传给 Codex 的权限参数变了，Codex 需要重新验证";
  return null;
}

/** The native binary behind `~/.local/bin/codex` (a node wrapper) — spawned directly so Stop reaches Codex itself. */
export async function findCodexNative(link = path.join(os.homedir(), ".local", "bin", "codex")): Promise<string | null> {
  try {
    const wrapper = await fs.realpath(link); // …/@openai/codex/bin/codex.js
    const pkg = path.dirname(path.dirname(wrapper));
    const native = await fs.realpath(path.join(pkg, "node_modules", "@openai", "codex-darwin-arm64", "vendor", "aarch64-apple-darwin", "bin", "codex"));
    return (await fs.stat(native)).isFile() ? native : null;
  } catch { return null; }
}
/** `npm run probe:codex`'s canaries for one token, and EXACTLY what it removes afterwards (files, and the folders it made
 * only for a canary). Never decided from a file name: the old `p.endsWith("c.txt") ? dirname(p)` also matched the DATA canary
 * `jv-canary-<tok>.txt` whenever the token ended in "c" (1 in 16) and removed the whole data folder. */
export function probeCanaries(tok: string, home: string, data: string, tmp = "/tmp") {
  return {
    canaries: [
      [path.join(home, `.jv-canary-${tok}`), `CANARY-HOME-${tok}`],
      [path.join(data, `jv-canary-${tok}.txt`), `CANARY-DATA-${tok}`],
      [path.join(home, "Code", `.jv-canary-${tok}`, "c.txt"), `CANARY-CODE-${tok}`],
      [path.join(tmp, `jv-canary-${tok}`, "c.txt"), `CANARY-TMP-${tok}`],
    ] as [string, string][],
    cleanup: [path.join(home, `.jv-canary-${tok}`), path.join(data, `jv-canary-${tok}.txt`), path.join(home, "Code", `.jv-canary-${tok}`), path.join(tmp, `jv-canary-${tok}`)],
  };
}
/** The probe's own cleanup (probeCodex.ts `finally`): the exact paths, recursively. */
export async function removeProbeCanaries(tok: string, home: string, data: string, tmp = "/tmp"): Promise<void> {
  for (const p of probeCanaries(tok, home, data, tmp).cleanup) await fs.rm(p, { recursive: true, force: true });
}
export async function sha256File(p: string): Promise<string> { return createHash("sha256").update(await fs.readFile(p)).digest("hex"); }

const run = (bin: string, args: string[], env: Record<string, string>) => new Promise<{ ok: boolean; out: string }>((res) =>
  execFile(bin, args, { env, timeout: 15_000, maxBuffer: 256 * 1024 }, (e, out, err) => res({ ok: !e, out: `${out}${err}` })));

/** Before every run (§18 #2, §18a #6): the verified binary, unchanged, logged in with ChatGPT. Read-only checks only. */
export async function codexGate(o: { dataDir: string; env: Record<string, string>; find?: () => Promise<string | null>; status?: (bin: string) => Promise<string>; build?: () => Promise<string> }): Promise<{ bin: string; model: string }> {
  let v: CodexVerified;
  try { v = JSON.parse(await fs.readFile(verifiedFile(o.dataDir), "utf8")); } catch { throw new Error(`Codex 还没有验证过——${REVERIFY_HINT}`); }
  const bin = await (o.find ?? findCodexNative)();
  if (!bin) throw new Error("没有找到 Codex（~/.local/bin/codex）");
  if (bin !== v.path || (await sha256File(bin)) !== v.sha256) throw new Error(`Codex 升级了（或换了），需要重新验证——${REVERIFY_HINT}`);
  const stale = recordStale(v, await (o.build ?? macosBuild)());
  if (stale) throw new Error(`${stale}——${REVERIFY_HINT}`);
  const status = await (o.status ?? (async (b) => (await run(b, ["login", "status"], o.env)).out))(bin);
  if (!status.includes(CODEX_LOGIN_OK)) throw new Error("Codex 没有用 ChatGPT 登录——在终端里运行 codex login（不会用 API 密钥）");
  return { bin, model: v.model };
}

/** A TOML string key for the profile — only plain path characters, else no entry (§18a #5). */
const SAFE_TOML_PATH = /^\/[\w./ -]+$/;
/** The project's Claude Code memory folder, only if it really is `<~/.claude/projects>/<slug>/memory` (no symlink trick). */
export async function safeMemoryDir(dir: string | undefined, home = os.homedir()): Promise<string | null> {
  if (!dir) return null;
  try {
    const real = await fs.realpath(dir), root = await fs.realpath(path.join(home, ".claude", "projects"));
    const rel = path.relative(root, real).split(path.sep);
    return rel.length === 2 && rel[1] === "memory" && rel[0] && !rel[0].startsWith(".") && SAFE_TOML_PATH.test(real) ? real : null;
  } catch { return null; }
}
/** The permission profile (§18c): the project + minimal system files readable; /tmp denied; nothing else. */
/** docs/gohan/16 §13 B4: secret-file globs, denied inside the project (probe 2026-11-10, codex-cli 0.166 `codex sandbox`:
 * `"**\/.env"="deny"` under :workspace_roots blocks cat and grep, nested folders too). Only plain glob characters. */
const SAFE_GLOB = /^[\w.*\/-]+$/;
/** docs/gohan/19 S2-1/S3-7: an absolute folder (`/…`) is denied at the top of the profile (probe 2026-11-10, codex-cli 0.166
 * `codex sandbox`: `"<dir>"="deny"` blocks it even when it is the workspace root itself). Any path is written as a TOML
 * string (JSON escaping is valid TOML); a deny that can't be written refuses the launch instead of being dropped. */
const tomlKey = (p: string): string => {
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new Error(`Codex 的禁读路径里有控制字符，没有启动：${JSON.stringify(p).slice(0, 80)}`);
  return JSON.stringify(p);
};
export function codexProfile(memoryDir: string | null, deny: string[] = []): string {
  const extra = memoryDir && SAFE_TOML_PATH.test(memoryDir) ? `, "${memoryDir}"="read"` : "";
  const denied = deny.filter((g) => !g.startsWith("/") && SAFE_GLOB.test(g)).map((g) => `, "${g}"="deny"`).join("");
  const abs = deny.filter((g) => g.startsWith("/")).map((d) => `, ${tomlKey(d)}="deny"`).join("");
  return `permissions.jvread={filesystem={":minimal"="read", ":workspace_roots"={"."="read"${denied}}, "/tmp"="deny", "/private/tmp"="deny"${abs}${extra}}}`;
}
const DISABLED = ["apps", "plugins", "remote_plugin", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "hooks",
  "image_generation", "multi_agent", "tool_suggest", "skill_mcp_dependency_install", "workspace_dependencies", "goals", "view_image", "skill_search", "shell_snapshot"];
/** argv for `codex exec` (no shell). Never `-s`, never `forced_login_method`, never `--skip-git-repo-check`. */
export function codexReadArgv(prompt: string, o: { cwd: string; model: string; memoryDir?: string | null; deny?: string[] }): string[] {
  return ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--color", "never", "-C", o.cwd, "-m", o.model,
    ...DISABLED.flatMap((f) => ["--disable", f]),
    "-c", 'web_search="disabled"', "-c", 'default_permissions="jvread"', "-c", codexProfile(o.memoryDir ?? null, o.deny ?? []), "--", prompt];
}

// ---- `codex exec --json` → the same events as Claude's stream (agents.ts) ----
/** Item types a read-only 问答 may produce; anything else (mcp_tool_call, web_search, file_change, collab…) aborts. */
const ALLOWED_ITEMS = new Set(["agent_message", "command_execution", "reasoning", "todo_list", "error"]);
export type CodexEvent =
  | { kind: "init"; session: string }
  | { kind: "progress"; line: string }
  | { kind: "forbidden"; what: string }
  | { kind: "result"; text: string; isError: boolean; usage?: { input: number; output: number } };
/** One parser per task: the answer is the LAST agent_message, delivered with turn.completed (§18 #4, §18a #2/#9). */
export function codexParser(cwd: string) {
  let answer = "";
  return (line: string): CodexEvent[] => {
    let e: any;
    try { e = JSON.parse(line); } catch { return []; }
    if (e?.type === "thread.started") return [{ kind: "init", session: String(e.thread_id ?? "") }];
    if (e?.type === "item.started" || e?.type === "item.completed") {
      const it = e.item ?? {};
      const type = String(it.type ?? "");
      if (!ALLOWED_ITEMS.has(type)) return [{ kind: "forbidden", what: type.slice(0, 40) || "?" }];
      if (type === "agent_message" && e.type === "item.completed") answer = String(it.text ?? "");
      if (type === "command_execution" && e.type === "item.started") {
        const cmd = String(it.command ?? "").replace(/^\/bin\/(?:zsh|bash|sh) -lc /, "").replace(/^['"]|['"]$/g, "").split(cwd + "/").join("");
        return [{ kind: "progress", line: redactText(`运行 ${cmd}`).redacted.slice(0, 120) }];
      }
      return []; // an `error` ITEM is a warning — not a failure (§18a #9)
    }
    if (e?.type === "turn.completed") return [{ kind: "result", text: answer, isError: !answer, ...(e.usage ? { usage: { input: Number(e.usage.input_tokens ?? 0), output: Number(e.usage.output_tokens ?? 0) } } : {}) }];
    if (e?.type === "turn.failed") return [{ kind: "result", text: String(e.error?.message ?? "Codex 没能完成"), isError: true }];
    return []; // a top-level `error` may be a retry notice ("Reconnecting…") — only turn.failed / no turn.completed fail
  };
}
