import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { weekReport, JOBS } from "./core/baseline";
import { daySummary, gohanShare, retention, timeShare } from "./core/activity";
import { readPresence } from "./core/activityPresence";
import { activityDir, describe } from "./activity";

// `npm run baseline [-- YYYY-MM-DD]` — the baseline-week report (PLAN_DOCS §7 #2b): per job type, how
// many started in Gohan vs elsewhere (the author's daily tally), and "right first time" for actions.
loadEnv();
const end = process.argv[2] ?? new Date().toLocaleDateString("sv-SE");
const r = await weekReport(dataDir(), end);
const pct = (x: number | null) => (x == null ? "—" : `${x}%`);
console.log(`基线周报告 · ${r.days[0]!.date} → ${end}\n`);
console.log("① 次数比例（手记）：Gohan 按「一次对话」算（5 分钟内的几句算一次）；括号里是旧算法（每句算一次）");
console.log("类别   Gohan       别处·手记   从 Gohan 开始的比例");
for (const j of [...JOBS, "all"] as const) {
  const s = r.shareSessions[j], t = r.share[j];
  console.log(`${j === "all" ? "合计" : j.padEnd(2, "　")}   ${String(s.jarvis).padStart(3)}（${String(t.jarvis).padStart(3)}）  ${String(s.elsewhere).padStart(6)}      ${pct(s.pct)}（${pct(t.pct)}）`);
}
const n = r.rightFirstNew;
console.log(`\n一次做对（按定义：执行后 10 分钟内没撤销、30 分钟内没返工；只算这次更新之后的新记录）：${n.executed - n.affected}/${n.executed} = ${pct(n.pct)}${n.immature ? `（还有 ${n.immature} 个刚做的，时间没到，不算）` : ""}`);
for (const [act, a] of Object.entries(n.byAction)) console.log(`  ${act.padEnd(22)} 执行 ${a.executed}  撤销 ${a.undone}  返工 ${a.revised}${a.immature ? `  未到时间 ${a.immature}` : ""}`);
console.log("  还看不到的：没有返工检测的操作（只看撤销）、在 Gohan 以外改的（Google 日历、导出后的 Notion）、超过 30 分钟才改的、过期的会话。");
console.log(`旧记录（只算 10 分钟内撤销，偏高；和基线周可比）：${r.rightFirst.executed - r.rightFirst.undone}/${r.rightFirst.executed} = ${pct(r.rightFirst.pct)}`);
console.log(`其他（练口语、闲聊等，不计入比例）：${r.days.reduce((a, d) => a + d.jarvis.其他, 0)}`);
console.log("\n每天：" + r.days.map((d) => `${d.date.slice(5)} J${Object.entries(d.jarvis).filter(([k]) => k !== "其他").reduce((a, [, v]) => a + v, 0)}/别处${Object.values(d.elsewhere).reduce((a, v) => a + v, 0)}`).join(" · "));

// ② automatic app sensing (RFC-007): a TIME share, never mixed into ① — different unit
const act = activityDir();
await retention(act);
const auto = [];
// Chrome history is no longer read (F38): baseline-week days use their cached summaries, later days the page's own record
for (const d of r.days) auto.push(await daySummary(act, d.date));
const withData = auto.filter((s) => s.hasData);
if (!withData.length) {
  console.log("\n② 自动记录：这一周还没有数据（未安装或已关闭）。");
  console.log("提醒：本周再看一眼「屏幕使用时间」，记下每天打开最多的 5 个 App。");
} else {
  const ts = timeShare(withData);
  const m = (s: number) => `${Math.round(s / 60)} 分`;
  console.log(`\n② 自动记录（${withData.length} 天有数据）· 时间比例：Gohan 在前台 ${m(ts.jarvis)}，别处做事 ${m(ts.elsewhere)} → ${pct(ts.pct)}`);
  const presence = Object.fromEntries(await Promise.all(withData.map(async (d) => [d.date, await readPresence(act, d.date)] as const)));
  const share = gohanShare(withData, presence);
  console.log(`主要指标 · Gohan 占非编程时间：${m(share.gohanSec)} / ${m(share.nonCodingSec)} = ${pct(share.pct)}（11-06 起 Gohan 时间来自页面自己的记录；定义见 14 计划 §3）`);
  console.log("类别   别处·自动（次 / 时间）");
  for (const b of [...JOBS, "邮件", "别的助手"] as const) {
    const sec = withData.reduce((a, s) => a + (s.buckets[b]?.seconds ?? 0), 0), n = withData.reduce((a, s) => a + (s.buckets[b]?.sessions ?? 0), 0);
    console.log(`${b.padEnd(4, "　")} ${String(n).padStart(4)} 次 / ${m(sec)}`);
  }
  const avg = (f: (s: (typeof withData)[number]) => number) => Math.round(withData.reduce((a, s) => a + f(s), 0) / withData.length);
  console.log(`每天平均：用了 ${avg((s) => s.appsUsed)} 个 App（前台 ≥ 10 秒）· 切换 ${avg((s) => s.switches)} 次 · 记录 ${m(avg((s) => s.recordedSeconds))} · 暂停 ${m(avg((s) => s.pausedSeconds))}`);
  console.log("\n每天：\n" + withData.flatMap(describe).join("\n"));
  console.log("\n说明：自动记录看的是「哪个 App / 哪类网站在前台、多久」，不是「做了什么事」（开着邮箱可能只是在读）。");
  console.log("基线周的网站类别来自当时的 Chrome 记录；之后不再读取，Chrome 时间统一算「Chrome 未分类」。① 与 ② 单位不同，不能直接相比。");
}
