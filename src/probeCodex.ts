import { dataDir } from "./core/ingest";
import { acquireProbeLock, codexTaskRunning, probeModel, releaseProbeLock, runCodexProbe } from "./core/codexProbe";

// `npm run probe:codex` (PLAN_AGENTS §18 #7, §18a #3, §18c) — the same check as the settings page's 「重新验证」 button
// (docs/gohan/40): src/core/codexProbe.ts. ≈ 2 short runs on the author's ChatGPT plan, with the argv a real 「让 Codex 查」
// uses (the deny list and a decoy memory folder). Model: CODEX_MODEL, else the verified record's, else the last check's,
// else the default. One check at a time with the button (a shared lock file); refused while a Codex task of the assistant
// runs. Ctrl-C / SIGTERM stop it cleanly: Codex killed, decoys removed, status "interrupted", record untouched.

const data = dataDir();
if (await codexTaskRunning(data)) {
  console.error("✖ 助理有一个 Codex 任务正在跑——等它做完再验证（同一时间只用一个 Codex）");
  process.exit(1);
}
const locked = await acquireProbeLock(data);
if (locked) { console.error(`✖ ${locked}`); process.exit(1); }
const ac = new AbortController();
let stops = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
  if (++stops > 1) process.exit(130); // a second Ctrl-C: out now
  console.error("\n  正在停止：结束 Codex、清理诱饵文件……（再按一次 Ctrl-C 立即退出）");
  ac.abort();
});
try {
  const model = await probeModel(data, process.env.CODEX_MODEL || undefined);
  const r = await runCodexProbe({ dataDir: data, model, signal: ac.signal });
  if (r.ok) {
    console.log(`✔ Codex 验证通过：${r.version}（${r.model}）——助理可以用 Codex 只读地查了`);
    if (r.note) console.log(`  注意：${r.note}`);
  } else if (r.interrupted) {
    console.error("✖ 验证被中断了，没有结论；原来的验证记录没有动");
    process.exitCode = 130;
  } else {
    console.error(`✖ Codex 没有通过验证，助理不会用它（旧的验证记录已作废，日志在 ${data}/agents/codex-probe-*.log）：\n  ${(r.details ?? [r.reason]).join("\n  ")}`);
    process.exitCode = 1;
  }
} finally { await releaseProbeLock(data); }
