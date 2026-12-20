import os from "node:os";
import path from "node:path";
import { loadEnv } from "./core/env";
import { isEntryPoint } from "./core/entry";
import { readPresence } from "./core/activityPresence";
import { dataDir } from "./core/ingest";
import { agentStatus, install, uninstall } from "./core/activityInstall";
import { controlState, daySummary, gohanShare, deleteActivity, readControl, retention, setControl, today, type DaySummary } from "./core/activity";

// Chrome history is not read: time in Chrome stays 「Chrome 未分类」, and Gohan's own time comes from its page (presence).
// `npm run activity -- <command>` — the author's controls for automatic app-usage sensing (RFC-007)
// until the 设置 section exists (P3):
//   status · day [YYYY-MM-DD] · share [YYYY-MM-DD] · pause (today) · resume · on · off · delete <YYYY-MM-DD | all --yes>
//   install (ONLY after the author said yes) · uninstall [--delete-data]
loadEnv();
export const activityDir = () => path.join(dataDir(), "activity");
const paths = () => ({ binDir: path.join(dataDir(), "bin"), actDir: activityDir(), agentsDir: path.join(os.homedir(), "Library", "LaunchAgents"), uid: process.getuid!() });

const min = (s: number) => `${Math.round(s / 60)} 分`;
export function describe(s: DaySummary): string[] {
  const order = ["查", "记", "约", "写", "回", "邮件", "别的助手", "Jarvis", "编程", "会议", "其他", "其他网站", "Chrome 未分类"] as const;
  const out = [`${s.date} · 记录 ${min(s.recordedSeconds)}${s.pausedSeconds ? ` · 暂停 ${min(s.pausedSeconds)}` : ""} · 用了 ${s.appsUsed} 个 App · 切换 ${s.switches} 次`];
  const used = order.filter((b) => s.buckets[b]);
  if (used.length) out.push("  " + used.map((b) => `${b === "Jarvis" ? "Gohan" : b} ${min(s.buckets[b]!.seconds)}（${s.buckets[b]!.sessions} 次）`).join(" · "));
  if (s.apps?.length) out.push("  App：" + s.apps.slice(0, 8).map((a) => `${a.name} ${min(a.seconds)}`).join(" · "));
  if (s.iconHidden) out.push("  注意：菜单栏的记录图标被隐藏了");
  return out;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  const [cmd = "status", argA, argB] = process.argv.slice(2);
  const dir = activityDir();
  await retention(dir);
  switch (cmd) {
    case "status": {
      const c = await readControl(dir);
      const st = controlState(c);
      const a = await agentStatus(paths());
      console.log(`助手进程：${a.loaded ? `已安装（pid ${a.pid ?? "—"}）` : "未安装"}`);
      console.log(`自动记录：${{ on: "记录中", paused: `今天暂停（到 ${new Date(c.pausedUntil!).toLocaleTimeString("zh-CN")}）`, off: "关闭" }[st]}`);
      console.log(describe(await daySummary(dir, today())).join("\n"));
      break;
    }
    case "day":
      console.log(describe(await daySummary(dir, argA ?? today())).join("\n"));
      break;
    case "share": {
      const end = argA ?? today(), days = [];
      for (let i = 6; i >= 0; i--) { const d = new Date(`${end}T12:00:00`); d.setDate(d.getDate() - i); days.push(await daySummary(dir, d.toLocaleDateString("sv-SE"))); }
      const withData = days.filter((d) => d.hasData);
      const presence = Object.fromEntries(await Promise.all(withData.map(async (d) => [d.date, await readPresence(dir, d.date)] as const)));
      const r = gohanShare(withData, presence);
      console.log(`近 7 天（到 ${end}）Gohan 占非编程时间：${min(r.gohanSec)} / ${min(r.nonCodingSec)} = ${r.pct == null ? "—" : r.pct + "%"}`);
      break;
    }
    case "pause": case "resume": case "on": case "off":
      await setControl(dir, cmd === "pause" ? "pauseToday" : cmd, "cli");
      console.log(`好的：${{ pause: "今天暂停", resume: "恢复记录", on: "开启", off: "关闭" }[cmd]}（助手 5 秒内生效）`);
      break;
    case "delete":
      if (argA === "all" && argB !== "--yes") { console.log("删除全部记录：再加 --yes 确认"); break; }
      if (!argA) { console.log("用法：npm run activity -- delete <YYYY-MM-DD | all --yes>"); break; }
      await deleteActivity(dir, argA);
      console.log(`已删除：${argA === "all" ? "全部记录" : argA}`);
      break;
    case "install": {
      const r = await install(paths());
      console.log(r.ok ? "已安装：登录时自动启动，菜单栏出现 ● 表示正在记录。" : `安装失败：${r.error}`);
      break;
    }
    case "uninstall":
      await uninstall(paths(), undefined, { deleteData: argA === "--delete-data" });
      console.log(`已卸载${argA === "--delete-data" ? "，记录也已删除" : "（记录保留；加 --delete-data 一起删除）"}`);
      break;
    default:
      console.log("用法：npm run activity -- status | day [YYYY-MM-DD] | pause | resume | on | off | delete <day | all --yes> | install | uninstall [--delete-data]");
  }
}
