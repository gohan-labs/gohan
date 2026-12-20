import { promises as fs, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { userTempDir } from "./reviewRoot";

// M4.2 phase D — the 23:00 schedule (PLAN_M4_2 §3.7). A per-user LaunchAgent runs
// `nightly --review` at 23:00 (launchd starts a missed run on wake). Absolute paths only: launchd
// has no PATH, no shell profile and no Terminal permissions. Installing is the AUTHOR's decision —
// `nightly --install` is never run by a test (tests use a temp LaunchAgents dir and never bootstrap).

export const LABEL = "com.speakingpractice.nightly";
export const LOG_MAX_BYTES = 1_000_000;
export const LOG_KEEP = 5;
export const AUDIT_RETENTION_DAYS = 30;

export interface PlistOpts {
  label: string;
  node: string; // absolute path of the node binary
  tsxCli: string; // absolute path of node_modules/tsx/dist/cli.mjs
  script: string; // absolute path of src/nightly.ts
  cwd: string;
  logDir: string;
  dataDir?: string; // only when not the default data/
  tmpDir?: string; // 19 S3-b: TMPDIR written into the plist (launchd may not set it) — this user's own temp folder
  hour?: number;
  minute?: number;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The LaunchAgent plist (pure — unit-tested and `plutil -lint`ed). */
export function buildPlist(o: PlistOpts): string {
  for (const [k, v] of Object.entries({ node: o.node, tsxCli: o.tsxCli, script: o.script, cwd: o.cwd, logDir: o.logDir })) if (!path.isAbsolute(v)) throw new Error(`${k} must be an absolute path`);
  const args = [o.node, o.tsxCli, o.script, "--review", "--scheduled"];
  const env: Record<string, string> = { HOME: os.homedir(), PATH: `${path.dirname(o.node)}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: "zh_CN.UTF-8" };
  if (o.dataDir) env.SP_DATA_DIR = o.dataDir;
  if (o.tmpDir) { if (!path.isAbsolute(o.tmpDir)) throw new Error("tmpDir must be an absolute path"); env.TMPDIR = o.tmpDir; }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(o.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${o.hour ?? 23}</integer><key>Minute</key><integer>${o.minute ?? 0}</integer></dict>
  <key>StandardOutPath</key><string>${xml(path.join(o.logDir, "nightly.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(o.logDir, "nightly.log"))}</string>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict>
</plist>
`;
}

export function defaultPlistOpts(repo: string, dataDir: string, tmpDir = userTempDir()): PlistOpts {
  return {
    tmpDir,
    label: LABEL,
    node: process.execPath,
    tsxCli: path.join(repo, "node_modules", "tsx", "dist", "cli.mjs"),
    script: path.join(repo, "src", "nightly.ts"),
    cwd: repo,
    logDir: path.join(dataDir, "nightly", "logs"),
    ...(path.resolve(dataDir) !== path.join(repo, "data") ? { dataDir } : {}),
  };
}

export const plistPath = (label = LABEL, agentsDir = path.join(os.homedir(), "Library", "LaunchAgents")) => path.join(agentsDir, `${label}.plist`);

type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;
export const realRun: Run = (cmd, args) =>
  new Promise((res) => execFile(cmd, args, { timeout: 20_000 }, (e, stdout, stderr) => res({ code: e ? (typeof (e as any).code === "number" ? (e as any).code : 1) : 0, out: String(stdout) + String(stderr) })));

const domain = () => `gui/${process.getuid?.() ?? 501}`;

/** Write the plist, lint it, (re)load it with launchctl. From `nightly --install`, and — author 11-27 revision
 * (docs/gohan/46 §7–8, 47 §1.2) — from the 设置 page's 「每晚帮你写日记」 switch (POST /api/nightly/schedule, body only
 * {"on": true|false}); both use this same fixed template and argv-only launchctl. */
export async function install(o: PlistOpts, opts: { agentsDir?: string; run?: Run; bootstrap?: boolean } = {}): Promise<{ plist: string; lint: string; loaded: boolean }> {
  const run = opts.run ?? realRun;
  const file = plistPath(o.label, opts.agentsDir);
  for (const p of [o.node, o.tsxCli, o.script]) if (!existsSync(p)) throw new Error(`missing ${p}`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(o.logDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, buildPlist(o), { mode: 0o644 });
  const lint = await run("/usr/bin/plutil", ["-lint", file]);
  if (lint.code !== 0) throw new Error(`plist lint failed: ${lint.out}`);
  if (opts.bootstrap === false) return { plist: file, lint: lint.out.trim(), loaded: false };
  await run("/bin/launchctl", ["bootout", `${domain()}/${o.label}`]); // a previous version, if any
  const b = await run("/bin/launchctl", ["bootstrap", domain(), file]);
  if (b.code !== 0) throw new Error(`launchctl bootstrap failed: ${b.out}`);
  return { plist: file, lint: lint.out.trim(), loaded: true };
}

export async function uninstall(label = LABEL, opts: { agentsDir?: string; run?: Run } = {}): Promise<boolean> {
  const run = opts.run ?? realRun;
  const file = plistPath(label, opts.agentsDir);
  await run("/bin/launchctl", ["bootout", `${domain()}/${label}`]);
  if (!existsSync(file)) return false;
  await fs.unlink(file);
  return true;
}

export interface ScheduleStatus { installed: boolean; plist: string; loaded: boolean; nodeExists: boolean; tsxExists: boolean; lastExit: string | null; runs: string | null; next: string; /** the plist's mtime (ms) — when it was (re)installed */ installedAt?: number | null }
export async function status(label = LABEL, opts: { agentsDir?: string; run?: Run; now?: Date } = {}): Promise<ScheduleStatus> {
  const run = opts.run ?? realRun;
  const file = plistPath(label, opts.agentsDir);
  const installed = existsSync(file);
  let node = "", tsx = "", installedAt: number | null = null;
  if (installed) {
    installedAt = (await fs.stat(file).catch(() => null))?.mtimeMs ?? null;
    const xmlText = await fs.readFile(file, "utf8");
    const args = [...xmlText.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
    node = args.find((a) => /\/node$/.test(a)) ?? "";
    tsx = args.find((a) => a.endsWith("cli.mjs")) ?? "";
  }
  const p = await run("/bin/launchctl", ["print", `${domain()}/${label}`]);
  const loaded = p.code === 0;
  const now = opts.now ?? new Date();
  const next = new Date(now);
  next.setHours(23, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return {
    installed, installedAt, plist: file, loaded, nodeExists: !!node && existsSync(node), tsxExists: !!tsx && existsSync(tsx),
    lastExit: loaded ? (/last exit code = (.*)/.exec(p.out)?.[1] ?? null) : null,
    runs: loaded ? (/runs = (\d+)/.exec(p.out)?.[1] ?? null) : null,
    next: next.toLocaleString("sv-SE").slice(0, 16),
  };
}

/** nightly.log → .1 … .5 once it passes 1 MB (launchd keeps appending to the same path). */
export async function rotateLog(logDir: string, max = LOG_MAX_BYTES, keep = LOG_KEEP): Promise<boolean> {
  const f = path.join(logDir, "nightly.log");
  const st = await fs.stat(f).catch(() => null);
  if (!st || st.size <= max) return false;
  await fs.rm(`${f}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) await fs.rename(`${f}.${i}`, `${f}.${i + 1}`).catch(() => {});
  // copy + truncate: launchd still holds the open file descriptor of nightly.log
  await fs.copyFile(f, `${f}.1`);
  await fs.truncate(f, 0);
  return true;
}

/** Model-request audit copies (redacted prompts) are kept 30 days (PLAN_M4_2 §8). */
export async function pruneAudits(dataDir: string, now = new Date(), days = AUDIT_RETENTION_DAYS): Promise<string[]> {
  const cutoff = now.getTime() - days * 86_400_000;
  const removed: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: string[] = [];
    try { names = await fs.readdir(dir); } catch { return; }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = await fs.lstat(p).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (st.isFile() && /^audit-.*\.jsonl$/.test(n) && st.mtimeMs < cutoff) {
        await fs.unlink(p);
        removed.push(p);
      }
    }
  };
  await walk(dataDir, 0);
  return removed;
}
