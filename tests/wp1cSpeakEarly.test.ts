import { test } from "node:test";
import assert from "node:assert/strict";
import { sentences } from "../src/core/claimGuard";
import { SentenceRelease, restAfterEarly } from "../src/core/wp1cSpeakEarly";

// docs/gohan/15 §6 step 1. PROVES: however the text is cut into stream chunks, what is released is exactly a prefix of
// sentences(final text), the last sentence waits for end_turn, a tool turn drops its unfinished sentence, and a false
// "done" claim stops early reading for the rest of the turn. DOES NOT PROVE anything about the server, page or audio.

const PIECES = ["好的", "今天", "没有安排", "。", "！", "？", "!", "?", ".", " ", "\n", "job_tracker.csv", "v1.2", "Hello", " world", "，", "我查一下", "第3行", "……", "  "];
function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648); }
function chunks(text: string, r: () => number) {
  const out: string[] = []; let i = 0;
  while (i < text.length) { const n = 1 + Math.floor(r() * 6); out.push(text.slice(i, i + n)); i += n; }
  return out;
}

test("any chunking: released text is a prefix of sentences(final), whole sentences only, all of it at end_turn", () => {
  const r = rng(42);
  for (let k = 0; k < 2000; k++) {
    const text = Array.from({ length: 1 + Math.floor(r() * 14) }, () => PIECES[Math.floor(r() * PIECES.length)]).join("");
    const all = sentences(text);
    const rel = new SentenceRelease();
    const said: string[] = [];
    for (const c of chunks(text, r)) {
      said.push(...rel.push(c));
      const bounds = all.map((_, j) => all.slice(0, j).join(""));
      assert.ok(bounds.includes(rel.released), `not a whole-sentence prefix of the final text: ${JSON.stringify(rel.released)} of ${JSON.stringify(text)}`);
    }
    // before the end, the final element is never out
    assert.ok(rel.released.length <= all.slice(0, -1).join("").length, `last sentence released before end_turn: ${JSON.stringify(text)}`);
    said.push(...rel.end("end_turn"));
    assert.equal(rel.released, all.join(""), JSON.stringify(text));
    assert.equal(said.join(""), all.filter((s) => s.trim()).join(""));
    assert.deepEqual(restAfterEarly({ released: rel.released, firstCallText: text, firstCallFinal: true, reply: text.trim() }), { rest: "" });
  }
});

test("a sentence is out only once something follows it; tool_use drops the unfinished one", () => {
  const rel = new SentenceRelease();
  assert.deepEqual(rel.push("我查一下。"), []);
  assert.deepEqual(rel.end("tool_use"), [], "a lone opener before a tool is never read");
  const two = new SentenceRelease();
  assert.deepEqual(two.push("好的。我"), ["好的。"]);
  assert.deepEqual(two.push("查一下。"), []);
  assert.deepEqual(two.end("tool_use"), []);
  assert.equal(two.released, "好的。");
  assert.deepEqual(two.push("更多。"), [], "nothing after the call ended");
  const stop = new SentenceRelease();
  stop.push("一。二");
  assert.deepEqual(stop.end("max_tokens"), []);
  assert.deepEqual(new SentenceRelease().end("refusal"), []);
});

test("rule 4: a false 'done' claim is never released, and nothing after it this turn", () => {
  const rel = new SentenceRelease();
  assert.deepEqual(rel.push("好的。已经改好了那一行。还有别的吗？"), ["好的。"]);
  assert.equal(rel.held, true);
  assert.deepEqual(rel.end("end_turn"), []);
  assert.equal(rel.released, "好的。");
  assert.deepEqual(restAfterEarly({ released: rel.released, firstCallText: "好的。已经改好了那一行。还有别的吗？", firstCallFinal: true, reply: "好的。已经改好了那一行。还有别的吗？" }), { rest: "已经改好了那一行。还有别的吗？" });
});

test("what is left to say: the rest of a one-call reply, all of a later call's reply, a refusal voids what was said", () => {
  assert.deepEqual(restAfterEarly({ released: "第一句。", firstCallText: "第一句。第二句。", firstCallFinal: true, reply: "第一句。第二句。" }), { rest: "第二句。" });
  assert.deepEqual(restAfterEarly({ released: "先说两句。我看看。", firstCallText: "先说两句。我看看。马上", firstCallFinal: false, reply: "查到了，明天没有安排。" }), { rest: "查到了，明天没有安排。" });
  assert.deepEqual(restAfterEarly({ released: "好的。", firstCallText: "好的。不过", firstCallFinal: true, reply: "这个我没法帮你。", refused: true }), { rest: "这个我没法帮你。", voided: true });
  assert.deepEqual(restAfterEarly({ released: "别的。", firstCallText: "好的。", firstCallFinal: true, reply: "好的。" }), { rest: "好的。", mismatch: true });
});
