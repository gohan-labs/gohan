import { existsSync, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { plistPath, realRun } from "./schedule";
import { userTempDir } from "./reviewRoot";

// docs/gohan/16 A1 + A2: for someone who doesn't use a terminal. A per-user LaunchAgent keeps the server running from
// login, and a small app on the Desktop opens the page. Installing is a person's decision (`npm run autostart -- --install`);
// tests use a temp directory and never load the agent.

export const AUTOSTART_LABEL = "com.gohan.assistant";
export const OPENER_NAME = "打开 Gohan.app";
export const SERVER_LOG = "server.log";
export const SERVER_LOG_MAX_BYTES = 10_000_000;
/** The opener's fixed sentence when the server is down. 70 A8: it is also how Gohan knows the Desktop item is its own. */
export const OPENER_DOWN = "Gohan 没有在运行，请联系帮你安装的人。";
/** osacompile keeps the script's text literals as UTF-16BE inside Contents/Resources/Scripts/main.scpt (checked with
 * /usr/bin/osacompile on macOS, 2026-12-24); every opener Gohan ever built carries OPENER_DOWN. */
export const OPENER_SCRIPT = path.join("Contents", "Resources", "Scripts", "main.scpt");
export const openerMark = (): Buffer => Buffer.from(OPENER_DOWN, "utf16le").swap16();

export interface AutostartOpts {
  label: string;
  node: string;
  tsxCli: string;
  script: string;
  cwd: string;
  logDir: string;
  home: string;
  tmpDir?: string; // 19 S3-b: TMPDIR written into the plist (launchd may not set it) — this user's own temp folder
}

type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const domain = () => `gui/${process.getuid?.() ?? 501}`;

/** launchd has no shell profile. Agents are started by name, so the places their CLIs get installed must be listed here. */
export function agentPath(node: string, home: string): string {
  return [...new Set([path.dirname(node), path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
}

export function buildAutostartPlist(o: AutostartOpts): string {
  for (const [k, v] of Object.entries({ node: o.node, tsxCli: o.tsxCli, script: o.script, cwd: o.cwd, logDir: o.logDir, home: o.home })) if (!path.isAbsolute(v)) throw new Error(`${k} must be an absolute path`);
  const log = path.join(o.logDir, SERVER_LOG);
  const env: Record<string, string> = { HOME: o.home, PATH: agentPath(o.node, o.home), LANG: "zh_CN.UTF-8", GOHAN_SERVER_LOG: log };
  if (o.tmpDir) { if (!path.isAbsolute(o.tmpDir)) throw new Error("tmpDir must be an absolute path"); env.TMPDIR = o.tmpDir; }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${[o.node, o.tsxCli, o.script].map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(o.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`;
}

export function defaultAutostartOpts(repo: string, dataDir: string, node = process.execPath, home = os.homedir(), tmpDir = userTempDir()): AutostartOpts {
  return {
    tmpDir,
    label: AUTOSTART_LABEL,
    node,
    tsxCli: path.join(repo, "node_modules", "tsx", "dist", "cli.mjs"),
    script: path.join(repo, "src", "server", "index.ts"),
    cwd: repo,
    logDir: path.join(dataDir, "server", "logs"),
    home,
  };
}

/** One argument per line for `osacompile -e`. Says plainly when the server isn't up instead of showing a browser error. */
export function openerScript(port: number): string[] {
  const url = `http://localhost:${port}/`;
  return [
    `set pageUrl to "${url}"`,
    `try`,
    `  do shell script "/usr/bin/curl -s -o /dev/null --max-time 3 " & quoted form of pageUrl`,
    `on error`,
    `  display dialog "${OPENER_DOWN}" buttons {"好"} default button 1`,
    `  return`,
    `end try`,
    `try`,
    `  do shell script "/usr/bin/open -a " & quoted form of "Google Chrome" & " " & quoted form of pageUrl`,
    `on error`,
    `  open location pageUrl`,
    `end try`,
  ];
}

export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.setTimeout(1500);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

interface InstallDeps { agentsDir?: string; desktopDir?: string; run?: Run; bootstrap?: boolean; inUse?: (port: number) => Promise<boolean> }

const openerPath = (desktopDir?: string) => path.join(desktopDir ?? path.join(os.homedir(), "Desktop"), OPENER_NAME);
/** 70 A8: the Desktop item is Gohan's own opener — a real folder (not a link) whose compiled script carries OPENER_DOWN.
 * A same-named item the user made is never deleted or replaced. */
export async function isOwnOpener(p: string): Promise<boolean> {
  const st = await fs.lstat(p).catch(() => null);
  if (!st?.isDirectory()) return false;
  const scpt = path.join(p, OPENER_SCRIPT);
  const s2 = await fs.lstat(scpt).catch(() => null);
  if (!s2?.isFile()) return false;
  return (await fs.readFile(scpt)).includes(openerMark());
}
/** Removes the Desktop opener only if it is Gohan's own; true = something of the user's was left in place. */
async function removeOwnOpener(desktopDir?: string): Promise<{ kept: boolean }> {
  const p = openerPath(desktopDir);
  if (!(await fs.lstat(p).catch(() => null))) return { kept: false };
  if (!(await isOwnOpener(p))) return { kept: true };
  await fs.rm(p, { recursive: true, force: true });
  return { kept: false };
}
const isLoaded = async (run: Run, label: string) => (await run("/bin/launchctl", ["print", `${domain()}/${label}`])).code === 0;

/** Refuses when something else holds the port, which also keeps this from competing with an assistant already running here. */
export async function installAutostart(o: AutostartOpts, port: number, deps: InstallDeps = {}): Promise<{ plist: string; opener: string; loaded: boolean }> {
  const run = deps.run ?? realRun;
  for (const p of [o.node, o.tsxCli, o.script]) if (!existsSync(p)) throw new Error(`missing ${p}`);
  const reinstall = await isLoaded(run, o.label);
  if (!reinstall && (await (deps.inUse ?? portInUse)(port))) throw new Error(`端口 ${port} 已经被占用，没有安装。可能已经有一个助理在运行。`);

  const { plist: file, opener } = await writeAutostartFiles(o, port, { ...deps, run });

  if (deps.bootstrap === false) return { plist: file, opener, loaded: false };
  await run("/bin/launchctl", ["bootout", `${domain()}/${o.label}`]);
  const b = await run("/bin/launchctl", ["bootstrap", domain(), file]);
  if (b.code !== 0) throw new Error(`launchctl bootstrap failed: ${b.out}`);
  return { plist: file, opener, loaded: true };
}

/** The plist (fixed template, linted) and the desktop icon — nothing else. installAutostart's file step, and the whole of
 * the page's 「开」 (docs/gohan/47 §1.2, gohan-dd 11-27): the page never runs launchctl on com.gohan.assistant; it takes
 * effect at the next login. Runs only plutil and osacompile. */
export async function writeAutostartFiles(o: AutostartOpts, port: number, deps: Pick<InstallDeps, "agentsDir" | "desktopDir" | "run"> = {}): Promise<{ plist: string; opener: string }> {
  const run = deps.run ?? realRun;
  const file = plistPath(o.label, deps.agentsDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(o.logDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, buildAutostartPlist(o), { mode: 0o644 });
  const lint = await run("/usr/bin/plutil", ["-lint", file]);
  if (lint.code !== 0) throw new Error(`plist lint failed: ${lint.out}`);

  return { plist: file, opener: await writeOpener(port, { ...deps, run }) };
}

/** The desktop 「打开 Gohan」 (osacompile only). Also on its own when the plist is there but the icon was deleted (47 review S3-11). */
export async function writeOpener(port: number, deps: Pick<InstallDeps, "desktopDir" | "run"> = {}): Promise<string> {
  const run = deps.run ?? realRun;
  const opener = openerPath(deps.desktopDir);
  if ((await removeOwnOpener(deps.desktopDir)).kept) return opener; // 70 A8: the user's own item of that name stays; no icon this time
  await fs.mkdir(path.dirname(opener), { recursive: true });
  const built = await run("/usr/bin/osacompile", ["-o", opener, ...openerScript(port).flatMap((l) => ["-e", l])]);
  if (built.code !== 0) throw new Error(`building the desktop icon failed: ${built.out.slice(0, 300)}`);
  return opener;
}
export const openerExists = (desktopDir?: string) => existsSync(openerPath(desktopDir));

/** The page's 「关」 (47 §1.2, gohan-dd 11-27): remove the plist and the desktop icon, NO bootout — the Gohan serving the
 * page may be this very job, and bootout would end it under her. Until logout launchd may still restart it after a crash. */
export async function removeAutostartFiles(deps: Pick<InstallDeps, "agentsDir" | "desktopDir"> = {}, label = AUTOSTART_LABEL): Promise<boolean> {
  await removeOwnOpener(deps.desktopDir);
  const file = plistPath(label, deps.agentsDir);
  if (!existsSync(file)) return false;
  await fs.unlink(file);
  return true;
}

export async function uninstallAutostart(deps: Pick<InstallDeps, "agentsDir" | "desktopDir" | "run"> = {}, label = AUTOSTART_LABEL): Promise<boolean> {
  const run = deps.run ?? realRun;
  await run("/bin/launchctl", ["bootout", `${domain()}/${label}`]);
  await removeOwnOpener(deps.desktopDir);
  const file = plistPath(label, deps.agentsDir);
  if (!existsSync(file)) return false;
  await fs.unlink(file);
  return true;
}

export async function restartAutostart(run: Run = realRun, label = AUTOSTART_LABEL): Promise<void> {
  const r = await run("/bin/launchctl", ["kickstart", "-k", `${domain()}/${label}`]);
  if (r.code !== 0) throw new Error(`restart failed: ${r.out.slice(0, 300)}`);
}

export interface AutostartStatus { installed: boolean; plist: string; loaded: boolean; running: boolean; pid: string | null; lastExit: string | null }

export async function autostartStatus(deps: Pick<InstallDeps, "agentsDir" | "run"> = {}, label = AUTOSTART_LABEL): Promise<AutostartStatus> {
  const run = deps.run ?? realRun;
  const plist = plistPath(label, deps.agentsDir);
  const p = await run("/bin/launchctl", ["print", `${domain()}/${label}`]);
  const loaded = p.code === 0;
  return {
    installed: existsSync(plist), plist, loaded,
    running: loaded && /^\s*state = running/m.test(p.out),
    pid: loaded ? (/^\s*pid = (\d+)/m.exec(p.out)?.[1] ?? null) : null,
    lastExit: loaded ? (/last exit code = (.*)/.exec(p.out)?.[1] ?? null) : null,
  };
}

/** Copy + truncate at startup: launchd keeps its open descriptor on the same path. One older copy is kept. */
export async function trimServerLog(file: string, max = SERVER_LOG_MAX_BYTES): Promise<boolean> {
  const st = await fs.stat(file).catch(() => null);
  if (!st || st.size <= max) return false;
  await fs.copyFile(file, `${file}.1`);
  await fs.truncate(file, 0);
  return true;
}
