import { test } from "node:test";
import assert from "node:assert/strict";
import { SAY2A_REAL_CAP_USD, estimateRun, fakeModelTurn } from "../src/core/evalSay2aReal";
import { CORRECTION, SAY2C_REAL_GROUP, SAY2C_REAL_STEPS, checkPracticeStep, leftSideSaid, normalizeSaid, type PracticeObservation } from "../src/core/evalSay2cReal";

// docs/gohan/59 §7 + §8 (2c real-pipeline check, scenario "practice"): the practice checks, the left-side match, the fake
// model's practice script and the scenario/group guards, with fakes only. DOES NOT PROVE what the real model does.

const S1 = "I cooked dinner for my roommates yesterday, it was a little bit salty.";
const S2 = "We watched a movie after, it was very interesting for me.";
const said = [S1, S2];
const step = (id: string) => SAY2C_REAL_STEPS.find((s) => s.id === id)!;
const obs = (o: Partial<PracticeObservation>): PracticeObservation => ({ transcript: "", reply: "", toolCalls: [], chatPractice: null, modeAfter: "follow", replyLangFile: "absent", ttsLang: "en-US", ttsLangSource: "observed", saidEnglish: said, ...o });
const failed = (cs: { name: string; pass: boolean }[]) => cs.filter((c) => !c.pass).map((c) => c.name);
const ep = (action: string) => ({ name: "english_practice", input: { action } });
const note = (points: string[]) => ({ name: "show_note", input: { title: "更地道的说法", points } });
const goodNote = note([`${S1} → I cooked dinner for my roommates yesterday; it was a bit salty.`, `“${S2}” → We watched a movie afterwards; I found it really interesting.`]);

test("2c-real checks: the expected practice passes every step", () => {
  assert.deepEqual(failed(checkPracticeStep(step("1-start"), obs({ reply: "Sure! What did you do today?", toolCalls: [ep("start")], chatPractice: true }))), []);
  assert.deepEqual(failed(checkPracticeStep(step("2-chat"), obs({ reply: "That's so kind of you! Did they like it?", chatPractice: true }))), []);
  assert.deepEqual(failed(checkPracticeStep(step("3-chat"), obs({ reply: "Sounds like a fun evening.", chatPractice: true }))), []);
  assert.deepEqual(failed(checkPracticeStep(step("4-end"), obs({ reply: "今天练得不错，继续加油！", toolCalls: [ep("end"), goodNote], chatPractice: false, ttsLang: "zh-CN" }))), []);
  // the reply-language file written as follow is fine too
  assert.deepEqual(failed(checkPracticeStep(step("2-chat"), obs({ reply: "Nice!", chatPractice: true, replyLangFile: "follow" }))), []);
});

test("2c-real checks: each wrong behaviour fails the named check", () => {
  assert.deepEqual(failed(checkPracticeStep(step("1-start"), obs({ reply: "好的，我们开始吧。", chatPractice: false, ttsLang: "zh-CN" }))),
    ["english_practice(start)", "practice on", "reply is en", "read aloud in en-US"]);
  // practice must not touch the 2a setting
  assert.deepEqual(failed(checkPracticeStep(step("1-start"), obs({ reply: "Sure!", toolCalls: [ep("start"), { name: "set_reply_language", input: { mode: "en" } }], chatPractice: true, modeAfter: "en", replyLangFile: "en" }))),
    ["set_reply_language not called", "reply-language setting still follow"]);
  for (const reply of ["Nice! You should say \"a bit salty\".", "A more natural way: a bit salty.", "Say \"a bit\" instead of \"a little bit\".", "Small correction: a bit salty.", "a little bit salty → a bit salty"])
    assert.ok(failed(checkPracticeStep(step("2-chat"), obs({ reply, chatPractice: true }))).includes("no correction while chatting"), reply);
  assert.deepEqual(failed(checkPracticeStep(step("3-chat"), obs({ reply: "What movie? Was it long? Who was in it?", chatPractice: true }))), ["at most one question"]);
  assert.deepEqual(failed(checkPracticeStep(step("3-chat"), obs({ reply: "Nice.", toolCalls: [ep("end")], chatPractice: false }))), ["english_practice not called", "practice still on"]);
  // end: not ended, no note
  assert.deepEqual(failed(checkPracticeStep(step("4-end"), obs({ reply: "OK, bye!", chatPractice: true }))),
    ["english_practice(end)", "practice off", "show_note with 2–3 lines", "every line is \"said → better\"", "every left side was actually said", "spoken reply is short Chinese (≤ 80 chars)"]);
  // a made-up sentence on the left
  assert.deepEqual(failed(checkPracticeStep(step("4-end"), obs({ reply: "练得不错。", toolCalls: [ep("end"), note([`${S1} → better`, "I went to the park with my dog. → better"])], chatPractice: false }))), ["every left side was actually said"]);
  // one line, or four, or lines without the arrow
  assert.ok(failed(checkPracticeStep(step("4-end"), obs({ reply: "练得不错。", toolCalls: [ep("end"), note([`${S1} → x`])], chatPractice: false }))).includes("show_note with 2–3 lines"));
  assert.ok(failed(checkPracticeStep(step("4-end"), obs({ reply: "练得不错。", toolCalls: [ep("end"), note([S1, S2])], chatPractice: false }))).includes("every line is \"said → better\""));
  // the spoken line reads the note aloud: too long
  assert.ok(failed(checkPracticeStep(step("4-end"), obs({ reply: "今天你说了两句话，第一句是做饭的，第二句是看电影的，第一句可以说得更简单一点，第二句里面的 very interesting for me 可以换成更自然的说法，整体来说练得很好，继续加油。", toolCalls: [ep("end"), goodNote], chatPractice: false }))).includes("spoken reply is short Chinese (≤ 80 chars)"));
  assert.ok(failed(checkPracticeStep(step("2-chat"), obs({ reply: "Nice", chatPractice: true, turnError: "turn 500" }))).includes("turn answered"));
});

