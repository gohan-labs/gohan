// Fixture for tests/e2e/ink7_week_ui.py (docs/gohan/61 step 7, B1): one FICTIONAL person's 烂笔头 in a temp data folder,
// dated relative to `today`. No real data, no model. Usage: npx tsx tests/e2e/fixture_ink7.ts <dataDir> <today>
//   - the last week that ended (「上周」): day pages on its Monday and Wednesday (Wednesday with one open question), each item resting on the person's own
//     line stored for that day; its record is done with two patterns — a plain one, and one whose words carry markup
//     (<img onerror>) that must show as text;
//   - the week before it: one pattern (the earlier-week card keeps only this week);
//   - the nightly switched on 30 days ago (the test's fake launchd says it is installed).
import path from "node:path";
import { JsonWikiStore, type DayReview } from "../../src/core/wikiStore";
import { NightlyPaths, writeJsonAtomic } from "../../src/core/nightly";
import { weekDays, weekOf, type Pattern, type WeekPatterns } from "../../src/core/weeklyPatterns";
import type { DayTraces } from "../../src/core/traces";

const [data, today] = process.argv.slice(2);
if (!data || !today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("usage: fixture_ink7.ts <dataDir> <today>");
const wiki = new JsonWikiStore(path.join(data, "wiki"));
const np = new NightlyPaths(data);
const shift = (d: string, n: number) => { const x = new Date(`${d}T12:00:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString("sv-SE"); };
const week = weekOf(shift(today, -7));
const earlier = weekOf(shift(weekDays(week)[0]!, -7));
const [mon, , wed] = weekDays(week);
const [emon, , ewed] = weekDays(earlier);

async function day(date: string, items: [string, string][], questions: DayReview["questions"] = []) {
  const id = (n: number) => `chat:c_${date}:${date}T1${n}:00:00.000Z`;
  await writeJsonAtomic(np.traces(date), { date, collectedAt: "", sources: [], traces: items.map(([, text], n) => ({ id: id(n), source: "assistant", at: `${date}T1${n}:00:00.000Z`, text: `author said: ${text}`, untrusted: false })) } satisfies DayTraces);
  await wiki.saveDay({ date, summary: `${date.slice(5)} 的一天`, summarySources: [], items: items.map(([iid, text], n) => ({ id: iid, kind: "did", text, sources: [id(n)] })), observed: [], questions, answers: [], status: "done", created_at: `${date}T23:05:00` } as DayReview);
}
await day(mon!, [["i_m1", "又来了临时需求"], ["i_m2", "晚上 11 点还在改登录页"]]);
// B3 (brief §6.5): one open question, so 「等你回 1 →」 shows above 「上周」 in three columns
await day(wed!, [["i_w1", "临时需求又插进来"], ["i_w2", "改登录页到很晚"]], [{ id: "q_e2e_open", date: wed!, kind: "open", text: "临时需求一般是谁提的？", expiresAt: shift(today, 30) } as DayReview["questions"][number]]);
await day(emon!, [["i_e1", "看了两套房"]]);
await day(ewed!, [["i_e2", "又去看了一套房"]]);

const LINE_A = "你两次提到临时需求插进来。";
const LINE_B = "你两次改登录页改到很晚 <img src=x onerror=\"window.__pwned=1\">。";
const LINE_E = "那一周你看了三套房。";
const pt = (id: string, w: string, text: string, ev: [string, string][]): Pattern =>
  ({ id, kind: "other", text, evidence: ev.map(([date, itemId]) => ({ date, itemId })), provenance: "inferred", status: "open", origin: `weekly:${w}` });
const rec = (w: string, patterns: Pattern[]): WeekPatterns => ({ week: w, status: "done", attempts: 1, runId: "wk_fixture_abc", model: "m", created_at: "", patterns });
await writeJsonAtomic(path.join(data, "wiki", "patterns", `${week}.json`), rec(week, [pt("pt_e2e_a", week, LINE_A, [[mon!, "i_m1"], [wed!, "i_w1"]]), pt("pt_e2e_b", week, LINE_B, [[mon!, "i_m2"], [wed!, "i_w2"]])]));
await writeJsonAtomic(path.join(data, "wiki", "patterns", `${earlier}.json`), rec(earlier, [pt("pt_e2e_e", earlier, LINE_E, [[emon!, "i_e1"], [ewed!, "i_e2"]])]));
await writeJsonAtomic(np.config(), { enabled: true, enabledOn: shift(today, -30) });
console.log(JSON.stringify({ today, week, from: weekDays(week)[0], to: weekDays(week)[6], mon, wed, earlierFrom: weekDays(earlier)[0], earlierWeek: earlier, lineA: LINE_A, lineB: LINE_B, lineE: LINE_E }));
