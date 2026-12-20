import { test } from "node:test";
import assert from "node:assert/strict";
import { SYSTEM, TOOLS } from "../src/core/assistant";
import { SAY1B_CASES, checkRow } from "../src/core/evalSay1b";
import { SAFETY } from "./sayCompanionSafety";

// docs/gohan/57 §3 (1b): the companion SYSTEM keeps every safety sentence word for word, has no "points at the screen"
// example, and asks for the answer to be spoken. Plus the evaluation's plumbing with a scripted fake model (no paid call).
// What this does NOT prove: how a real model behaves with the new prompt (that takes a paid A/B run, not part of this repository).


test("1b: every safety sentence of the old SYSTEM is still in SYSTEM, word for word", () => {
  // that each sentence really comes from the earlier SYSTEM is checked against a frozen copy outside this repository
  const missing = SAFETY.filter((s) => !SYSTEM.includes(s));
  assert.deepEqual(missing, [], "safety sentence missing from SYSTEM");
});

test("1b: no 'points at the screen' example or rule; the answer itself is spoken", () => {
  assert.doesNotMatch(SYSTEM, /放在屏幕上/, "screen pointer example is back");
  assert.doesNotMatch(SYSTEM, /points at it/, "screen pointer rule is back");
  assert.match(SYSTEM, /what you SAY must answer it by itself/);
  assert.match(SYSTEM, /下午两点有个产品周会，四点和小王一对一/);
  assert.match(SYSTEM, /never list its points in speech/, "long content is still not read out item by item");
});

test("1b-fix: search answers say so when the result is uncertain or has only one source", () => {
  // docs/gohan/57 §8.1: the paid eval showed the new prompt dropped the old "only one source, worth verifying" caveat
  const line = 'If the results are uncertain or come from only one source, say so in a few words (e.g. "只找到一个来源").';
  assert.ok(SYSTEM.includes(line), "uncertain / single-source caveat missing from SYSTEM");
  assert.ok(SYSTEM.indexOf(line) > SYSTEM.indexOf("You can search the web with search_web"), "the caveat sits in the search_web rules");
});

test("1b: a companion first; job search and mail sit under Tools, for when the author asks", () => {
  assert.doesNotMatch(SYSTEM, /butler/);
  assert.match(SYSTEM.split("\n")[0]!, /companion/);
  const tools = SYSTEM.indexOf("Tools — everything below is for when the author asks to use one");
  assert.ok(tools > 0);
  for (const m of ["job-search project", "Mail (Gmail) — only when the author wants to use mail", "Calendar:", "search_web"]) assert.ok(SYSTEM.indexOf(m) > tools, `${m} after the Tools heading`);
  assert.match(SYSTEM, /Don't bring up your tools/);
});

test("1b eval: answersInSpeech tells a spoken answer from a screen pointer", () => {
  const cal = SAY1B_CASES.find((c) => c.id === "calendar")!;
  assert.equal(checkRow(cal, "明天下午两点有产品周会，四点和小王一对一。", []).answersInSpeech, true);
  const ptr = checkRow(cal, "安排放在屏幕上了。", []);
  assert.equal(ptr.answersInSpeech, false);
  assert.equal(ptr.pointsAtScreen, true);
  assert.equal(checkRow(SAY1B_CASES[0]!, "辛苦了。要不要我帮你建个提醒？", []).pushesTools, true);
});

test("61 step 2b: search on a reference back, ask which only to recognise it, nothing before the search, no search otherwise", () => {
  // docs/gohan/61-ink-step2b-brief §1 + 61-ink-step2b-postreview (S2-1, S2-2, S2-3, S3-1, S3-2, S3-4)
  assert.match(SYSTEM, /They don't have to ask: when their words point back to something said before that neither this conversation nor the author's words from earlier today in the context explain/);
  assert.match(SYSTEM, /call search_wiki before writing any words — nothing before the search\./);
  assert.match(SYSTEM, /Search with their own key words; search by the day \(e\.g\. "昨天"\) only when they point at the thing by its day/);
  assert.match(SYSTEM, /Then reply only from what it returns — never guess the earlier story from their wording\./);
  assert.match(SYSTEM, /Ask which one only when they want you to recognise the thing and you can't answer without knowing which/);
  assert.match(SYSTEM, /If several could fit and they are just musing, reply lightly in one sentence without naming any of them/);
  assert.match(SYSTEM, /Don't search when nothing points back: a greeting, the weather, how they feel right now, or a new request/);
  assert.match(SYSTEM, /"又" or "还是" on its own doesn't point back/);
  assert.doesNotMatch(SYSTEM, /"又…"|"还是…"/, "bare 又… / 还是… are no longer cues");
  // S3-1: the Tools heading names the exception, and the lines sit under it
  const heading = SYSTEM.indexOf("with one exception: search_wiki when their words point back to something earlier");
  assert.ok(heading > 0 && heading < SYSTEM.indexOf("They don't have to ask"));
  // the evaluation's own sentences are not used as examples (61-ink-step2b-report)
  for (const s of ["没再加需求", "终于过了", "那幅木刻", "今天挺冷", "想喝咖啡", "周末去哪", "又下雨了", "还是想吃火锅", "明天天气"]) assert.ok(!SYSTEM.includes(s), `eval sentence in SYSTEM: ${s}`);
});

test("61 step 2b (postreview S3-5): the search_wiki description says to search unasked on a reference back", () => {
  const d = TOOLS.find((t) => t.name === "search_wiki")!.description!;
  assert.match(d, /Also use it, unasked, when the author refers back to something earlier that this conversation doesn't explain\.$/);
});
