import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { NightlyPaths, buildSources, nightKeys, nightDates, linkedDriveCheck, driveCardUpdates, driveChecked, readTeamFolders, TEAM_FOLDERS_BROKEN, reconcileProjects, datesToScan, isPaused, linkCalendar, processDay, readConfig, readJsonStrict, writeJsonAtomic, recoverInterrupted, runNight, undoNight, type RunRecord, today, unlinkCalendar, unskipDay, plainRunDone, withLock } from "./core/nightly";
import { MAX_WEEKS_PER_NIGHT, runWeek, weekDone, weeksTonight } from "./core/weeklyRun";
import { ensureBuilt, helperOutdated, openRunner } from "./core/calendar";
import { configuredRepoPath, projectRoot, sourceRepo } from "./core/env";
import { LABEL, pruneAudits, rotateLog, status } from "./core/schedule";
import { nightlyOn, refusal, setNightly } from "./core/launchdSwitches";
import { pruneWeekChecks } from "./core/week";
import { launchdHost } from "./core/launchdHost";
import path from "node:path";

// `npm run nightly` — the 23:00 job (PLAN_M4_2.md). Phase A: collect traces only, no model.
//   npm run nightly                      scan the last 7 days + today (catch-up), store what changed; never a day before the
//                                        switch was turned on (enabledOn, 61 step 4); switched on before that and no record
//                                        yet: today only (B15)
//   npm run nightly -- --date 2026-10-28 one day (not held to the switch-on day)
//   npm run nightly -- --backfill 30     the last 30 days (stops losing Claude Code history; not held to the switch-on day)
//   (every way of running — plain, --date, --backfill, --force — leaves out a day the author said 「今晚先别写」 on, 61 step 4 3a)
//   npm run nightly -- --unskip 2026-10-28  that day's words may go into the diary again (written by the next run that covers it)
//   npm run nightly -- --dry-run         collect and print, write nothing
//   npm run nightly -- --force           rewrite even if nothing changed
//   npm run nightly -- --review          also write the daily page + merge it into the wiki (≤3 model calls per new day)
//   npm run nightly -- --undo 2026-10-28 take back what that night wrote (keeps everything you edited)
//   npm run nightly -- --link-calendar   allow Apple Calendar (macOS asks once; run in Terminal)
//   npm run nightly -- --unlink-calendar stop reading the calendar
//   npm run nightly -- --calendar-status show the macOS permission state
//   npm run nightly -- --calendar-notes on|off   read notes of events YOU organised (off by default)
//   npm run nightly -- --status          the 23:00 schedule, tonight's sources, pause state
//   npm run nightly -- --install         install the 23:00 LaunchAgent (the author's decision — ask first)
//   npm run nightly -- --uninstall       remove it
//   (--scheduled is what launchd passes: rotate the log, prune 30-day audit copies and 「这周的 5 件事」 records past 12 weeks, then run)

