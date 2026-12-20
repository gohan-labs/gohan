// Fixture for tests/e2e/ink5_three_col_ui.py (docs/gohan/61 step 5): one FICTIONAL person's 烂笔头 in a temp data folder,
// dated relative to `today`. No real data, no model. Usage: npx tsx tests/e2e/fixture_ink5.ts <dataDir> <today>
//   - eight day pages Gohan wrote, NOT next to each other: 1, 2, 5, 9, 30 and 70 days ago, and 400 and 500 days ago
//     (an earlier year); a day 3 days ago holding only the person's answer (not a diary day)
//   - five open questions: 「open」 ones on the days 2, 9 and 30 days ago, and two 「pending」 ones about the project page
//     「搬家清单」 (asked 1 day ago)
//   - the night 4 days ago ran without an AI key (an alert line: 「…的日记没写成：没找到 AI 密钥…」); switched on 12 days ago
import path from "node:path";
import { JsonWikiStore, pendingId, type DayReview } from "../../src/core/wikiStore";
import { NO_ANTHROPIC_KEY, NightlyPaths, writeJsonAtomic, type RunRecord } from "../../src/core/nightly";

const [data, today] = process.argv.slice(2);
if (!data || !today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("usage: fixture_ink5.ts <dataDir> <today>");
const wiki = new JsonWikiStore(path.join(data, "wiki"));
const np = new NightlyPaths(data);
const day = (n: number) => { const d = new Date(`${today}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const TEXT = ["整理了搬家要带的书", "给房东发了退租的消息", "和小林约了周六看房", "看了两套房，第二套离公司近", "决定先不买新沙发", "把旧自行车挂到了二手群", "交了新房的定金", "去宜家量了书架的尺寸"];
const OFFSETS = [-1, -2, -5, -9, -30, -70, -400, -500];
const question = (date: string, id: string, text: string) => ({ id, date, kind: "open" as const, text, expiresAt: "2099-01-01" });
const QS: Record<number, ReturnType<typeof question>[]> = {
  [-2]: [question(day(-2), "q_ink5_two", "周六看房约在几点？")],
  [-9]: [question(day(-9), "q_ink5_nine", "旧自行车卖出去了吗？")],
  [-30]: [question(day(-30), "q_ink5_thirty", "书架最后买了哪一款？")],
};
const dates: string[] = [];
for (const [n, off] of OFFSETS.entries()) {
  const d = day(off);
  dates.push(d);
  await wiki.saveDay({ date: d, summary: `${d.slice(5)} 的一天`, items: [{ id: `i_${n}`, kind: "did", text: TEXT[n]!, sources: [`chat:${d}:1`] }],
    questions: QS[off] ?? [], answers: [], created_at: `${d}T23:05:00`, status: "done" } as DayReview);
}
// only the person's answer is left on this day (after an undo): not a diary day
await wiki.saveDay({ date: day(-3), summary: "", items: [], questions: [], answers: [{ question: "周六几点看房？", answer: "上午十点", at: `${day(-3)}T20:00:00` }], created_at: `${day(-3)}T23:05:00`, status: "done" } as DayReview);

// a project page with a 等我处理 that looks done, asked about 1 day ago
// (two of them: one answered on its page at 1440, one in one column at 390)
const PENDING = "把旧书打包送去回收站", PENDING2 = "给新家的宽带办过户";
await wiki.upsertPage({ title: "搬家清单", type: "project", origin: "seed", summary: "搬到离公司近的新家。", pending: [{ date: day(-2), text: PENDING, sources: ["chat:x:1"] }, { date: day(-2), text: PENDING2, sources: ["chat:x:2"] }] }, "fixture");
const pid = pendingId("搬家清单", PENDING), pid2 = pendingId("搬家清单", PENDING2);
await wiki.askPendingDone("搬家清单", pid, day(-1), `nightly:${day(-1)}`);
await wiki.askPendingDone("搬家清单", pid2, day(-1), `nightly:${day(-1)}`);
const d1 = (await wiki.getDay(day(-1)))!;
const pq = (id: string, p: string, text: string) => ({ id, date: day(-1), kind: "pending" as const, slug: "搬家清单", pendingId: p, text: `「搬家清单」的待办「${text}」看起来已经完成了。要关掉吗？`, expiresAt: "2099-01-01" });
await wiki.saveDay({ ...d1, questions: [pq("q_ink5_pending", pid, PENDING), pq("q_ink5_pending2", pid2, PENDING2)] } as DayReview);

// the nightly: on since 12 days ago; 4 days ago it ran without an AI key
const rec = (date: string, extra: Partial<RunRecord>): RunRecord =>
  ({ date, runId: `run_${date}`, status: "collected", reason: "", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: `${date}T23:01:00`, ...extra });
await writeJsonAtomic(np.config(), { enabled: true, enabledOn: day(-12) });
await writeJsonAtomic(np.run(day(-4)), rec(day(-4), { review: { model: "m", fingerprint: "f", items: 0, dropped: 0, usd: 0, at: new Date(`${day(-4)}T23:04:00`).toISOString(), error: NO_ANTHROPIC_KEY } } as Partial<RunRecord>));
console.log(JSON.stringify({ today, dates, answersOnly: day(-3), pendingId: pid }));
