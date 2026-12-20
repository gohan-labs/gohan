import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant } from "../src/core/assistant";
import { sentences } from "../src/core/claimGuard";
import { UNVERIFIED_LINE, checkQuotes, holdsQuote, quoteSafeEarly, type ApprovedQuote } from "../src/core/quoteCheck";
import { SentenceRelease } from "../src/core/wp1cSpeakEarly";
import { JsonWikiStore } from "../src/core/wikiStore";

// docs/gohan/63-wp1c-quote-early-brief.md. PROVES: a sentence whose quote the check can never change (“人工智能”) is read
// early, every other quoted sentence is held with all that follows, and what was read early is a prefix of the checked
// text (fixed cases and random ones, approved quotes or not). Fake model. DOES NOT PROVE anything about sound or speed.

const OWN = "周报好累，不想写";
const APPROVED = new Map<string, ApprovedQuote>([["q1", { date: "2026-12-10", anchor: "180000", text: OWN }]]);
const NONE = new Map<string, ApprovedQuote>();
/** one character at a time, as a slow stream */
function read(text: string, stop = "end_turn") { const r = new SentenceRelease(); for (const c of text) r.push(c); r.end(stop); return r.released; }
const isPrefix = (text: string, approved: Map<string, ApprovedQuote>, own: string[] = []) => checkQuotes(text, approved, own).text.startsWith(read(text));

test("an ordinary quoted word is read early, and so is what follows", () => {
  for (const t of ["1956 年，“人工智能”这个词第一次被提出。后来很多人用。", "这叫「热岛效应」，城里更热。好。", "It is called \"deep work\" by some. Fine.", "它叫『「甲」和乙』系列。好。", "I don’t mind “AI” at all. Good."]) {
    assert.equal(read(t), t); assert.equal(checkQuotes(t, NONE).text, t);
  }
});

test("held: her words, a relay, a past day, a marker, an open or odd quote, a quote at the very end", () => {
  const held: [string, string][] = [
    ["你", "你说「周报好累」来着。"], ["你 + a day", "你昨天说「周报好累」来着。"], ["您", "您说「好累」来着。"], ["原话", "原话「好累」在这里。"], ["you", "So you've said \"tired\" before."], ["Your", "Your \"tired\" line is here."],
    ["relay", "有人写「周报好累」，还说「不想干了」吧。"], ["past day", "昨天那句「不想干了」我记得。"], ["marker", "他写「好累」⟦q1⟧了。"], ["bare marker", "好累⟦q1⟧了。"],
    ["not closed", "他说「走。去」了。"], ["stray closer", "走」然后「甲」了。"], ["pairing, not counting", "他打了「\"」\"。"], ["〝", "叫〝甲〞的。"], ["〝 alone", "叫〝甲的。"], ["ascii '", "that is 'a b' there."], ["at the end", "他写「好累」\n"],
  ];
  for (const [why, s] of held) { assert.equal(read(`好。${s}后面。`), "好。", why); }
});

test("held: zero-width characters in or right after a quoted sentence, and in any later one", () => {
  for (const [t, out] of [
    ["“人工智能”这个词是 1956 年提出的👩‍💻。后来很多人用。", ""],
    ["“人工智能”这个词很老。后来👩‍💻很多人用。好。", "“人工智能”这个词很老。"],
    ["“AI” is a term.﻿你昨天说「编的」。好", ""],
  ] as const) { assert.equal(read(t), out); assert.ok(isPrefix(t, NONE)); }
  // no quote anywhere: as before
  assert.equal(read("好👩‍💻。行。"), "好👩‍💻。行。");
});

test("cases from the pre-review: what is read early is a prefix of the checked text", () => {
  for (const t of ["有人写「周报好累」，还说「不想干了」。我查一下。", "他打了「\"」\"。\"你的原话\"是这个。", "他写「好累」\n⟦q1⟧好。", "that is 'a. b' 你说的。", "他写「周报好累」\n⟦q1⟧好。", "你说「编的」。“甲”好。"]) {
    for (const a of [NONE, APPROVED]) assert.ok(isPrefix(t, a), `${a.size} ${JSON.stringify(t)} read ${JSON.stringify(read(t))} checked ${JSON.stringify(checkQuotes(t, a).text)}`);
  }
});

