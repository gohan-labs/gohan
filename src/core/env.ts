import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Load .env (gitignored) from the project root if present. Node 20.12+/22+ has
// process.loadEnvFile; fall back to a tiny synchronous parser otherwise.
let loaded = false;
/** docs/gohan/69a §1.1 (author D1, 2026-12-24): the environment Gohan was STARTED with — before `.env` and the Keychain fill
 * anything in. Only what was already here may reach Claude Code (agents.ts claudeEnv); Gohan's own keys never do. */
let boot: Record<string, string> | null = null;
/** A copy of the non-empty variables Gohan was started with (empty until loadEnv ran: then nothing is passed on). */
export function bootEnv(): Record<string, string> { return { ...(boot ?? {}) }; }

/**
 * Whether this run may read the project's `.env`. A data copy (SP_DATA_DIR) is an isolated run — UI tests, previews,
 * the deploy check — and must not pick up the author's keys from the checkout it happens to start in: dropping a key
 * from the environment is not enough, because the parser below fills unset AND empty variables. A data copy that is
 * meant to use the real services (a paid simulation) says so with SP_DOTENV=1. Pure and exported for testing.
 */
export function dotenvAllowed(env: Record<string, string | undefined>): boolean {
  return !env.SP_DATA_DIR || env.SP_DOTENV === "1";
}

export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  boot = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
  if (!dotenvAllowed(process.env)) return;
  const envPath = path.join(projectRoot(), ".env");
  if (!existsSync(envPath)) return;

  // Best-effort native loader (Node 20.12+/22+). NOTE: in some runtimes (observed
  // under Node 25 + tsx) process.loadEnvFile() returns without throwing yet
  // populates nothing — so we never trust it to be sufficient and ALWAYS run the
  // manual parser below. The manual parser only fills vars that are still unset,
  // so a real environment value (or a successful native load) is never clobbered.
  const anyProc = process as unknown as { loadEnvFile?: (p: string) => void };
  if (typeof anyProc.loadEnvFile === "function") {
    try {
      anyProc.loadEnvFile(envPath);
    } catch {
      /* ignore — manual parse below is the source of truth */
    }
  }
  mergeEnv(readFileSync(envPath, "utf8"), process.env);
}

/**
 * Apply KEY=VALUE lines from .env content into `env`, only filling vars that are
 * currently UNSET or EMPTY. Pure and exported for testing.
 *
 * Empty-as-unset is deliberate: an exported `ANTHROPIC_API_KEY=""` in the shell
 * must NOT shadow the real value in .env (regression — see env.test.ts). A
 * non-empty real environment value still wins over .env.
 */
export function mergeEnv(content: string, env: Record<string, string | undefined>): void {
  for (const line of content.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1]!;
    let val = (m[2] ?? "").trim();
    if (/^".*"$/.test(val) || /^'.*'$/.test(val)) val = val.slice(1, -1);
    const existing = env[key];
    if (existing === undefined || existing === "") env[key] = val;
  }
}

export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export const REPO_NOT_CONFIGURED = "还没有设置项目路径：在 .env 里写 REPO_PATH=你的项目的绝对路径";

/** The project used for code grounding and speaking practice. Nobody's machine is assumed: unset means the feature is off. */
export function configuredRepoPath(): string | null {
  return process.env.REPO_PATH?.trim() || null;
}

/** For the command-line tools, which can't do anything useful without a project. */
export function requireRepoPath(): string {
  const repo = configuredRepoPath();
  if (!repo) throw new Error(REPO_NOT_CONFIGURED);
  return repo;
}

/** The main repository a git worktree's `.git` file points back to; null for anything else. */
export function repoFromDotGit(dotGit: string): string | null {
  const m = /^gitdir:\s*(.+?)\/\.git\/worktrees\/[^/\n]+\s*$/.exec(dotGit.trim());
  return m ? m[1]! : null;
}

/** Where the source lives. The running assistant is a deployed worktree (scripts/deploy-run.sh), so projects, code-change
 * tasks and git history must use the checkout it came from, not the deployed copy. */
export function sourceRepo(): string {
  const root = projectRoot();
  try { return repoFromDotGit(readFileSync(path.join(root, ".git"), "utf8")) ?? root; }
  catch { return root; } // `.git` is a directory in a normal checkout
}
