import { test } from "node:test";
import assert from "node:assert/strict";
import { lifeSide } from "../src/core/lifeSide";
import type { DayReview } from "../src/core/wikiStore";

// 30 §2.5 / direction ④ — what the wiki home's 「心情和生活」 card shows (code only, no model). Proves: only the person's own
// verbatim feelings from the last 7 days (≤5, newest first); only feeling patterns that weren't rejected; no story lines
// (coordinator 11-24: judging "life" by the lack of a project source misread work for life). Not covered here: that the card is shown only when chosen (that is the page, in a browser).

const day = (date: string, items: [string, DayReview["items"][number]["kind"], boolean?][]): DayReview =>
  ({ date, summary: "", items: items.map(([text, kind, verbatim], n) => ({ id: `i${date}${n}`, text, kind, sources: ["chat:1"], ...(verbatim !== undefined ? { verbatim } : {}) })), questions: [], answers: [], created_at: "" });

test("felt: own words only, last 7 days, newest first; feeling patterns not rejected; no story lines", () => {
  const days = [
    day("2026-04-20", [["作者说「终于不用熬到半夜」", "felt", true], ["作者说自己很累", "felt", false], ["做了一件事", "did"]]),
    day("2026-04-15", [["作者说「有点紧张」", "felt", true]]),
    day("2026-04-13", [["作者说「七天前的话」", "felt", true]]), // outside the 7 days ending 04-20
  ];
  const pat = (kind: string, status: string) => ({ id: kind + status, kind, text: `${kind}-${status}`, evidence: [], provenance: "inferred", status, origin: "w" }) as any;
  const weeks = [{ week: "2026-W16", patterns: [pat("recurring-feeling", "open"), pat("recurring-feeling", "rejected"), pat("recurring-stuck", "open")] }];
  const r = lifeSide(days, weeks, "2026-04-20");
  assert.deepEqual(r.felt.map((f) => f.text), ["「终于不用熬到半夜」", "「有点紧张」"]); // the person's words, not the review's shell
  assert.deepEqual(r.patterns.map((p) => p.text), ["recurring-feeling-open"]);
  assert.deepEqual(Object.keys(r).sort(), ["felt", "patterns"]); // no story lines
});

test("own words: only what feltVerbatim checked — quoted words (「」 “” \"\"), else the line without its 作者说 lead", async () => {
  const { ownWords } = await import("../src/core/lifeSide");
  assert.equal(ownWords("谈到广告代理公司面试时，作者说「节奏太快，全是加班」"), "「节奏太快，全是加班」");
  assert.equal(ownWords("作者说累了"), "「累了」"); // no quote: the words that were checked whole
  // review S2-3: “” and "" are quotes too — the review's framing around them is never shown
  assert.equal(ownWords("作者面试后很沮丧，觉得自己不行，说“好累”"), "「好累」");
  assert.equal(ownWords('作者说"好累"'), "「好累」");
});

