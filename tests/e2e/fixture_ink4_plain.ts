// Fixture for tests/e2e/ink4_plain_ui.py (docs/gohan/61 step 4, B2): FICTIONAL run records and day pages in a temp data
// folder, dated relative to `today`, for what the nightly really did. No real data, no model.
// Usage: npx tsx tests/e2e/fixture_ink4_plain.ts <dataDir> <mode> <today>
//   mix            yesterday written (5 items); 2 days ago no key; 3 days ago the calendar unreadable; 4 days ago undone;
//                  9 days ago failed with HTTP 429 (outside the retry window); switched on 12 days ago
//   today-written  today's page written (3 items)
//   spoke          the person said one thing today (the assistant's log, by UTC day — the night runs with TZ=UTC)
import { promises as fs } from "node:fs";
import path from "node:path";
import { JsonWikiStore, type DayReview } from "../../src/core/wikiStore";
import { NO_ANTHROPIC_KEY, NightlyPaths, writeJsonAtomic, type RunRecord } from "../../src/core/nightly";

const [data, mode, today] = process.argv.slice(2);
if (!data || !mode || !today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("usage: fixture_ink4_plain.ts <dataDir> <mode> <today>");
const wiki = new JsonWikiStore(path.join(data, "wiki"));
const np = new NightlyPaths(data);
const day = (n: number) => { const d = new Date(`${today}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const page = (date: string, texts: string[]): DayReview =>
  ({ date, summary: `${date.slice(5)} 的一天`, items: texts.map((text, i) => ({ id: `i_${date}_${i}`, kind: "did", text, sources: [`chat:${date}:${i}`] })), questions: [], answers: [], created_at: `${date}T23:05:00`, status: "done" });
const rec = (date: string, status: RunRecord["status"], extra: Partial<RunRecord> = {}): RunRecord =>
  ({ date, runId: `run_${date}`, status, reason: "", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: `${date}T23:01:00`, ...extra });
const review = (date: string, items: number, error?: string) => ({ model: "m", fingerprint: "f", items, dropped: 0, usd: 0, at: new Date(`${date}T23:04:00`).toISOString(), ...(error ? { error } : {}) });

if (mode === "mix") {
  await writeJsonAtomic(np.config(), { enabled: true, enabledOn: day(-12) });
  await wiki.saveDay(page(day(-1), ["整理了搬家要带的书", "给房东发了退租的消息", "和小林约了周六看房", "看了两套房", "交了新房的定金"]));
  await writeJsonAtomic(np.run(day(-1)), rec(day(-1), "done", { review: review(day(-1), 5) }));
  await writeJsonAtomic(np.run(day(-2)), rec(day(-2), "collected", { review: review(day(-2), 0, NO_ANTHROPIC_KEY) }));
  await writeJsonAtomic(np.run(day(-3)), rec(day(-3), "failed", { errors: ["calendar: helper exited 1 at /tmp/fixture/calendar-day"] }));
  await writeJsonAtomic(np.run(day(-4)), rec(day(-4), "undone", { reason: "undone by the author" }));
  await writeJsonAtomic(np.run(day(-9)), rec(day(-9), "collected", { review: review(day(-9), 0, `429 {"type":"error","error":{"type":"rate_limit_error","message":"fixture"}}`) }));
} else if (mode === "today-written") {
  await wiki.saveDay(page(day(0), ["把旧自行车挂到了二手群", "决定先不买新沙发", "交了新房的定金"]));
  await writeJsonAtomic(np.run(day(0)), rec(day(0), "done", { review: review(day(0), 3) }));
} else if (mode === "spoke") {
  const utc = new Date().toISOString().slice(0, 10);
  await fs.mkdir(path.join(data, "assistant"), { recursive: true });
  await fs.appendFile(path.join(data, "assistant", `${utc}.jsonl`), JSON.stringify({ at: new Date().toISOString(), role: "user", conversationId: "s1", text: "今天又被临时加需求，有点烦。明天要把搬家清单整理完。" }) + "\n");
} else throw new Error(`unknown mode ${mode}`);
console.log(JSON.stringify({ mode, today }));
