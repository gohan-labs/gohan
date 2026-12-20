import { test } from "node:test";
import assert from "node:assert/strict";
import { DAILY_SYSTEM, DailySchema, reviewDay, type ParseCall } from "../src/core/dailyReview";
import { dayReviewFrom } from "../src/core/wikiMerge";
import { weekItems } from "../src/core/weeklyPatterns";
import type { DayTraces, Trace } from "../src/core/traces";

// 30 §2.1 (WP-M step 2): call A gains an `outcome` kind, and code marks each felt item verbatim or not (the author's quoted
// words found in a cited record). Proves with a scripted fake model on fictional traces: the schema takes `outcome`; the
// prompt asks for it and for quoted feelings; verbatim is computed by code (not trusted from the model), kept on the saved
// day, and is what the weekly feeling patterns use. Does not prove what a real model writes.

const D = "2026-04-07";
const tr = (id: string, text: string): Trace => ({ id, source: "assistant", at: `${D}T17:30:00.000Z`, text, untrusted: false, meta: { session: "c2" } });
const DAY: DayTraces = { date: D, collectedAt: "", sources: [], traces: [
  tr("chat:c2:1", "author said: Pinecrest 一面结束了"),
  tr("chat:c2:2", "author said: 面完特别累，有点怀疑自己"),
  tr("chat:c2:3", "author said: Harbor Studio 给了 offer！"),
] };
const fake = (items: unknown[]): ParseCall => (async () => ({ parsed: { noteworthy: true, summary: "s", items, entities: [] }, usage: { input_tokens: 0, output_tokens: 0 } })) as any;
const CTX = { pageTitles: [], about: [], trashed: [] };

test("schema and prompt: `outcome` is a kind; feelings are asked for in the author's quoted words", () => {
  assert.ok(DailySchema.safeParse({ noteworthy: true, summary: "", items: [{ text: "收到 offer", kind: "outcome", sources: ["x"] }], entities: [] }).success);
  assert.match(DAILY_SYSTEM, /outcome = something came to a RESULT/);
  assert.match(DAILY_SYSTEM, /quoted exactly inside 「」/);
});

test("verbatim is decided by code: quoted words found in the cited record → true; a paraphrase → false; only felt items get it", async () => {
  const { draft } = await reviewDay(DAY, CTX, fake([
    { text: "作者说「面完特别累」", kind: "felt", sources: ["chat:c2:2"] },
    { text: "作者说自己很疲惫、失去信心", kind: "felt", sources: ["chat:c2:2"] }, // a paraphrase, not the author's words
    { text: "作者说「很开心」", kind: "felt", sources: ["chat:c2:2"] }, // quoted, but not what the record says
    { text: "收到 Harbor Studio 的 offer", kind: "outcome", sources: ["chat:c2:3"] },
  ]), "m");
  assert.deepEqual(draft.items.map((i) => [i.kind, i.verbatim]), [["felt", true], ["felt", false], ["felt", false], ["outcome", undefined]]);
  // kept on the saved day, and the weekly feeling patterns take only the verbatim one
  const day = dayReviewFrom(draft, [], "run_1");
  assert.deepEqual(day.items.map((i) => i.verbatim), [true, false, false, undefined]);
  const wk = weekItems([day], "2026-W15", () => true);
  assert.deepEqual(wk.filter((i) => i.kind === "felt").map((i) => i.verbatim), [true, false, false]);
});

test("prompts (after-run 1, 11-24): A is told a submission is not an outcome; C may start a story for a goal's next stage", async () => {
  const { STORY_SYSTEM } = await import("../src/core/stories");
  assert.match(DAILY_SYSTEM, /Submitting, applying, sending, booking, starting or trying something is NOT an outcome/);
  assert.match(STORY_SYSTEM, /a NEW STAGE: when an earlier goal came to a result/);
});
