import path from "node:path";
import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { firstSoundTable, readVoiceRows } from "./core/voiceDiag";
import { readUsageLines, summarize, timingTable, timingByModel, type Stat } from "./core/usage";

// `npm run usage [-- --days 7]` — PLAN_RELIABILITY R3: how big chat turns get (counts only). Read after a week before
// deciding on 「限制对话历史长度」 / a cache breakpoint on the history (以后).
loadEnv();
const i = process.argv.indexOf("--days");
const n = Math.max(1, Math.min(60, Number(i >= 0 ? process.argv[i + 1] : 7) || 7));
const days = Array.from({ length: n }, (_, k) => new Date(Date.now() - (n - 1 - k) * 86400000).toISOString().slice(0, 10));
if (process.argv.includes("--timing")) {
  // PLAN_IMPROVE §11 0.1: where a turn's time goes. `--since <ISO time>` keeps one cohort (e.g. one timing run).
  const si = process.argv.indexOf("--since");
  const since = si >= 0 ? Date.parse(process.argv[si + 1] ?? "") : NaN;
  const ls = (await readUsageLines(path.join(dataDir(), "usage"), days)).filter((l) => !Number.isFinite(since) || Date.parse(l.at) >= since);
  if (process.argv.includes("--by-model")) {
    console.log("按模型的计时统计（毫秒；速度只统计成功且有计时的轮次）\n");
    for (const g of timingByModel(ls)) {
      console.log(`${g.model ?? "未记录模型（历史数据，不推断归属）"} · 总计 ${g.turns} · 成功 ${g.ok} / 失败 ${g.failed} / 停止 ${g.stopped} / 超时 ${g.timeout}`);
      console.log(`  计时样本 ${g.timing.turns} · route 中位 ${g.timing.route.median} · p90 ${g.timing.route.p90} · 模型占比 ${g.timing.modelShare ?? "—"}%`);
    }
    console.log("\n这是观测统计，不是受控模型 A/B 验收；场景、工具、历史长度和冷/热缓存必须另行对齐。失败/超时不能计作快速成功。");
    process.exit(0);
  }
  const t = timingTable(ls);
  const f = (s: Stat) => (s.n ? `${String(s.median).padStart(6)} ${String(s.p90).padStart(6)} ${String(s.max).padStart(6)}  (${s.n})` : "     —");
  console.log(`每轮时间分布（毫秒）· ${t.turns} 轮带计时${Number.isFinite(since) ? ` · 自 ${new Date(since).toISOString()}` : ""}\n`);
  console.log("步骤                 中位    p90    最大  (次数)");
  const row = (k: string, s: Stat) => console.log(`${k.padEnd(18)} ${f(s)}`);
  row("整轮 route", t.route); row("排队 queue", t.queue); row("准备 build", t.build);
  row("第一次模型调用", t.firstAttempt); row("之后的模型调用", t.laterAttempts); row("每轮调用次数", t.attemptsPerTurn);
  row("工具合计", t.toolsTotal);
  for (const [k, v] of Object.entries(t.tools).sort()) row(`  · ${k}`, v);
  row("收尾 after", t.after); row("未解释 remainder", t.remainder);
  // 63 step 0: older records have none of these → "—"
  console.log(`\n第一次模型调用的开头（63 第 0 步之后的记录才有首个文字、缓存按次）`);
  row("首个内容", t.firstContent); row("首个文字", t.firstText); row("思考（文字−内容）", t.thinking);
  row("缓存命中%·第一次", t.cacheHitFirst); row("缓存命中%·之后", t.cacheHitLater);
  console.log("  首个内容可能是看不见的思考；缓存命中% = 该次调用的缓存读取 ÷ 该次全部输入");
  console.log(`\n模型调用占整轮时间：${t.modelShare == null ? "—" : t.modelShare + "%"}`);
  const e = t.earlyRead;
  console.log(`\n边写边念的依据（11-09 之后的记录才有第一句时间）`);
  row("第一句写好", t.firstSentence);
  console.log("  从服务器收到文字算，不含语音识别；只统计不带工具、没有改动任务在进行的轮次");
  console.log(`  不带工具的回复 ${e.noToolTurns} 轮，其中长回复（≥201 token）${e.longReplies} 轮`);
  console.log(`  工具前写了两句以上 ${e.multiSentenceBeforeTool} 轮 · 被“已完成”规则挡下 ${e.falseClaimsHeld} 句 · 有改动任务在进行 ${e.liveTurns} 轮`);
  // docs/gohan/15 §9: the page's own clock, numbers only (voice-diag)
  const vs = (await readVoiceRows(dataDir(), days)).filter((r) => !Number.isFinite(since) || Date.parse(String(r.at)) >= since);
  const v = firstSoundTable(vs);
  console.log(`\n说完到听到第一个字（页面记录；11-24 之后的记录才有）`);
  row("全部", v.all); row("  · 自动判断说完", v.auto); row("  · 点发送", v.key); row("  · 打断后", v.barge);
  row("自动模式等静音", v.endWaitAuto);
  console.log(`  语音轮 ${v.voiceTurns} · 成功 ${v.ok}（有这项计时 ${v.timed}，旧记录没有 ${v.untimedOk}）· 没成功朗读 ${v.notOk}（不计时）`);
  console.log("  起点：最后一个有声帧（自动）、点发送的时间（手动）；终点：第一段声音开始播放，不含扬声器/蓝牙的输出延迟");
  process.exit(0);
}
const rows = await summarize(path.join(dataDir(), "usage"), days);
const k = (x: number) => (x >= 10000 ? `${Math.round(x / 1000)}k` : String(x));
const kb = (x: number) => `${Math.round(x / 1024)} KB`;
const pct = (x: number | null) => (x == null ? "—" : `${x}%`);
console.log(`每轮发给模型多少 token · 最近 ${n} 天（只有聊天轮次；工具内部的搜索、起草和每晚整理不在内）\n`);
console.log("日期        轮数  失败/停止  输入·中位  p90    最大   第1-5轮  第6-15轮  第16+轮   最大历史           工具结果占比  缓存命中");
for (const r of rows) {
  if (!r.turns) { console.log(`${r.day}  —`); continue; }
  const b = r.byTurnNo;
  const cell = (x: { turns: number; medianIn: number }) => (x.turns ? `${k(x.medianIn)}(${x.turns})` : "—");
  console.log(`${r.day}  ${String(r.turns).padStart(4)}  ${String(r.failed).padStart(3)}/${String(r.stopped).padEnd(5)}  ${k(r.inTotal.median).padStart(8)}  ${k(r.inTotal.p90).padStart(5)}  ${k(r.inTotal.max).padStart(5)}  ${cell(b["1-5"]).padStart(8)}  ${cell(b["6-15"]).padStart(8)}  ${cell(b["16+"]).padStart(8)}  ${(r.maxHistoryMessages + " 条 / " + kb(r.maxHistoryBytes)).padEnd(16)}  ${pct(r.toolResultShare).padStart(10)}  ${pct(r.cacheReadShare).padStart(6)}`);
}
console.log("\n说明：输入 = 未缓存 + 缓存读取 + 缓存写入；括号里是轮数。缓存命中低、且越往后越大 → 先考虑给对话历史加缓存断点；工具结果占比高 → 先压缩旧的工具结果。");