loadEnv();
// docs/gohan/47 §3: GOHAN_FAKE_LAUNCHD (test-only) — exits here when set without SP_DATA_DIR or outside a temp folder;
// unset, nothing is passed and install / uninstall / status run exactly as before
const host = launchdHost();
const fakeDeps = host.mode === "fake" ? { agentsDir: host.agentsDir, run: host.run } : {}; // --status only
const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const val = (n: string) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function main() {
  const p = new NightlyPaths(dataDir());
  if (flag("--link-calendar")) {
    console.log("macOS 会弹窗请你允许「口语助理 · 日历读取」访问日历 — 请点「允许」。");
    const st = await linkCalendar(p.dataDir);
    console.log(st === "fullAccess" ? "✓ 已关联 Apple 日历：今晚起读取当天日程的标题和时间。" : `✗ 没有拿到日历权限：${st}。可在「系统设置 › 隐私与安全性 › 日历」里打开后重试。`);
    if (st !== "fullAccess") process.exitCode = 1;
    return;
  }
  if (flag("--unlink-calendar")) {
    await unlinkCalendar(p.dataDir);
    console.log("✓ 已停止读取 Apple 日历。");
    return;
  }
  if (val("--undo")) {
    const r = await withLock(p, () => undoNight(p, val("--undo")!));
    console.log(r === "locked" ? "nightly: another run is in progress — try again." : `✓ undone ${val("--undo")}: ${r.entries} entries removed, pages set aside: ${r.pages.join(", ") || "none"} · ${undoDayLine(r.day)}${r.skipped.length ? ` · NOT taken back (file unreadable, left untouched): ${r.skipped.join(", ")}` : ""}`);
    return;
  }
  if (val("--unskip")) {
    // 61 step 4 decision 3: the way back for a day excluded by mistake — only here and in the page's 详情
    const d = val("--unskip")!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`);
    const next = unskipDay(await readConfig(p), d);
    if (next) await writeJsonAtomic(p.config(), next);
    console.log(next ? `✓ ${d}：这一天说的话可以写进日记了。下次整理覆盖到这一天时会写（最近 7 天以内；更早的用 --date ${d}）。` : `${d} 本来就没有被排除，没有改动。`);
    return;
  }
  if (val("--calendar-notes")) {
    const on = val("--calendar-notes") === "on";
    await writeJsonAtomic(p.config(), { ...(await readConfig(p)), calendarNotes: on });
    console.log(on ? "✓ 今晚起读取你自己创建的日程的备注（别人发来的邀请不读；链接、会议号、密码会去掉）。" : "✓ 不再读取日程备注。");
    return;
  }
  if (flag("--calendar-status")) {
    console.log(JSON.stringify({ ...(await openRunner(await ensureBuilt(p.dataDir))([])), helperOutdated: await helperOutdated(p.dataDir) }));
    return;
  }
  if (flag("--status")) {
    const st = await status(LABEL, fakeDeps);
    const cfg = await readConfig(p);
    const src = await buildSources(p.dataDir, undefined, { calendarRunner: (async () => ({})) as any }).catch((e) => ({ labels: [`(error: ${e?.message ?? e})`] })); // names only
    console.log(`每晚整理 · ${st.installed ? (st.loaded ? "已安装，已加载" : "已安装，但没有加载") : "还没安装"}${st.installed ? ` · ${st.plist}` : ""}`);
    if (st.installed) console.log(`  node ${st.nodeExists ? "✓" : "✗ 找不到（node 升级过？重新 --install）"} · tsx ${st.tsxExists ? "✓" : "✗"}${st.runs ? ` · 运行过 ${st.runs} 次` : ""}${st.lastExit ? ` · 上次退出码 ${st.lastExit}` : ""}`);
    console.log(`  下次运行：${st.next}${isPaused(cfg, today()) ? `（已暂停${cfg.pausedUntil ? `到 ${cfg.pausedUntil}` : ""}）` : ""}`);
    console.log(`  今晚会读：${src.labels.join(" · ")}`);
    return;
  }
  // docs/gohan/47 review S1-1 / S3-8: the same on/off as the 设置 switch (launchdSwitches.ts) — the job AND the config,
  // so the terminal and the page always agree; a data copy installs nothing (it would reach the real LaunchAgents)
  if (flag("--install") || flag("--uninstall")) {
    const no = refusal(host);
    if (no) { console.error(`没有完成：${no}`); process.exitCode = 1; return; }
  }
  if (flag("--install")) {
    const r = await setNightly(true, host, projectRoot(), p.dataDir);
    console.log(`✓ 已安装每晚 23:00 整理：${r.plist}\n  日志：${path.join(p.dataDir, "nightly", "logs", "nightly.log")}\n  错过的那晚会在开机/唤醒后补跑；随时 npm run nightly -- --uninstall 卸载。`);
    return;
  }
  if (flag("--uninstall")) {
    const had = await nightlyOn(host);
    await setNightly(false, host, projectRoot(), p.dataDir);
    console.log(had ? "✓ 已卸载每晚整理。" : "✓ 已关闭每晚整理（本来就没有安装）。");
    return;
  }
  if (flag("--scheduled")) {
    if (await rotateLog(path.join(p.dataDir, "nightly", "logs"))) console.log("(log rotated)");
    const gone = await pruneAudits(p.dataDir);
    // docs/gohan/61 step 0: the 12-week keep of the old weekly check, moved here from the home's Sunday / Monday visit
    const weeks = await pruneWeekChecks(p.dataDir, today()).catch(() => [] as string[]); // housekeeping never stops the night (61 post-review S3-1)
    console.log(`\n=== ${new Date().toLocaleString("sv-SE")} · scheduled run${gone.length ? ` · pruned ${gone.length} audit file(s) older than 30 days` : ""}${weeks.length ? ` · pruned ${weeks.length} weekly-check record(s) older than 12 weeks` : ""}`);
  }
  const now = today();
  const cfg = await readConfig(p);
  if (isPaused(cfg, now) && !flag("--date") && !flag("--backfill")) {
    console.log(`nightly: paused (${cfg.enabled ? `until ${cfg.pausedUntil}` : "switched off"}) — nothing read.`);
    return;
  }
  const plain = !flag("--date") && !flag("--backfill");
  const dates = val("--date") ? [val("--date")!] : val("--backfill") ? datesToScan(now, Number(val("--backfill"))) : await nightDates(p, now, cfg);
  if (dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error(`bad date in ${dates.join(",")}`);
  const res = await withLock(p, async () => {
    const recovered = await recoverInterrupted(p);
    if (recovered.length) console.log(`recovered interrupted writes: ${recovered.join(", ")}`);
    const added = flag("--dry-run") ? [] : await reconcileProjects(p.dataDir, [configuredRepoPath(), sourceRepo()].filter((x): x is string => !!x));
    if (added.length) console.log(`new projects included by the "all projects" choice: ${added.join(", ")}`);
    const src = await buildSources(p.dataDir, undefined, { drive: () => linkedDriveCheck(p.dataDir), today: now });
    console.log(`nightly ${now} · data ${p.dataDir}\nsources: ${src.labels.join(" · ")}`);
    if (flag("--review") && !flag("--dry-run")) {
      // B11: launchd gives no shell and no .env edits — the keys pasted on 连接服务 live in the Keychain
      const ks = await nightKeys(p.dataDir).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }) as Record<string, string>);
      console.log(`keys: ${Object.entries(ks).map(([k, v]) => `${k} ${v === "env" ? ".env/环境变量" : v === "keychain" ? "钥匙串" : v === "missing" ? "没有" : v}`).join(" · ")}`);
    }
    const folders = await readTeamFolders(p.dataDir);
    if (folders === null) console.log(`  ~ ${TEAM_FOLDERS_BROKEN}`); // F8 / S3-1: cards untouched tonight (driveCardUpdates)
    let failed = 0;
    for (const d of dates) {
      const o = await processDay(p, d, src, { dryRun: flag("--dry-run"), force: flag("--force") });
      if (o.action === "excluded") { console.log(`  ${d}  你说过这天先别写，没有整理（要改回：npm run nightly -- --unskip ${d}）`); continue; }
      const r = o.record;
      if (r?.status === "failed") failed++;
      const counts = r ? Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(", ") : "";
      console.log(`  ${d}  ${o.action.padEnd(9)} ${r ? `${r.status.padEnd(9)} ${r.reason}${counts ? ` · ${counts}` : ""}${r.truncated ? ` · trimmed ${r.truncated}` : ""}` : ""}`);
      for (const e of r?.errors ?? []) console.log(`      ! ${e}`);
      for (const w of r?.warnings ?? []) console.log(`      ~ ${w}`);
      if (!flag("--dry-run") && o.traces && r && r.status !== "undone") {
        const cards = await driveCardUpdates(p, d, o.traces, folders);
        if (cards.length) console.log(`      team files → ${cards.join(", ")}`);
      }
      if (flag("--review") && !flag("--dry-run") && (r?.status === "collected" || (flag("--force") && r?.status === "done"))) {
        const rv = await runNight(p, d, { force: flag("--force") });
        const info = rv === "done" || rv === "failed" ? (await readJsonStrict<RunRecord>(p.run(d)))?.review : null;
        console.log(`      review: ${rv}${info ? ` · ${info.model} · ${info.items} items · pages ${info.pages?.join(", ") || "-"} · stories ${info.stories?.join(", ") || "-"} · questions ${info.questions ?? 0} · ${info.calls ?? 0} calls · $${info.usd}${info.error ? ` · ! ${info.error}` : ""}` : ""}`);
        if (rv === "failed") failed++;
      }
    }
    // 30 §3: the weekly patterns (call D) for every week that ended among tonight's dates — once each (its own record)
    if (flag("--review") && !flag("--dry-run")) {
      const { run: weeks, deferred } = await weeksTonight(p, dates, now); // ≤4 a night (review S3); the rest wait
      if (deferred.length) console.log(`  weeks ${deferred.join(", ")} wait for the next night (at most ${MAX_WEEKS_PER_NIGHT} a night)`);
      for (const w of weeks) {
        const r = await runWeek(p, w, { today: now });
        // out of the queue only once settled — a crash above, a failed call (≤2 attempts, then "skipped") or a held one
        // (consent unreadable / no key: no attempt used) stay for the next night
        if (r.outcome !== "failed" && r.outcome !== "held") await weekDone(p, w);
        if (r.outcome !== "skipped" && r.outcome !== "not-yet") console.log(`  week ${w}  ${r.outcome}${r.record?.patterns.length ? ` · ${r.record.patterns.length} pattern(s)` : ""}${r.usd ? ` · $${r.usd.toFixed(4)}` : ""}${r.why ? ` · ${r.why}` : ""}`);
        if (r.outcome === "failed") failed++;
      }
    }
    if (!flag("--dry-run") && !failed) await driveChecked(p, src); // a failed night re-reads the same Drive window
    if (plain && !flag("--dry-run")) await plainRunDone(p, dates); // 61 step 4 decision 5: "last night ran", failed days or not
    return failed;
  });
  if (res === "locked") {
    console.log("nightly: another run is in progress — exiting.");
    return;
  }
  if (res) process.exitCode = 1; // launchd log shows it; the next run retries
}

/** docs/gohan/26 §6: what undo did with the daily page. */
function undoDayLine(d: Awaited<ReturnType<typeof undoNight>>["day"]): string {
  const copy = "trash" in d && d.trash ? `wiki/trash/days/${d.trash}` : "";
  if (d.action === "kept-answers") return `daily page: kept your ${d.answers} answer${d.answers === 1 ? "" : "s"} (Gohan's summary/items removed; full copy in ${copy})`;
  if (d.action === "removed") return `daily page: set aside (${copy})`;
  if (d.action === "none") return "daily page: none";
  return "daily page: unreadable, left untouched";
}

main().catch((e) => {
  console.error("nightly failed:", e?.message ?? e);
  process.exitCode = 1;
});

