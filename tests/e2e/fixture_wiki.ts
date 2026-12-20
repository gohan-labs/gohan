// A deterministic demo wiki for tests/e2e/wiki_selftest.py: days, an entity page with a
// conflict, a story line with inferred beats, and the stored traces behind the source chips.
// No model calls, no real data — invented content. Usage: npx tsx tests/e2e/fixture_wiki.ts <dataDir>
import path from "node:path";
import { JsonWikiStore } from "../../src/core/wikiStore";
import { writeJsonAtomic } from "../../src/core/jsonFile";

const dir = process.argv[2];
if (!dir) throw new Error("usage: fixture_wiki.ts <dataDir>");
const wiki = new JsonWikiStore(path.join(dir, "wiki"));
const t = (id: string, source: string, at: string, text: string, project?: string) => ({ id, source, at, text, untrusted: source === "claude-code", ...(project ? { project } : {}) });

const days = [
  { date: "2026-10-27", items: [["did", "demo-app：修好上传端口（代理后面绑定了公网端口）", ["git:demo:aaa111", "cc:u1"]], ["decided", "决定云端版本用 Postgres", ["cc:u2"]]] },
  { date: "2026-10-28", items: [["did", "给 Acme 的岗位投递了作品集", ["cc:u3"]], ["felt", "作者说今天有点累", ["cc:u4"]]] },
  { date: "2026-10-29", items: [["did", "Acme 一面通过，约了二面", ["cc:u5"]], ["next", "二面前准备产品案例", ["cc:u6"]]] },
] as const;
const traceText: Record<string, string> = {
  "git:demo:aaa111": "commit aaa1111: fix(upload): inherit INTERNAL_PORT before PORT",
  "cc:u1": "author asked: uploads fail behind the proxy — which port does it bind?",
  "cc:u2": "author asked: 云端版本就用 Postgres 吧",
  "cc:u3": "author asked: 帮我把作品集发给 Acme",
  "cc:u4": "author asked: 今天有点累，先做完这个",
  "cc:u5": "author asked: Acme 一面过了，二面约在下周二",
  "cc:u6": "author asked: 二面前我要准备一个产品案例",
};

for (const d of days) {
  await writeJsonAtomic(path.join(dir, "wiki", "traces", `${d.date}.json`), {
    date: d.date, collectedAt: "", sources: [],
    traces: d.items.flatMap((i) => i[2].map((id) => t(id, id.split(":")[0] === "git" ? "git" : "claude-code", `${d.date}T10:00:00Z`, traceText[id]!, "demo-app"))),
  });
  await wiki.saveDay({
    date: d.date, summary: `演示：${d.date} 的一天`, created_at: "x", status: "done",
    items: d.items.map(([kind, text, sources], n) => ({ id: `i_${d.date}_${n}`, kind, text, sources: [...sources] })),
    observed: [{ text: "demo-app：1 个提交", sources: ["git:demo:aaa111"] }],
    questions: d.date === "2026-10-29" ? [{ id: "q_open", date: d.date, kind: "open", text: "二面约在周几？", expiresAt: "2026-12-31" }] : [],
    answers: [],
  });
}
// an entity page whose author-written summary contradicts a later day → a conflict + its question
await wiki.upsertPage({ title: "demo-app", type: "project", summary: "本地 JSON 存储，云端用 SQLite", timeline: [{ date: "2026-10-27", text: "修好上传端口", provenance: "inferred", sources: ["git:demo:aaa111"] }] }, "fixture");
await wiki.editPage("demo-app", { summary: "本地 JSON 存储，云端用 SQLite（我写的）" });
const pg = await wiki.upsertPage({ title: "demo-app", type: "project", origin: "nightly:2026-10-27", conflicts: [{ target: "summary", was: "本地 JSON 存储，云端用 SQLite（我写的）", now: "云端改用 Postgres", sources: ["cc:u2"], date: "2026-10-27" }] }, "fixture");
const day27 = (await wiki.getDay("2026-10-27"))!;
await wiki.saveDay({ ...day27, questions: [{ id: "q_conf", date: "2026-10-27", kind: "conflict", slug: "demo-app", conflictId: pg.conflicts![0]!.id, text: "「demo-app」上次写的是「…SQLite」，今天的记录是「云端改用 Postgres」。以哪个为准？", expiresAt: "2026-12-31" }] });
// a story line: three beats across days, all inferred
await wiki.upsertStory({ title: "申请 Acme", goal: "拿到 Acme 的 offer", origin: "nightly:2026-10-29", summary: "作者投递了作品集，一面通过，正在准备二面。", summarySources: ["cc:u3", "cc:u5"],
  beats: [["2026-10-28", "i_2026-10-28_0", "给 Acme 的岗位投递了作品集", ["cc:u3"]], ["2026-10-29", "i_2026-10-29_0", "Acme 一面通过，约了二面", ["cc:u5"]], ["2026-10-29", "i_2026-10-29_1", "二面前准备产品案例，材料在 assessment_prep/acme/acme_product_walkthrough_second_round_final_v2.md", ["cc:u6"]]]
    .map(([date, itemId, text, sources]) => ({ date: date as string, itemId: itemId as string, text: text as string, sources: sources as string[], origin: "nightly:2026-10-29" })) }, "fixture");
console.log("demo wiki written to", path.join(dir, "wiki"));