test("random text: what is read early is a prefix of the checked text, with and without approved quotes", () => {
  const T = ["你", "您", "那天", "昨天", "说", "还说", "又说", "同事", "「", "」", "“", "”", "‘", "’", "\"", "『", "』", "〝", "〞", "，", "。", "？", "：", "原话", "周报好累", "不想写", "you ", "said ", "your words", "⟦q1⟧", "⟦q9⟧", "'", "吧", "就行", "\n", "a", "的话", ". ", " ", "‍", "「周报好累」", "“甲”", "「\"」"];
  let seed = 7; const r = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let withQuote = 0;
  for (let k = 0; k < 40000; k++) {
    const text = Array.from({ length: 2 + Math.floor(r() * 14) }, () => T[Math.floor(r() * T.length)]).join("");
    const out = read(text);
    if (holdsQuote(out)) withQuote++; else continue; // without a quote: the rule as it was (tests/wp1cSpeakEarly.test.ts)
    for (const a of [NONE, APPROVED]) assert.ok(checkQuotes(text, a, ["甲乙"]).text.startsWith(out), `${a.size} ${JSON.stringify(text)} read ${JSON.stringify(out)}`);
  }
  assert.ok(withQuote > 300, `the rule was exercised (${withQuote})`);
});

test("a whole streamed turn: the quoted word is read early; read + rest = reply = log = history", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quote-early-"));
  try {
    const full = "“人工智能”这个词是 1956 年提出的。后来很多人用。你昨天说「特别生气」。";
    const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), async (_p: any, o: any) => { for (const c of full) o?.onText?.(c); return { stop_reason: "end_turn", content: [{ type: "text", text: full }], usage: {} } as any; }, { model: "fake", logDir: path.join(dir, "conversations") });
    const said: string[] = [];
    const res = await a.turn("s1", "人工智能是怎么来的？", undefined, undefined, { onSentence: (t: string) => { said.push(t); } });
    assert.deepEqual(said, sentences(full).slice(0, 2));
    assert.equal(res.early!.rest, UNVERIFIED_LINE);
    assert.equal(said.join("") + res.early!.rest, res.reply);
    assert.equal(a.transcript("s1").at(-1)!.text, res.reply);
    const logs = await fs.readdir(path.join(dir, "conversations")).catch(() => [] as string[]);
    const lines = (await Promise.all(logs.map((f) => fs.readFile(path.join(dir, "conversations", f), "utf8")))).join("\n").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const last = lines.filter((l) => l.role === "assistant").at(-1);
    assert.equal(last?.text, res.reply);
    assert.equal(last?.earlyMismatch, undefined);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("held: every way to say a day; a bare year is not one", () => {
  for (const d of ["12 月 10 日", "12月10号", "十号", "周三", "星期五", "礼拜天", "前两天", "前几天", "上回", "上一次", "上个月", "昨日", "今天早上", "今早", "晚上", "刚才"]) assert.equal(read(`好。${d}那句「好累」我记得。后面。`), "好。", d);
  for (const d of ["Yesterday's", "Last week's", "Monday's", "The Dec 10", "Earlier, the"]) assert.equal(read(`Ok. ${d} line "so tired" is here. Next.`), "Ok.", d);
  for (const s of ["1956 年，“人工智能”被提出。", "He said 3 of “AI” books. "]) assert.equal(read(`${s}后面。`), `${s}后面。`);
});

test("a whole streamed turn with an emoji in the quoted sentence: nothing is read twice", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quote-early-"));
  try {
    const full = "“人工智能”这个词是 1956 年提出的👩‍💻。后来很多人用。";
    const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), async (_p: any, o: any) => { for (const c of full) o?.onText?.(c); return { stop_reason: "end_turn", content: [{ type: "text", text: full }], usage: {} } as any; }, { model: "fake", logDir: path.join(dir, "conversations") });
    const said: string[] = [];
    const res = await a.turn("s1", "人工智能是怎么来的？", undefined, undefined, { onSentence: (t: string) => { said.push(t); } });
    assert.equal(said.join("") + (res.early ? res.early.rest : res.reply), res.reply);
    const logs = (await Promise.all((await fs.readdir(path.join(dir, "conversations"))).map((f) => fs.readFile(path.join(dir, "conversations", f), "utf8")))).join("");
    assert.ok(!logs.includes("earlyMismatch"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("quoteSafeEarly alone", () => { assert.ok(quoteSafeEarly("叫“甲”的。")); assert.ok(!quoteSafeEarly("叫“甲”")); });
