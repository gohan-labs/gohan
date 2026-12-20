import { existsSync, promises as fs } from "node:fs";
import { AUTOSTART_LABEL, defaultAutostartOpts, openerExists, removeAutostartFiles, writeAutostartFiles, writeOpener } from "./autostart";
import { NightlyPaths, carriedSkips, hasRunRecords, readConfig, today as localToday, type NightlyConfig } from "./nightly";
import { writeJsonAtomic } from "./jsonFile";
import { LABEL, buildPlist, defaultPlistOpts, install, plistPath, status, uninstall } from "./schedule";
import type { LaunchdHost } from "./launchdHost";

// docs/gohan/47 §1.2 + review (gohan-dd 11-27): what the 设置 switches AND the terminal do — one place, so both sides
// always agree.
//   每晚帮你写日记  on  = install the fixed-template plist (argv launchctl) + enabled:true + no 今晚先别写
//                  off = uninstall (bootout + remove) + enabled:false
//                  shown on = the plist is there AND launchd has it loaded (review S2-2: a plist left behind by a failed
//                  bootstrap is not "on"; and a failed install removes its plist)
//   开机自动打开    files only — never launchctl on com.gohan.assistant (gohan-dd 11-27); shown on = the plist is there
// A data copy (copy mode) installs nothing: refusal() says so, the CLI and the server both check it first.

export const COPY_REFUSAL = "这是一份数据副本，不安装。";
export const refusal = (host: LaunchdHost): string | null => (host.mode === "copy" ? COPY_REFUSAL : null);

type Live = Exclude<LaunchdHost, { mode: "copy" }>;
const deps = (h: Live) => (h.mode === "fake" ? { agentsDir: h.agentsDir, run: h.run } : {}); // real: the defaults, unchanged
const fileDeps = (h: Live) => (h.mode === "fake" ? { agentsDir: h.agentsDir, desktopDir: h.desktopDir, run: h.run } : {});
const tmpDir = (h: Live) => (h.mode === "fake" ? h.tmpDir : undefined); // undefined → userTempDir()
function live(h: LaunchdHost): Live { if (h.mode === "copy") throw new Error(COPY_REFUSAL); return h; }

export async function nightlyOn(host: LaunchdHost): Promise<boolean> {
  if (host.mode === "copy") return false;
  const s = await status(LABEL, deps(host));
  return s.installed && s.loaded;
}

/** The switch (and `npm run nightly -- --install / --uninstall`). Throws on failure, leaving no plist behind.
 * `today` (tests): the local day written as `enabledOn`. */
export async function setNightly(on: boolean, host: LaunchdHost, repo: string, dataDir: string, today: string = localToday()): Promise<{ plist: string }> {
  const h = live(host);
  const np = new NightlyPaths(dataDir);
  const file = plistPath(LABEL, h.agentsDir);
  if (on) {
    const loaded = await nightlyOn(h);
    const wasOn = (await readConfig(np)).enabled && loaded;
    const opts = defaultPlistOpts(repo, dataDir, tmpDir(h));
    // 47 re-review S1: loaded already → rewrite and reload ONLY when the plist differs from what the template gives now
    // (deploy-run.sh relies on `--install` to point WorkingDirectory at the run folder; a node upgrade changes the node
    // path). Identical → nothing, so a job running tonight's review isn't booted out for no reason.
    const current = await fs.readFile(file, "utf8").catch(() => null);
    if (!loaded || current !== buildPlist(opts)) {
      try { await install(opts, deps(h)); }
      catch (e) { await fs.rm(file, { force: true }); throw e; } // lint or bootstrap failed: nothing left that looks on
    }
    // only an off → on change switches it on and clears 今晚先别写; already on, enabled and pausedUntil stay as they are.
    // 61 step 4 (第一晚, review S1-2): `enabledOn` = today only when it really was off — the config says so, or the nightly
    // never left a run record. Not on a reload or a deploy's `--install` of a job that has been running (its days still
    // being retried would fall below the line); not because the weekly switches wrote {enabled:true} before it was on.
    // 3a: a pausedUntil being cleared stays excluded (carried into skippedDays) — only resume / --unskip take a day back.
    if (!wasOn) {
      const cfg = await readConfig(np);
      const first = cfg.enabled === false || !(await hasRunRecords(np));
      const skips = carriedSkips(cfg);
      await writeJsonAtomic(np.config(), { ...cfg, enabled: true, pausedUntil: undefined, ...(skips.length ? { skippedDays: skips } : {}), ...(first ? { enabledOn: today } : {}) });
    }
  } else {
    await uninstall(LABEL, deps(h));
    await writeJsonAtomic(np.config(), { ...(await readConfig(np)), enabled: false });
  }
  return { plist: file };
}

export const autostartOn = (host: LaunchdHost): boolean => host.mode !== "copy" && existsSync(plistPath(AUTOSTART_LABEL, host.agentsDir));

/** The page's 开机自动打开 switch: files only, takes effect at the next login. */
export async function setAutostart(on: boolean, host: LaunchdHost, repo: string, dataDir: string, port: number): Promise<void> {
  const h = live(host);
  const fd = fileDeps(h);
  if (!on) { await removeAutostartFiles(fd); return; }
  if (autostartOn(h)) {
    // on already; only the desktop icon may be missing (review S3-11) — files only, no launchctl
    if (!openerExists(fd.desktopDir)) await writeOpener(port, fd);
    return;
  }
  try { await writeAutostartFiles(defaultAutostartOpts(repo, dataDir, undefined, undefined, tmpDir(h)), port, fd); }
  catch (e) { await removeAutostartFiles(fd).catch(() => {}); throw e; }
}

/** POST /api/nightly {action}: 今晚先别写 / 今晚还是写吧, and the two weekly switches. There is no "off" any more (47
 * re-review): switching the job off is only POST /api/nightly/schedule {"on": false}. null = unknown → 400, nothing written. */
// 61 step 4 3a: 今晚先别写 sets BOTH — pausedUntil (tonight's run stops, as before) and skippedDays (that day is never
// written later either); 今晚还是写吧 takes back both, for TODAY only (a pausedUntil from another day is kept as skipped).
export function nightlyAction(cfg: NightlyConfig, action: unknown, today: string): NightlyConfig | null {
  return action === "skip_tonight" ? { ...cfg, enabled: true, pausedUntil: today, skippedDays: [...new Set([...carriedSkips(cfg), today])] }
    : action === "resume" ? { ...cfg, enabled: true, pausedUntil: undefined, skippedDays: carriedSkips(cfg).filter((d) => d !== today) }
    // 30 §3 / ui plan U6: the weekly patterns call, and whether the home page may show mood and life
    : action === "weekly_on" || action === "weekly_off" ? { ...cfg, weeklyPatterns: action === "weekly_on" }
    : action === "home_mood_on" || action === "home_mood_off" ? { ...cfg, homeMood: action === "home_mood_on" }
    : null;
}
