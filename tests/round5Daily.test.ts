import { test } from "node:test";
import assert from "node:assert/strict";
import { DAILY_SYSTEM, reviewDay, type ParseCall } from "../src/core/dailyReview";
import type { DayTraces, Trace } from "../src/core/traces";

// 35 §2 (coordinator 11-26, 2a): call A writes a request together with its result as ONE item — the result — when a reply or
// a commit says plainly it is done; a reply that only says it will be done is not a result. Proves: the rule is in A's prompt
// with both halves; the citation rule is unchanged (the line is still there, and cite-or-drop still strips an unknown id and
// drops an item left with none). Does not prove what a real model writes — that is the paid eval's job (mem-05).

test("A's prompt: a request and its result → one item with the result, citing both; a promise is not a result", () => {
  assert.match(DAILY_SYSTEM, /A request and its result: when the author asked for something and a reply or a commit in these traces says plainly that it is DONE/);
  assert.match(DAILY_SYSTEM, /write ONE item with the result — what was done, not the request/);
  assert.match(DAILY_SYSTEM, /citing both the request and that reply or commit/);
  assert.match(DAILY_SYSTEM, /A reply that only says it will be done \("我来改", "稍后处理", "I'll update it"\) is not a result: write the item as you otherwise would\./);
});

test("the citation rule is unchanged: the prompt line, and cite-or-drop on the model's output", async () => {
  assert.match(DAILY_SYSTEM, /- every item's sources = the bracketed trace ids that directly support it \(copy them exactly, without brackets\)\. An item you cannot cite does not belong on the page\./);
  const D = "2026-03-13";
  const tr = (id: string, text: string): Trace => ({ id, source: "claude-code", at: `${D}T15:00:00.000Z`, text, untrusted: true, meta: { session: "s12" } });
  const day: DayTraces = { date: D, collectedAt: "", sources: [], traces: [tr("cc:s12-a0", "author asked: changelog 里写清楚改名"), tr("cc:s12-r0", "Claude said: changelog 已更新。")] };
  const call: ParseCall = (async () => ({ parsed: { noteworthy: true, summary: "s", entities: [], items: [
    { text: "changelog 已更新：写清了改名", kind: "did", sources: ["cc:s12-a0", "cc:s12-r0", "cc:made-up"] },
    { text: "没有出处的结果", kind: "did", sources: ["cc:made-up"] },
  ] }, usage: { input_tokens: 0, output_tokens: 0 } })) as any;
  const { draft } = await reviewDay(day, { pageTitles: [], about: [], trashed: [] }, call, "fake");
  assert.equal(draft.items.length, 1);
  assert.deepEqual(draft.items[0]!.sources, ["cc:s12-a0", "cc:s12-r0"]);
});
