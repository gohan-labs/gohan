// S8 source-chip fixture: an invented project «纸鹤» whose entries cite a Codex reply, a task sent through Gohan (record +
// whole answer) and a team-file change, with the stored traces behind them. No model, no real data.
// Usage: npx tsx tests/e2e/fixture_s8_sources.ts <dataDir>
import path from "node:path";
import { JsonWikiStore } from "../../src/core/wikiStore";
import { writeJsonAtomic } from "../../src/core/jsonFile";

const dir = process.argv[2];
if (!dir) throw new Error("usage: fixture_s8_sources.ts <dataDir>");
const d = new Date(); d.setDate(d.getDate() - 1);
const D = d.toLocaleDateString("sv-SE");
const FULL = "完整回答第一行\n" + "细节 ".repeat(300) + "\n<img src=x onerror=\"document.title='XSS'\"> 最后一行：END-OF-ANSWER";
await writeJsonAtomic(path.join(dir, "wiki", "traces", `${D}.json`), { date: D, collectedAt: "", sources: [], traces: [
  { id: "cx:s1:4", source: "codex", at: `${D}T09:00:00Z`, text: "Codex said: 导出做好了", untrusted: true, project: "纸鹤" },
  { id: "agent:t0000000a", source: "agent", at: `${D}T10:00:00Z`, text: "Gohan 派给 Codex 的修改任务「加导出」完成了，修改还没合并", untrusted: false, project: "纸鹤" },
  { id: "agent:t0000000a:result", source: "agent", at: `${D}T10:00:00Z`, text: "Codex answered: 完整回答第一行 细节…", full: FULL, untrusted: true, project: "纸鹤" },
  { id: `drive:f1:${D}T14:00:00.000Z`, source: "drive", at: `${D}T14:00:00Z`, text: "王小明 改了表格「报价单」（文件夹「合同」）", untrusted: true, meta: { url: "https://docs.google.com/spreadsheets/d/f1" } },
] });
const wiki = new JsonWikiStore(path.join(dir, "wiki"));
await wiki.upsertPage({ title: "纸鹤", type: "project", origin: `nightly:${D}`, timeline: [
  { date: D, text: "Codex 做好导出", provenance: "inferred", sources: ["cx:s1:4"] },
  { date: D, text: "导出任务完成，修改未合并", provenance: "inferred", sources: ["agent:t0000000a", "agent:t0000000a:result"] },
] }, "fixture");
await wiki.upsertPage({ title: "纸鹤", type: "project", origin: `drive:${D}`, timeline: [
  { date: D, text: "团队资料：王小明改了「报价单」", provenance: "observed", sources: [`drive:f1:${D}T14:00:00.000Z`], derivedFrom: "untrusted" },
] }, "fixture");
console.log(D);
