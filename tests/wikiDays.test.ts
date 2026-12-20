import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pickLatest, answersHtml, hasReview } from "../src/web/wikiDays.js";

// docs/gohan/26 (review S2): after an undo the newest day can hold only the author's answers. Proves: the home card picks
// the newest day Gohan actually reviewed; a day page shows the author's answers (escaped); wiki.js renders with both.
// Does NOT prove the browser layout — that is a separate silent check (see 26 §11).

const review = (date: string) => ({ date, summary: `复盘 ${date}`, items: [{ id: "i", text: "x", kind: "did", sources: [] }], questions: [], answers: [] });
const answersOnly = (date: string) => ({ date, summary: "", items: [], observed: [], questions: [{ id: "q1", date, text: "修好了吗？", kind: "open" }], answers: [{ questionId: "q1", question: "修好了吗？", answer: "修好了", at: "t" }] });

test("26 T7: 「最近的复盘」 is the newest REVIEWED day; an answers-only day (after an undo) is not it, but stays reachable under 更早", () => {
  const days = [answersOnly("2026-10-30"), review("2026-10-29"), review("2026-10-28")];
  const { latest, older } = pickLatest(days);
  assert.equal(latest?.date, "2026-10-29", "the newest day with a summary or items");
  assert.deepEqual(older.map((d) => d.date), ["2026-10-30", "2026-10-28"]);
  assert.equal(pickLatest([answersOnly("2026-10-30")]).latest, null);
  assert.equal(pickLatest([]).latest, null);
  assert.equal(hasReview({ summary: "只有概述", items: [] }), true);
  assert.equal(hasReview({ summary: "  ", items: [] }), false);
});

test("26 T8: a day page shows the author's answers with their questions, escaped; nothing when there are none", () => {
  const h = answersHtml(answersOnly("2026-10-30"));
  assert.match(h, /修好了吗？[\s\S]*修好了/, "the question and the author's answer");
  assert.match(h, /你的回答/);
  assert.equal(answersHtml(review("2026-10-29")), "");
  const x = answersHtml({ answers: [{ question: "<b>q</b>", answer: "<script>a</script>", at: "t" }] });
  assert.ok(!x.includes("<script>") && x.includes("&lt;script&gt;"), "escaped");
});

test("26 T9: wiki.js renders the home card and day pages with these helpers", async () => {
  const src = await fs.readFile(path.join(import.meta.dirname, "..", "src", "web", "wiki.js"), "utf8");
  assert.match(src, /import \{[^}]*pickLatest[^}]*answersHtml[^}]*\} from "\/wikiDays\.js"/);
  // 61 step 5: the middle column's default day — the newest one pickLatest gives (「更早」 went to the left column)
  assert.match(src, /const \{ latest \} = pickLatest\(data\.days\)/, "home uses pickLatest");
  assert.match(src, /function dayBody[\s\S]*?answersHtml\(d\)[\s\S]*?return h;/, "dayBody shows the answers");
});
