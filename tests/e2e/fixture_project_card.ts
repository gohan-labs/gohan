// S6 project-card fixture: an invented project «纸鹤» replayed over two nights, a story line that shares one of its
// records, an old-style project page written before cards existed, and the stored traces behind every source chip.
// No model calls, no real data. Usage: npx tsx tests/e2e/fixture_project_card.ts <dataDir>
import path from "node:path";
import { JsonWikiStore } from "../../src/core/wikiStore";
import { writeJsonAtomic } from "../../src/core/jsonFile";

const dir = process.argv[2];
if (!dir) throw new Error("usage: fixture_project_card.ts <dataDir>");
const wiki = new JsonWikiStore(path.join(dir, "wiki"));
const day = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString("sv-SE"); };
const D1 = day(2), D2 = day(1);

const traces: Record<string, [string, string]> = {
  "cc:k1": [D1, "author asked: 纸鹤要做成离线优先的记账应用"],
  "cc:k2": [D1, "author asked: 同步冲突是后写赢还是合并？还没定"],
  "git:zh:1": [D1, "commit 1a2b3c4: feat(sync): offline sync prototype"],
  "cc:k3": [D2, "author asked: 冲突用合并策略吧，边界情况再看看"],
  "git:zh:2": [D2, "commit 5d6e7f8: feat(sync): merge strategy for conflicts"],
};
for (const d of [D1, D2])
  await writeJsonAtomic(path.join(dir, "wiki", "traces", `${d}.json`), {
    date: d, collectedAt: "", sources: [],
    traces: Object.entries(traces).filter(([, [dd]]) => dd === d).map(([id, [, text]]) => ({ id, source: id.startsWith("git:") ? "git" : "claude-code", at: `${d}T10:00:00Z`, text, untrusted: !id.startsWith("git:"), project: "纸鹤" })),
  });

// night 1, then the author looks, then night 2 — so 「最近变化」 shows only night 2
await wiki.upsertPage({ title: "纸鹤", type: "project", origin: `nightly:${D1}`, summary: "离线同步原型能跑", summarySources: ["git:zh:1"],
  goal: { text: "做一个离线优先的记账应用", sources: ["cc:k1"] },
  timeline: [{ date: D1, text: "搭好离线同步原型", provenance: "inferred", sources: ["git:zh:1"] }],
  pending: [{ date: D1, text: "选同步冲突策略：后写赢还是合并", sources: ["cc:k2"] }] }, "fixture night 1");
await new Promise((r) => setTimeout(r, 10));
await wiki.markSeen("纸鹤", new Date().toISOString());
await new Promise((r) => setTimeout(r, 10));
await wiki.upsertPage({ title: "纸鹤", type: "project", origin: `nightly:${D2}`, summary: "冲突改用合并策略，原型可用", summarySources: ["cc:k3", "git:zh:2"],
  timeline: [{ date: D2, text: "冲突合并策略实现了", provenance: "inferred", sources: ["git:zh:2"] }],
  pending: [{ date: D2, text: "确认合并策略的边界情况", sources: ["cc:k3"] }] }, "fixture night 2");
// a story that shares a record with the project
await wiki.upsertStory({ title: "纸鹤的同步", goal: "同步做稳", origin: `nightly:${D2}`, beats: [
  { date: D1, itemId: "i1", text: "原型", sources: ["git:zh:1"], origin: `nightly:${D2}` },
  { date: D2, itemId: "i2", text: "合并策略", sources: ["git:zh:2"], origin: `nightly:${D2}` },
] }, "fixture");
// a project page from before cards: no goal, no pending, no lastSeenAt, nothing in the last 7 days
const old = day(40);
await writeJsonAtomic(path.join(dir, "wiki", "pages", "旧项目.json"), {
  slug: "旧项目", title: "旧项目", type: "project", summary: "很久以前的项目", summaryProvenance: "observed", summarySources: [],
  timeline: [{ id: "e_old", date: old, text: "很久以前的一条", provenance: "observed", sources: [] }], links: [], created_at: `${old}T00:00:00Z`, updated_at: `${old}T00:00:00Z`,
});
// a topic page: no card
await wiki.upsertPage({ title: "一个主题", type: "topic", summary: "主题不是项目", timeline: [{ date: D2, text: "主题条目", provenance: "inferred", sources: ["cc:k3"] }] }, "fixture");
console.log("project-card wiki written to", path.join(dir, "wiki"));
