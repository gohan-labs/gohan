// Fixture for tests/e2e/ink6_words_ui.py (docs/gohan/61 step 6, 6a): one FICTIONAL person's conversation log and 烂笔头 in
// a temp data folder, dated relative to `today` in the machine's time zone. No real data, no model.
// Usage: npx tsx tests/e2e/fixture_ink6.ts <dataDir> <today>
//   - day A (yesterday): 60 lines of her own (09:00:00, then a minute apart) with Gohan's replies in between; its page has
//     four items: one from her 1st line, one from her 12th (inside the fold), one from a Gohan reply, one from a line of
//     hers that is no longer in the log (only the night's stored record says it was hers)
//   - day E (3 days ago): excluded by 「今晚先别写」 (skippedDays); a page whose item came from a line of hers
//   - day C (2 days ago): a page whose items point at day A's 30th line and at day E's line
//   - a topic page 「搬家」 with an entry from day A's 5th line, and one from day G (6 days ago: no log file around it, no
//     day page — only the night's stored record says the line was hers)
// Prints {A, C, E, G, anchors: {first, twelfth, fifth, thirtieth, fiftyfifth}} (anchors are local HHMMSS, as the server gives).
import path from "node:path";
import { promises as fs } from "node:fs";
import { JsonWikiStore, type DayReview } from "../../src/core/wikiStore";
import { writeJsonAtomic } from "../../src/core/jsonFile";

const [data, today] = process.argv.slice(2);
if (!data || !today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("usage: fixture_ink6.ts <dataDir> <today>");
const day = (n: number) => { const d = new Date(`${today}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const A = day(-1), C = day(-2), E = day(-3), G = day(-6); // G: no log and no day page — only a stored record (B4: gone, S3-13)
const CONV = "conv-e2e-SECRET";
const iso = (d: string, h: number, m: number, s = 0) => new Date(`${d}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`).toISOString();
const anchor = (d: string, h: number, m: number) => `${String(h).padStart(2, "0")}${String(m).padStart(2, "0")}00`;

const SAID = ["早上先把搬家的箱子数了一遍", "一共十二个箱子", "书最重，要分开装", "给房东发了退租的消息", "小林说周六可以来帮忙"];
const lines: Record<string, unknown>[] = [];
const at = (i: number) => ({ h: 9 + Math.floor(i / 60), m: i % 60 }); // 09:00, 09:01, …
for (let i = 0; i < 60; i++) {
  const { h, m } = at(i);
  lines.push({ role: "user", conversationId: CONV, at: iso(A, h, m), text: i < SAID.length ? SAID[i] : `第 ${i + 1} 句：今天的虚构的话` });
  lines.push({ role: "assistant", conversationId: CONV, at: iso(A, h, m, 20), text: `GOHAN-REPLY-${i + 1} 好的` });
}
lines.push({ role: "user", conversationId: CONV, at: iso(E, 20, 0), text: "这天的话不该出现" });
const byUtc = new Map<string, string[]>();
for (const l of lines) { const f = String(l.at).slice(0, 10); byUtc.set(f, [...(byUtc.get(f) ?? []), JSON.stringify(l)]); }
await fs.mkdir(path.join(data, "assistant"), { recursive: true });
for (const [f, ls] of byUtc) await fs.writeFile(path.join(data, "assistant", `${f}.jsonl`), ls.join("\n") + "\n");

const src = (d: string, h: number, m: number, s = 0) => `chat:${CONV}:${iso(d, h, m, s)}`;
const GONE = src(A, 22, 30); // hers, cleaned out of the log: only the stored record says so
await writeJsonAtomic(path.join(data, "wiki", "traces", `${A}.json`), { date: A, collectedAt: "", sources: [], traces: [
  { id: GONE, source: "assistant", at: iso(A, 22, 30), text: "author said: 晚上又想了想", untrusted: false },
  { id: src(A, 9, 2, 20), source: "assistant", at: iso(A, 9, 2, 20), text: "assistant replied: GOHAN-REPLY-3 好的", untrusted: false },
] });
const GG = src(G, 10, 0); // hers, on a day whose log is not on this computer at all, and which has no day page
await writeJsonAtomic(path.join(data, "wiki", "traces", `${G}.json`), { date: G, collectedAt: "", sources: [], traces: [
  { id: GG, source: "assistant", at: iso(G, 10, 0), text: "author said: 很早以前说的一句", untrusted: false },
] });
await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true, skippedDays: [E] });

const wiki = new JsonWikiStore(path.join(data, "wiki"));
const page = (date: string, items: DayReview["items"]) => ({ date, summary: `${date.slice(5)} 的一天`, items, questions: [], answers: [], created_at: `${date}T23:05:00`, status: "done" }) as DayReview;
await wiki.saveDay(page(A, [
  { id: "i_a1", kind: "did", text: "数了搬家的箱子", sources: [src(A, 9, 0)] },
  { id: "i_a2", kind: "did", text: "想好了第十二句的事", sources: [src(A, 9, 11)] },
  { id: "i_a3", kind: "learned", text: "书要分开装", sources: [src(A, 9, 2, 20)] },
  { id: "i_a4", kind: "next", text: "晚上又想了想", sources: [GONE] },
]));
await wiki.saveDay(page(C, [
  { id: "i_c1", kind: "did", text: "回头看了昨天第三十句", sources: [src(A, 9, 29)] },
  { id: "i_c2", kind: "did", text: "那天先别写的事", sources: [src(E, 20, 0)] },
]));
await wiki.saveDay(page(E, [{ id: "i_e1", kind: "did", text: "先别写的一天", sources: [src(E, 20, 0)] }]));
await wiki.upsertPage({ title: "搬家", type: "topic", summary: "在准备搬家。", timeline: [{ date: A, text: "小林周六来帮忙", provenance: "inferred", sources: [src(A, 9, 4)] }, { date: G, text: "很早以前就想搬", provenance: "inferred", sources: [GG] }] }, "fixture");
console.log(JSON.stringify({ A, C, E, G, conv: CONV, anchors: { first: anchor(A, 9, 0), twelfth: anchor(A, 9, 11), fifth: anchor(A, 9, 4), thirtieth: anchor(A, 9, 29), fiftyfifth: anchor(A, 9, 54) } }));