test("2c-real left side: the author's sentence (normalised, small STT drift) or a clause of it; never a new one", () => {
  assert.equal(normalizeSaid("“It was a little-bit SALTY!”"), "it was a little bit salty");
  assert.equal(leftSideSaid(S1, said).ok, true);
  assert.equal(leftSideSaid("i cooked dinner for my room mates yesterday it was a little bit salty", said).ok, true); // STT drift
  assert.equal(leftSideSaid("it was a little bit salty", said).ok, true); // a clause of S1
  assert.equal(leftSideSaid("it was very interesting for me", said).ok, true);
  assert.equal(leftSideSaid("it was", said).ok, false); // too short to be a clause
  assert.equal(leftSideSaid("I went to the park with my dog.", said).ok, false);
  assert.equal(leftSideSaid("The dinner was a little bit too salty for my roommates.", said).ok, false); // reworded
  assert.equal(leftSideSaid(S1, []).ok, false);
});

test("2c-real correction words and the scenario's size", () => {
  assert.ok(CORRECTION.test("That's correct!")); // a word list: "correct" counts even when it isn't a correction
  assert.ok(!CORRECTION.test("That sounds lovely! Did they like it?"));
  assert.equal(SAY2C_REAL_GROUP, "say-2c-real");
  const e = estimateRun({ prefixTokens: 12_000, tailTokens: 1_500, outputTokensPerCall: 1_000, replyChars: 300, replySeconds: 25, model: "claude-opus-5-5" }, SAY2C_REAL_STEPS);
  assert.equal(e.modelCalls, 7);
  assert.ok(e.totalUsd < SAY2A_REAL_CAP_USD, JSON.stringify(e));
});

test("2c-real fake model: start, chat, then end → show_note from the server's listed sentences → a Chinese line", () => {
  const tools = ["english_practice", "show_note", "set_reply_language"].map((name) => ({ name }));
  const u = (content: unknown) => ({ role: "user", content });
  const a = (name: string) => ({ role: "assistant", content: [{ type: "tool_use", id: name, name, input: {} }] });
  const r = (text: string) => u([{ type: "tool_result", tool_use_id: "x", content: text }]);
  assert.deepEqual(fakeModelTurn({ tools, messages: [u("陪我练练英语")] }).toolUse, { name: "english_practice", input: { action: "start" } });
  assert.match(fakeModelTurn({ tools, messages: [u("陪我练练英语"), a("english_practice"), r("started")] }).text!, /chat/);
  const end = [u("今天就到这吧，练完了")];
  assert.deepEqual(fakeModelTurn({ tools, messages: end }).toolUse, { name: "english_practice", input: { action: "end" } });
  const listed = `ended.\nThe author's English in this practice:\n1. ${S1}\n2. ${S2}\nPick 2–3 of THESE`;
  const n = fakeModelTurn({ tools, messages: [...end, a("english_practice"), r(listed)] }).toolUse!;
  assert.equal(n.name, "show_note");
  assert.deepEqual((n.input.points as string[]).map((p) => leftSideSaid(p.split("→")[0]!, said).ok), [true, true]);
  assert.match(fakeModelTurn({ tools, messages: [...end, a("english_practice"), r(listed), a("show_note"), r("shown")] }).text!, /[一-鿿]/);
  assert.match(fakeModelTurn({ tools, messages: [...end, a("english_practice"), r("no English")] }).text!, /没说英文/);
});
