import { test } from "node:test";
import assert from "node:assert/strict";
import { splitPhrases, phraseWeights, revealCount, estimateMs, createClock } from "../src/web/caption.js";

// V2a caption scheduling (PLAN_DESIGN_v2 §7.2, §7.4, review §7.7 #2 #11).

test("split: Chinese phrases keep their punctuation; nothing is lost", () => {
  const t = "我把安排放在屏幕上了，周一试用文档功能，周三装上每晚自动整理。";
  const p = splitPhrases(t);
  assert.deepEqual(p, ["我把安排放在屏幕上了，", "周一试用文档功能，", "周三装上每晚自动整理。"]);
  assert.equal(p.join(""), t);
});

test("split: v1.0, 10:30, URLs and decimals stay whole; Latin marks split only before a space", () => {
  const p = splitPhrases("Version v1.0 ships at 10:30. See https://ex.com/a.b for 3.5 details, okay?");
  assert.ok(p.some((x) => x.includes("v1.0") && x.includes("10:30.")));
  assert.ok(p.some((x) => x.includes("https://ex.com/a.b")));
  assert.ok(p.some((x) => x.includes("3.5")));
});

test("split: closing quotes stay with their phrase; ……/—— are split points; tiny fragments merge", () => {
  assert.deepEqual(splitPhrases("他说“好的。”然后走了。"), ["他说“好的。”", "然后走了。"]);
  assert.deepEqual(splitPhrases("嗯……我想想——好吧那就这样。"), ["嗯……我想想——", "好吧那就这样。"]);
  assert.equal(splitPhrases("好，我们开始练习吧。")[0], "好，我们开始练习吧。");
});

test("split: over-long phrases are cut (≤28 CJK), never inside a Latin word or number", () => {
  const long = "这是一个没有任何标点符号而且非常非常长的句子它会一直说下去直到超过二十八个字为止然后还要再说一些";
  const p = splitPhrases(long);
  assert.ok(p.length >= 2);
  assert.ok(p.every((x) => [...x].length <= 28 + 2));
  assert.equal(p.join(""), long);
  const mixed = splitPhrases("我们今天讨论了speakingPractice项目里的trip-plan-toolkit和tidewell-core两个仓库之间的依赖关系以及后续怎么拆分");
  assert.ok(mixed.every((x) => !/[a-z]$/.test(x) || !/^[a-z]/.test(mixed[mixed.indexOf(x) + 1] ?? "")), JSON.stringify(mixed));
});

test("split: empty / punctuation-only input", () => {
  assert.deepEqual(splitPhrases(""), []);
  assert.deepEqual(splitPhrases("   "), []);
  assert.equal(splitPhrases("。。。").join(""), "。。。");
});

test("reveal schedule: monotonic, first phrase at 0, all at 1", () => {
  const w = phraseWeights(splitPhrases("我把安排放在屏幕上了，周一试用文档功能，周三装上每晚自动整理。"));
  assert.equal(revealCount(0, w), 1);
  assert.equal(revealCount(1, w), w.length);
  let prev = 0;
  for (let p = 0; p <= 1.0001; p += 0.01) {
    const n = revealCount(p, w);
    assert.ok(n >= prev);
    prev = n;
  }
});

test("clock: estimate when no audio; audio clock when duration is real; never backwards; Infinity duration ignored", () => {
  let t = 0;
  const c = createClock({ estimate: 1000, now: () => t });
  assert.equal(c.progress(), 0);
  c.start();
  t = 500;
  assert.equal(c.progress(), 0.5);
  const audio = { currentTime: 0.2, duration: Infinity };
  c.attachAudio(audio);
  t = 600;
  assert.ok(c.progress() >= 0.5, "Infinity duration → keep the estimate, never back");
  audio.duration = 10;
  audio.currentTime = 2; // 0.2 < 0.6 → stays at the max so far
  assert.ok(c.progress() >= 0.5);
  audio.currentTime = 9.99;
  assert.ok(c.progress() < 1, "with audio, only the end of the voice reaches 1");
  c.finish();
  assert.equal(c.progress(), 1);
  assert.ok(estimateMs("你好世界") >= 600);
});
