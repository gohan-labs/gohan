import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Health, healthy, unhealthy, type HealthCheck } from "./health";
import { readJsonStrict, readStore, storeReadFailures } from "./jsonFile";
import { PROBES, storeRules } from "./repair";
import { ExportStore } from "./cloudExport";
import { CalendarRecords } from "./gcalActions";
import { NightlyPaths, readConfig, isPaused, type RunRecord } from "./nightly";
import { hourOf, nightlyPlain, readNightFacts } from "./nightlyPlain";
import { status as scheduleStatus, type ScheduleStatus } from "./schedule";
import { itemsOf, missingFor, type Grant } from "./google";
import { verifiedFile, findCodexNative, macosBuild, recordStale, CODEX_REVERIFY_DAYS, type CodexVerified } from "./codex";
import { readStatus } from "./codexProbe";
import { appPath, CALENDAR_CONSENT_ID } from "./calendar";
import { ConsentStore } from "./sources";
import type { Transport } from "./cloudDocs";
import { voiceAlerts, type VoiceRecent } from "./voiceShutdown";

export interface HealthDeps {
  dataDir: string;
  grant: () => Grant | null;
  notion: () => Transport | null;
  agentSaveError: () => string | null;
  recoveries: () => Promise<string[]>;
  schedule?: () => Promise<ScheduleStatus>;
  codexBinary?: () => Promise<string | null>;
  /** `sw_vers -buildVersion` (tests inject one) */
  macosBuild?: () => Promise<string>;
  /** false in a data copy that runs no agents: Codex is then not required */
  agentsEnabled?: boolean;
  /** where Codex keeps its own files (default $CODEX_HOME, else ~/.codex) — only checked for a global instruction file */
  codexHome?: string;
  now?: () => number;
  /** docs/gohan/38: the speech settings and the last results the server saw (local state only, no call) */
  voice?: { env: () => NodeJS.ProcessEnv; recent: VoiceRecent };
}
const warning = (line: string, label = "查看设置", href = "/connections#status") => ({ ok: false, level: "warning" as const, line, action: { label, href } });
export function buildHealth(d: HealthDeps): Health {
  const now = d.now ?? Date.now;
  const checks: HealthCheck[] = [
    { id: "stores", ttlMs: 10_000, run: async () => {
      const broken: string[] = [];
      for (const r of storeRules(new Date(now()))) {
        const file = path.join(d.dataDir, r.file);
        // Validate only this fixed list. No recursive data scan and no credentials or network.
        try {
          if (PROBES[r.key]) await readStore(file, PROBES[r.key]!);
          else if (r.key === "calendar:intents") await new CalendarRecords(path.join(d.dataDir, "google")).intents();
          if (await fs.access(file + ".broken").then(() => true, () => false)) broken.push(r.label);
        } catch { broken.push(r.label); }
      }
      for (const [file, error] of storeReadFailures()) if (file.startsWith(path.resolve(d.dataDir) + path.sep) && !broken.includes(error.store)) broken.push(error.store);
      const exports = await new ExportStore(path.join(d.dataDir, "cloud", "exports.json")).load().catch(() => null);
      if (exports?.needParent?.length) broken.push("导出位置的记录丢失，请在设置中提供旧目录链接");
      return broken.length ? unhealthy(`${broken.join("、")}的记录读不了，相关操作已暂停`, "/connections#status", "去修复") : healthy("记录文件检查正常");
    } },
    { id: "nightly", ttlMs: 60_000, run: async () => {
      const np = new NightlyPaths(d.dataDir), cfg = await readConfig(np);
      if (!cfg.enabled) return healthy("每晚整理已关闭");
      if (isPaused(cfg, new Date(now()).toLocaleDateString("sv-SE"))) return healthy("每晚整理已暂停");
      const s = await (d.schedule ?? (() => scheduleStatus()))();
      const schedule = { installed: s.installed, loaded: s.loaded, next: s.next };
      const bad = (line: string, cause = "schedule") => ({ ...unhealthy(line, "/ink", "查看每晚整理"), schedule, cause });
      if (!s.installed || !s.loaded) return bad("每晚整理已开启，但定时任务尚未安装或加载");
      if (!s.nodeExists || !s.tsxExists) return bad("每晚整理的运行程序找不到了", "runtime");
      // 61 step 4 (prereview S1-7): "ran lately" is the last plain run (nightly/state.json lastPlainRun) — a quiet day writes
      // no run record, so the newest record's time is no evidence. Only before step 4 ever ran (no lastPlainRun yet) does
      // the newest record still count.
      const facts = { ...(await readNightFacts(d.dataDir, new Date(now()))), nightAt: hourOf(s.next) };
      const waiting = nightlyPlain(facts).retry.length > 0;
      const retry = () => ({ ...unhealthy("有几天的日记还没写成，下次整理会再试", "/ink", "查看每晚整理"), schedule, cause: "retry" });
      const files = (await fs.readdir(path.join(d.dataDir, "wiki", "runs")).catch((e) => { if (e.code === "ENOENT") return [] as string[]; throw e; })).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
      const last = files[0] ? await readJsonStrict<RunRecord>(path.join(d.dataDir, "wiki", "runs", files[0])) : null;
      const plainAt = facts.lastPlainRun ? Date.parse(facts.lastPlainRun.at) : 0;
      const lastAt = !facts.lastPlainRun && last && Number.isFinite(Date.parse(last.at)) ? Date.parse(last.at) : 0;
      const plainRecent = !!plainAt && now() - plainAt <= 2 * 86400000;
      // launchd says "(never exited)" for a job (re)installed since its last run: nothing has failed
      if (s.lastExit != null && s.lastExit.trim() !== "0" && !s.lastExit.includes("never exited")) {
        // postreview S2-3: a failed exit is "days waiting for a retry" (prereview S2-8) ONLY when the nights really finish
        // (a plain run in the last two days); else the job is stuck — said as stale / a failed exit, never "会再试"
        if (plainRecent) return waiting ? retry() : bad("每晚整理上次有一部分没完成", "partial"); // S3-3: e.g. the weekly patterns
        if (!facts.lastPlainRun && !lastAt) return bad("每晚整理上次异常退出", "exit");
        const since0 = Math.max(plainAt, lastAt, s.installedAt ?? 0);
        return !since0 || now() - since0 > 2 * 86400000 ? bad("每晚整理没有最近两天的运行记录", "stale") : bad("每晚整理上次异常退出", "exit");
      }
      // docs/gohan/47 review S2-3: a job (re)installed in the last two days hasn't had its night yet — not a problem
      const since = Math.max(plainAt, lastAt, s.installedAt ?? 0);
      if (!since || now() - since > 2 * 86400000) return bad("每晚整理没有最近两天的运行记录", "stale");
      if (!last && !facts.lastPlainRun) return { ...healthy("每晚整理已打开，还没到第一次整理"), schedule };
      if (waiting) return retry();
      return { ...healthy("每晚整理运行正常"), schedule };
    } },
    { id: "google", ttlMs: 60_000, run: async () => {
      const g = d.grant(); if (!g) return healthy("Google 尚未连接（可选）");
      const age = (now() - Date.parse(g.linkedAt)) / 86400000;
      if (!Number.isFinite(age) || age >= 6) return warning(age >= 7 ? "Google 授权可能已过期，请重新连接（Google 测试模式的授权每 7 天过期一次）" : "Google 授权明天到期（Google 测试模式的授权每 7 天过期一次）", "重新连接 Google", "/connections#google");
      // docs/gohan/16 §13 B16: items she didn't add are her choice — only a box left unticked inside an added item warns
      const items = itemsOf(g.scope);
      if (!items.length) return warning("Google 已连接，但未授权任何项目", "连接 Google", "/connections#google");
      const missing = missingFor(g.scope, items);
      return missing ? warning(`Google 未授权：${missing}；这些功能不可用`, "连接 Google", "/connections#google") : healthy("Google 连接和权限正常");
    } },
    { id: "notion", ttlMs: 3600_000, run: async () => {
      const n = d.notion(); if (!n) return healthy("Notion 尚未连接（可选）");
      const r = await n("GET", "/v1/users/me", { signal: AbortSignal.timeout(15_000) });
      return r.status === 200 ? healthy("Notion 连接正常") : unhealthy("Notion 连接检查失败，请检查授权", "/connections#notion");
    } },
    { id: "codex", ttlMs: 60_000, run: async () => {
      const v = await readJsonStrict<CodexVerified>(verifiedFile(d.dataDir));
      // docs/gohan/16 §13 B10: Codex is needed only for the relay's review step and 「让 Codex 查」 — optional (69 decision 3,
      // 2026-12-24): never set up is a healthy line; a failed or stale check (she uses Codex) stays red / yellow below.
      // A data copy without agents skips it.
      const probe = d.agentsEnabled === false ? null : await readStatus(d.dataDir, now());
      const checking = probe?.state === "running";
      // review S2: a stop (red) is never covered by the "checking" note — the red line says a check is under way instead
      const red = (line: string) => unhealthy(`${line}——Codex 暂时停用${checking ? "（正在重新验证）" : ""}`, "/connections#agents", "重新验证");
      if (!v) {
        if (checking) return warning("正在验证 Codex，验证期间不派新的 Codex 任务", "查看", "/connections#agents");
        if (probe?.state === "failed") return unhealthy(`Codex 上次验证没通过，暂时不能用：${probe.reason ?? "原因没有记下"}`.slice(0, 300), "/connections#agents", "重新验证");
        return d.agentsEnabled === false ? healthy("Codex：这份测试副本不使用") : healthy("Codex 没有设置（可选：只有接力审查和「让 Codex 查」要用）");
      }
      // docs/gohan/40 §1: the binary, the macOS build or Gohan's Codex arguments changed → red (the gate refuses too)
      const binary = await (d.codexBinary ?? findCodexNative)();
      if (!binary || await fs.realpath(binary) !== v.path) return red("Codex 的程序位置变了，需要重新验证");
      const st = await fs.stat(binary);
      if (v.size === undefined || v.mtimeMs === undefined || st.size !== v.size || st.mtimeMs !== v.mtimeMs) return red("Codex 程序已变化或缺少验证信息，需要重新验证");
      const stale = recordStale(v, await (d.macosBuild ?? macosBuild)());
      if (stale) return red(stale);
      if (checking) return warning("正在验证 Codex，验证期间不派新的 Codex 任务", "查看", "/connections#agents");
      if (!Number.isFinite(Date.parse(v.at)) || now() - Date.parse(v.at) > CODEX_REVERIFY_DAYS * 86400000) return warning(`Codex 验证已超过 ${CODEX_REVERIFY_DAYS} 天，建议重新验证`, "重新验证", "/connections#agents");
      return healthy("Codex 本地验证正常");
    } },
    { id: "codex-instructions", ttlMs: 60_000, run: async () => {
      // docs/gohan/19 S3-3: Codex always sends $CODEX_HOME/AGENTS.md (or AGENTS.override.md) to the model, even with
      // --ignore-user-config; no codex-cli 0.166 setting turns it off (`npm run probe:deny` checks). Say so; never touch it.
      if (d.agentsEnabled === false) return healthy("Codex：这份测试副本不使用");
      const home = d.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
      for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
        const st = await fs.stat(path.join(home, name)).catch(() => null);
        if (st?.isFile() && st.size > 0) return warning(`Codex 每次都会带上你的全局说明文件（${home === path.join(os.homedir(), ".codex") ? "~/.codex" : home}/${name}）：「让 Codex 查」和接力审查都会按它做。Gohan 关不掉它；不想这样就把它移走或清空`, "查看连接", "/connections#agents");
      }
      return healthy("Codex 没有全局说明文件");
    } },
    { id: "helpers", ttlMs: 60_000, run: async () => {
      // RFC-007 ownership is unchanged: report control/installation problems, never repair or toggle it.
      let activity: { enabled?: boolean; pausedUntil?: unknown } | null;
      const control = path.join(d.dataDir, "activity", "control.json");
      try { activity = await readJsonStrict(control); }
      catch { return unhealthy("应用使用记录的控制文件读不了，请核对原设置；没有自动修改"); }
      const exists = await fs.access(control).then(() => true, () => false);
      if ((activity === null && exists) || (activity !== null && (typeof activity !== "object" || Array.isArray(activity) || typeof activity.enabled !== "boolean" || (activity.pausedUntil != null && typeof activity.pausedUntil !== "string")))) return unhealthy("应用使用记录的控制文件格式不对；没有自动修改");
      if (activity?.enabled) {
        const bin = path.join(d.dataDir, "bin", "AppActivity.app", "Contents", "MacOS", "app-activity");
        if (!(await fs.access(bin).then(() => true, () => false))) return unhealthy("应用使用记录已开启，但本地记录程序不存在");
      }
      const consent = new ConsentStore(d.dataDir);
      if (await consent.decision(CALENDAR_CONSENT_ID) === "granted") {
        const bin = path.join(appPath(d.dataDir), "Contents", "MacOS", "calendar-day");
        if (!(await fs.access(bin).then(() => true, () => false))) return unhealthy("已关联 Apple 日历，但本地读取程序不存在");
      }
      return healthy("已启用的本地辅助程序检查正常");
    } },
    { id: "recovery", ttlMs: 10_000, run: async () => {
      const pending = await d.recoveries();
      if (d.agentSaveError()) pending.push("任务状态尚未保存成功");
      return pending.length ? unhealthy(pending.join("；")) : healthy("没有待核对的恢复结果");
    } },
    ...(d.voice ? [{ id: "voice", ttlMs: 10_000, run: async () => {
      const alerts = voiceAlerts(d.voice!.env(), d.voice!.recent, new Date(now()));
      const top = alerts.find((a) => a.level === "error") ?? alerts[0];
      if (!top) return healthy("语音识别和朗读检查正常");
      const line = alerts.length > 1 ? `${top.line}（另有 ${alerts.length - 1} 条语音提醒：${alerts.filter((a) => a !== top).map((a) => a.line).join(" ")}）` : top.line;
      return { ok: false, level: top.level, line, action: { label: top.label, href: top.href } };
    } } satisfies HealthCheck] : []),
  ];
  return new Health(checks, now);
}
