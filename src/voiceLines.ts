import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { providerStore } from "./core/connections";
import { loadEnv, projectRoot } from "./core/env";
import { dataDir } from "./core/ingest";
import { HOLD_USD, VOICE_LINES_CAP_USD, VOICE_LINES_GROUP, VOICE_LINES_MODEL, VOICE_LINES_VOICE, generateVoiceLines, parseLines } from "./core/voiceLines";
import { budgetLedger, openBudgetGroup } from "./core/wp1cLedger";

// npm run exp:voice-lines            shows what would be made: no key is read, nothing is sent or written
// npm run exp:voice-lines -- --run   PAID (about one cent): makes every clip, checks them, then replaces them all.
//                                    Needs WP1C_BUDGET_LEDGER (absolute path of the spending ledger, with the group below);
//                                    without it the run stops before any key is read or anything is sent.
// The key comes from the environment or .env, then from the Keychain, like the assistant's own. It is never printed.

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--run")) { console.error("Usage: npm run exp:voice-lines [-- --run]"); process.exit(1); }
const dir = path.join(projectRoot(), "src/web/voice-lines");

if (!args.length) {
  const lines = parseLines(await fs.readFile(path.join(dir, "lines.json"), "utf8"));
  console.log(`空跑：不读密钥、不联网、不改文件。\nOpenAI ${VOICE_LINES_MODEL}，声音 ${VOICE_LINES_VOICE}，共 ${lines.length} 段：`);
  for (const l of lines) console.log(`  ${l.file}  ${l.text}`);
  console.log(`每段先占 $${HOLD_USD}，上限 $${VOICE_LINES_CAP_USD}（预算组 ${VOICE_LINES_GROUP}）。真的生成要加 -- --run`);
} else {
  let ledgerFile: string;
  try { ledgerFile = budgetLedger(); }
  catch (e) { console.error(`没有开始：${(e as Error).message}`); process.exit(1); }
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-voice-lines-"));
  try {
    const ledger = await openBudgetGroup(VOICE_LINES_GROUP, VOICE_LINES_CAP_USD, ledgerFile);
    loadEnv();
    const apiKey = process.env.OPENAI_API_KEY?.trim() || (await (await providerStore(dataDir())()).get("openai"))?.trim();
    if (!apiKey) throw new Error("没有找到 OpenAI 密钥（环境变量、.env、钥匙串都没有）");
    const r = await generateVoiceLines({ dir, staging, apiKey, ledger, log: (l) => console.log(l) });
    console.log(`完成：${r.clips.length} 段都已替换，并写了 PROVENANCE.md。本次估价 $${r.spentUsd.toFixed(4)}，账本累计 $${r.ledgerUsd.toFixed(4)}。`);
    await fs.rm(staging, { recursive: true, force: true });
  } catch (e) {
    console.error(`没有完成：${(e as Error).message}`);
    console.error(`已经收到的片段（如果有）在 ${staging}`);
    process.exitCode = 1;
  }
}
