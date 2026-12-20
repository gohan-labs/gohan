import { test } from "node:test";
import assert from "node:assert/strict";
import { numberTokens, tokenInQuotes, validateResearch, researchMarkdown } from "../src/core/research";

// D2 validator corpus (PLAN_SEARCH v2 §3 + review #10): numbers must appear verbatim in the cited quote.

const S = [
  { id: "s1", url: "https://a.com/x", title: "Contoso fees", page_age: "2026-09", quotes: ["Contoso charges a 1.5% annual fee and £1,000 setup.", "Revenue grew 20% in Q3."] },
  { id: "s2", url: "https://b.com/y", title: "市场报告", page_age: null, quotes: ["市场规模达到 3.5 亿英镑，增长三成。"] },
];
const q = "Contoso 收费";

test("tokens: digits with units, currencies, Chinese numerals, number words", () => {
  assert.deepEqual(numberTokens("费用 1.5% 和 £1,000"), ["1.5%", "£1,000"]);
  assert.deepEqual(numberTokens("三千五百万 用户"), ["三千五百万"]);
  assert.ok(numberTokens("增长了三成").includes("三成"));
  assert.ok(numberTokens("翻番了").includes("翻番"));
  assert.ok(numberTokens("一半的人").includes("一半"));
});

test("verbatim matching: no partial digits, no unit conversion", () => {
  assert.ok(tokenInQuotes("1.5%", S[0]!.quotes));
  assert.ok(tokenInQuotes("£1000", S[0]!.quotes), "thousand separators aside");
  assert.equal(tokenInQuotes("5%", S[0]!.quotes), false, "5% is not inside 1.5%");
  assert.equal(tokenInQuotes("1.5", ["15 days"]), false);
  assert.equal(tokenInQuotes("3.5 million", S[1]!.quotes), false, "3.5亿 is not 3.5 million (no conversion)");
  assert.ok(tokenInQuotes("3.5 亿英镑".replace(" ", ""), S[1]!.quotes) || tokenInQuotes("3.5亿", S[1]!.quotes));
});

test("validator: keeps grounded findings, drops unknown sources and unverified numbers, counts them", () => {
  const d = validateResearch({
    title: "Contoso 收费 1.5%",
    summary: "年费 1.5%，设立费 £1,000。",
    findings: [
      { text: "年费是 1.5%。", sources: ["s1"] },
      { text: "设立费 £1,000。", sources: ["s1"] },
      { text: "年费是 2%。", sources: ["s1"] }, // not in the quote
      { text: "市场增长三成。", sources: ["s2"] }, // verbatim number word in its quote
      { text: "市场规模 3.5 million 英镑。", sources: ["s2"] }, // converted unit
      { text: "用户翻番。", sources: ["s2"] }, // number word not in the quote
      { text: "收入增长 20%。", sources: ["s2"] }, // the number is in s1's quote, not in ITS cited source
      { text: "很受欢迎。", sources: ["s9"] }, // unknown source
      { text: "没有来源。", sources: [] },
    ],
  }, q, S);
  assert.deepEqual(d.findings.map((f) => f.text), ["年费是 1.5%。", "设立费 £1,000。", "市场增长三成。"]);
  assert.equal(d.dropped, 6);
  assert.equal(d.question, q);
  assert.equal(d.title, "Contoso 收费 1.5%");
  assert.equal(d.summary, "年费 1.5%，设立费 £1,000。");
});

test("validator: a summary/title with an unverified number is replaced", () => {
  const d = validateResearch({ title: "收费 9.9%", summary: "收费 9.9%", findings: [{ text: "年费是 1.5%。", sources: ["s1"] }] }, q, S);
  assert.equal(d.title, q);
  assert.equal(d.summary, "");
});

test("markdown: built by code; external text can't become links/HTML; footnotes + sources with quotes and date", () => {
  const d = validateResearch({ title: "t", summary: "<script>x</script> [click](javascript:alert)", findings: [{ text: "年费是 1.5% <img src=x>", sources: ["s1"] }] }, q, S);
  const md = researchMarkdown(d, "2026-10-30");
  assert.match(md, /## 问题\nContoso 收费/);
  assert.match(md, /年费是 1\.5% \\<img src=x\\> \[\^s1\]/);
  assert.match(md, /\\<script\\>/);
  assert.match(md, /\\\[click\\\]\(javascript/);
  assert.match(md, /\[\^s1\]: \[Contoso fees\]\(https:\/\/a\.com\/x\) — a\.com，2026-09。 原文：「Contoso charges a 1\.5% annual fee/);
  assert.match(md, /检索于 2026-10-30/);
});

test("dates: 10月31日 matches an English page's 'Oct 31' (the number stands alone); quantities stay verbatim; source ids aren't numbers", () => {
  const src = [{ id: "s1", url: "https://w.example/l", title: "London", page_age: null, quotes: ["Fri, Oct 31: cloudy, high 14°C, low 9°C, wind 1.2 m/s"] }];
  const d = validateResearch({ title: "伦敦天气", summary: "", findings: [
    { text: "10月31日多云，最高 14°C（s1）。", sources: ["s1"] },
    { text: "2026年10月31日最低 9°C。", sources: ["s1"] }, // 2026 isn't in the quote → dropped
    { text: "10月31日最高 75°F。", sources: ["s1"] }, // a converted unit → dropped
    { text: "11月3日有雨。", sources: ["s1"] }, // a date the quote doesn't have → dropped
  ] }, "伦敦明天的天气", src);
  assert.deepEqual(d.findings.map((f) => f.text), ["10月31日多云，最高 14°C。"]);
  assert.equal(d.dropped, 3);
});
