import { createInterface } from "node:readline/promises";
import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { doctorClient } from "./core/doctor";

loadEnv();
const args = process.argv.slice(2);
async function main() {
  if (args.includes("--help")) { console.log("Gohan doctor\n  npm run doctor\n  npm run doctor -- --repair [key]\n  npm run doctor -- --repair key --yes\n只通过运行中的助理修复；不直接改数据。手动恢复项只重新验证文件。导出父目录请在设置里提供链接。"); return; }
  if (args.some((x, i) => x.startsWith("--") && !["--repair", "--yes"].includes(x))) throw new Error("未知参数，运行 npm run doctor -- --help");
  const client = await doctorClient({ dataDir: dataDir(), port: Number(process.env.PORT ?? 4321) });
  const health = await client.health();
  console.log("Gohan · 本地健康检查");
  for (const c of health.checks) console.log(`${c.ok ? "✓" : c.level === "checking" ? "…" : "!"} ${c.line}`);
  if (!args.includes("--repair")) { if (!health.ok) process.exitCode = 1; return; }
  const items = await client.repairs();
  if (!items.length) { console.log("没有需要修复的记录。"); return; }
  for (const [i, item] of items.entries()) console.log(`${i + 1}. ${item.label} [${item.key}]\n   ${item.rule}`);
  let key = args[args.indexOf("--repair") + 1]; if (key?.startsWith("--")) key = undefined;
  const tty = !!process.stdin.isTTY;
  const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    if (!key && rl) { const n = Number(await rl.question("选择要修复的一项编号：")); key = items[n - 1]?.key; }
    if (!key) throw new Error("请指定一项：npm run doctor -- --repair key；非交互执行另加 --yes");
    const item = items.find((x) => x.key === key); if (!item) throw new Error("没有这一项待修复记录");
    if (key.startsWith("exports:parent:")) throw new Error("请在设置中提供已有导出父目录的链接，或明确选择「那边没有」");
    console.log(`${item.label}：${item.rule}`);
    const confirmed = args.includes("--yes") || (rl && ["yes", "确认"].includes((await rl.question("确认执行？输入 yes 或 确认：")).trim()));
    if (!confirmed) { console.log("已取消，文件没有改动。"); return; }
    const result = await client.repair(key, item.manual ? { revalidate: true } : {});
    console.log(result.note || "检查 / 修复已完成。");
  } finally { rl?.close(); }
}
main().catch((e) => {
  console.error(e?.code === "ENOENT" || /fetch failed|ECONNREFUSED/.test(e?.message ?? "") ? "助理尚未运行。先运行 npm run serve，再运行 npm run doctor；不会直接修复数据。" : e?.message ?? "检查失败");
  process.exitCode = 1;
});
