import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ACTIVITY_LABEL, activityBinary, ensureActivityBuilt } from "./activityHelper";
import { deleteActivity, setControl, today } from "./activity";

// RFC-007 §10 — the LaunchAgent that starts the helper at login. Installed ONLY when the author says
// yes (`npm run activity -- install`). launchctl is injectable so tests never touch the real one.

export type Launchctl = (args: string[]) => Promise<{ ok: boolean; out: string }>;
export const realLaunchctl: Launchctl = async (args) => {
  try {
    const r = await promisify(execFile)("launchctl", args, { timeout: 30_000 });
    return { ok: true, out: r.stdout };
  } catch (e: any) {
    return { ok: false, out: String(e.stderr || e.message) };
  }
};

export interface InstallPaths {
  binDir: string; // data/bin
  actDir: string; // data/activity
  agentsDir: string; // ~/Library/LaunchAgents
  uid: number;
}
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const plistPath = (p: InstallPaths) => path.join(p.agentsDir, `${ACTIVITY_LABEL}.plist`);

/** Absolute paths, start at login, restart if it dies (not faster than every 30 s), GUI sessions only (R15). */
export function plistXml(p: InstallPaths): string {
  for (const x of [p.binDir, p.actDir]) if (!path.isAbsolute(x)) throw new Error(`not absolute: ${x}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${ACTIVITY_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(activityBinary(p.binDir))}</string>
    <string>--dir</string>
    <string>${xml(p.actDir)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardErrorPath</key><string>${xml(path.join(p.actDir, "helper.err.log"))}</string>
</dict>
</plist>
`;
}

/** Build, write the agent, (re)load it, switch recording on, and wait ≤ 10 s for the helper's first lines. */
export async function install(p: InstallPaths, launchctl: Launchctl = realLaunchctl, opts: { build?: boolean; waitMs?: number } = {}) {
  if (opts.build !== false) await ensureActivityBuilt(p.binDir);
  await fs.mkdir(path.join(p.actDir, "raw"), { recursive: true, mode: 0o700 });
  await fs.mkdir(p.agentsDir, { recursive: true });
  await fs.writeFile(plistPath(p), plistXml(p), { mode: 0o644 });
  await launchctl(["bootout", `gui/${p.uid}/${ACTIVITY_LABEL}`]); // not loaded yet is fine
  await setControl(p.actDir, "on", "install");
  const b = await launchctl(["bootstrap", `gui/${p.uid}`, plistPath(p)]);
  if (!b.ok) return { ok: false, error: `launchctl bootstrap: ${b.out.trim().slice(0, 200)}` };
  const file = path.join(p.actDir, "raw", `${today()}.jsonl`);
  const deadline = Date.now() + (opts.waitMs ?? 10_000);
  while (Date.now() < deadline) {
    const raw = await fs.readFile(file, "utf8").catch(() => "");
    if (/"ev":"(start|hb|front)"/.test(raw)) return { ok: true };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, error: "the helper didn't write within 10 s (see helper.err.log)" };
}

export async function uninstall(p: InstallPaths, launchctl: Launchctl = realLaunchctl, opts: { deleteData?: boolean } = {}) {
  await launchctl(["bootout", `gui/${p.uid}/${ACTIVITY_LABEL}`]);
  await fs.rm(plistPath(p), { force: true });
  await fs.rm(path.join(p.binDir, "AppActivity.app"), { recursive: true, force: true });
  await setControl(p.actDir, "off", "uninstall");
  if (opts.deleteData) await deleteActivity(p.actDir, "all");
}

/** Loaded? pid? (from `launchctl print`). */
export async function agentStatus(p: InstallPaths, launchctl: Launchctl = realLaunchctl) {
  const r = await launchctl(["print", `gui/${p.uid}/${ACTIVITY_LABEL}`]);
  if (!r.ok) return { loaded: false as const };
  const pid = /\bpid = (\d+)/.exec(r.out)?.[1];
  return { loaded: true as const, pid: pid ? Number(pid) : null };
}
