import { execFile } from "node:child_process";
import { agentEnv, claudeEnv } from "./agents";
import { bootEnv } from "./env";
import { codexGate } from "./codex";
import { readStatus } from "./codexProbe";
import { findClaude } from "./takeover";

// docs/gohan/16 A9: whether the local Claude Code / Codex CLIs can be used, in words for someone who doesn't use a terminal.
// Read-only checks. The desktop apps ship their own programs that Gohan does not drive.

export type AgentState = "ready" | "missing" | "login" | "unverified" | "off";
export interface AgentConnection { id: "claude" | "codex"; label: string; state: AgentState; message: string;
  /** Codex only (docs/gohan/40 §3): the 「重新验证」 button is offered, and whether a check is running */
  reverify?: { offered: boolean; running: boolean } }

interface Deps {
  enabled: boolean;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  findClaude?: () => Promise<string | null>;
  claudeLoggedIn?: (bin: string) => Promise<boolean>;
  codex?: () => Promise<unknown>;
  /** where the Codex binary is (tests: a fake) */
  find?: () => Promise<string | null>;
  /** a 「重新验证」 check is running */
  probe?: boolean;
  /** docs/gohan/69a §1.1: the environment Gohan was started with (default env.ts bootEnv) — `claude auth status` sees what a run sees */
  boot?: Record<string, string | undefined>;
}

const HELP = "请联系帮你安装的人。";
const OFF = "这份测试副本不使用。";

export function claudeLoggedIn(bin: string, env: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => execFile(bin, ["auth", "status", "--json"], { env, timeout: 10_000, maxBuffer: 256 * 1024 }, (_e, out) => {
    try { resolve(JSON.parse(String(out)).loggedIn === true); } catch { resolve(false); } // a logged-out CLI can exit non-zero and still print the JSON
  }));
}

async function claudeRow(d: Deps): Promise<AgentConnection> {
  const row = (state: AgentState, message: string): AgentConnection => ({ id: "claude", label: "Claude Code", state, message });
  if (!d.enabled) return row("off", OFF);
  const bin = await (d.findClaude ?? findClaude)();
  if (!bin) return row("missing", `这台 Mac 还没有命令行版 Claude Code（可选），桌面 App 不能直接给 Gohan 用。${HELP}`);
  const ok = await (d.claudeLoggedIn ?? ((b) => claudeLoggedIn(b, claudeEnv(d.env, d.boot ?? bootEnv()))))(bin);
  if (!ok) return row("login", `命令行版 Claude Code 还没有登录。${HELP}`);
  return row("ready", "可以使用。到设置里打开允许工作的项目。目前只支持 Git 项目。");
}

async function codexRow(d: Deps): Promise<AgentConnection> {
  const row = (state: AgentState, message: string): AgentConnection => ({ id: "codex", label: "Codex", state, message,
    ...(state === "ready" || state === "unverified" ? { reverify: { offered: true, running: !!d.probe } } : {}) });
  if (!d.enabled) return row("off", OFF);
  if (d.probe) return row("unverified", "正在验证 Codex，验证期间不派新的 Codex 任务。");
  try {
    await (d.codex ?? (() => codexGate({ dataDir: d.dataDir, env: agentEnv(d.env), ...(d.find ? { find: d.find } : {}) })))();
    return row("ready", "可以只读提问，说“让 Codex 查一下”时使用。目前只支持 Git 项目。");
  } catch (e) {
    const text = String((e as Error)?.message ?? e);
    if (/没有找到/.test(text)) return row("missing", `这台 Mac 还没有命令行版 Codex（可选）。${HELP}`);
    if (/没有用 ChatGPT/.test(text)) return row("login", `命令行版 Codex 还没有用 ChatGPT 登录。${HELP}`);
    // docs/gohan/40: the gate's own plain reason (without its pointer back to this page), and the button below
    const last = await readStatus(d.dataDir).catch(() => null);
    const why = last?.state === "failed" && /还没有验证过/.test(text) ? "上次验证没通过，Codex 暂时不能用" : text.split("——")[0]!.trim();
    return row("unverified", `${why || "Codex 需要做一次安全验证"}。点「重新验证」，Gohan 会用你的 ChatGPT 订阅跑两次简短测试。`);
  }
}

export async function agentConnections(d: Deps): Promise<AgentConnection[]> {
  return Promise.all([claudeRow(d), codexRow(d)]);
}
