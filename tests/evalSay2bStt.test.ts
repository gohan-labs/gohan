import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SAY2B_CLIPS, SAY2B_CONDITIONS, Say2bBudget, azureTtsRequest, detectedUnexpected, errorRate, estimateRun, languageIssues,
  scoreRow, sttCostUsd, sttForm, summarize, tokens, transcribeOnce,
} from "../src/core/evalSay2bStt";

test("clips: forty fictional utterances, ten per category, short Chinese is 1–4 characters", () => {
  assert.equal(SAY2B_CLIPS.length, 40);
  for (const cat of ["short-zh", "zh", "en", "mixed"]) assert.equal(SAY2B_CLIPS.filter((c) => c.category === cat).length, 10, cat);
  for (const c of SAY2B_CLIPS.filter((c) => c.category === "short-zh")) assert.ok([...c.text].length >= 1 && [...c.text].length <= 4, c.text);
  for (const c of SAY2B_CLIPS.filter((c) => c.category === "mixed")) assert.ok(/[A-Za-z]/.test(c.text) && /\p{Script=Han}/u.test(c.text), c.text);
  assert.equal(new Set(SAY2B_CLIPS.map((c) => c.id)).size, 40);
});

test("tokens: Han characters one by one, English words whole, punctuation and case dropped", () => {
  assert.deepEqual(tokens("今天的 Meeting 推迟了。"), ["今", "天", "的", "meeting", "推", "迟", "了"]);
  assert.deepEqual(tokens("今天的meeting推迟了"), ["今", "天", "的", "meeting", "推", "迟", "了"], "no space between scripts still splits");
  assert.deepEqual(tokens("What's the weather like?"), ["what's", "the", "weather", "like"]);
  assert.deepEqual(tokens("What’s"), ["what's"], "curly apostrophe folds");
  assert.deepEqual(tokens("Mitä kuuluu?"), ["mitä", "kuuluu"]);
});

test("error rate: CER for Chinese, WER for English, mixed counts each unit", () => {
  assert.deepEqual(errorRate("你好吗", "你好吗？"), { distance: 0, units: 3, rate: 0, exact: true });
  assert.equal(errorRate("嗯", "").rate, 1, "nothing heard is a full miss");
  assert.equal(errorRate("算了", "算啦").rate, 0.5);
  assert.equal(errorRate("The train was late this morning.", "the train is late this morning").rate, 1 / 6);
  assert.equal(errorRate("今天的 meeting 推迟了。", "今天的会议推迟了。").distance, 2, "one word replaced by two characters");
  assert.equal(errorRate("我的 laptop 没电了。", "我的Laptop没电了").rate, 0);
});

test("language check: Latin-only for a Chinese clip, Finnish letters, translation, dropped English", () => {
  assert.deepEqual(languageIssues("short-zh", "你好吗", "Mitä kuuluu?"), ["non-English Latin letters", "Latin only"]);
  assert.deepEqual(languageIssues("short-zh", "好的", "Okay."), ["Latin only"]);
  assert.deepEqual(languageIssues("short-zh", "嗯", ""), ["empty"]);
  assert.deepEqual(languageIssues("short-zh", "嗯", "嗯。"), []);
  assert.deepEqual(languageIssues("zh", "你好", "你好 ok"), ["Latin in Chinese"]);
  assert.deepEqual(languageIssues("zh", "你好", "こんにちは"), ["other script", "no Chinese"]);
  assert.deepEqual(languageIssues("en", "Thanks, that's all for now.", "谢谢，就这些。"), ["Chinese in English", "no English"]);
  assert.deepEqual(languageIssues("en", "Thanks.", "Thanks."), []);
  assert.deepEqual(languageIssues("mixed", "今天的 meeting 推迟了。", "今天的会议推迟了。"), ["English dropped"]);
  assert.deepEqual(languageIssues("mixed", "今天的 meeting 推迟了。", "Today's meeting was postponed."), ["Chinese dropped"]);
  assert.deepEqual(languageIssues("mixed", "今天的 meeting 推迟了。", "今天的 meeting 推迟了"), []);
});

test("detected languages: codes outside the clip's languages are reported, in any of the shapes the API might use", () => {
  assert.deepEqual(detectedUnexpected("short-zh", [{ code: "fi" }]), ["fi"]);
  assert.deepEqual(detectedUnexpected("short-zh", [{ code: "zh" }]), []);
  assert.deepEqual(detectedUnexpected("mixed", [{ code: "zh" }, { code: "en" }]), []);
  assert.deepEqual(detectedUnexpected("en", "zh"), ["zh"]);
  assert.deepEqual(detectedUnexpected("zh", null), []);
});

test("request: one languages[] field per language, none for auto, prompt only in the today condition", async () => {
  const byId = Object.fromEntries(SAY2B_CONDITIONS.map((c) => [c.id, c]));
  assert.deepEqual(sttForm(Buffer.from("a"), ["zh", "en"]).getAll("languages[]"), ["zh", "en"]);
  assert.deepEqual(sttForm(Buffer.from("a"), []).getAll("languages[]"), []);
  assert.equal(sttForm(Buffer.from("a"), ["zh"]).get("model"), "gpt-transcribe");
  assert.equal(sttForm(Buffer.from("a"), byId["zh+en"]!.languages, byId["zh+en"]!.prompt).get("prompt"), null);
  assert.equal(sttForm(Buffer.from("a"), byId["zh-today"]!.languages, byId["zh-today"]!.prompt).get("prompt"), "以下是普通话，用简体中文书写。");
  assert.deepEqual(SAY2B_CONDITIONS.map((c) => c.id), ["zh", "en", "zh+en", "none", "zh-today"]);
});

test("a failed or hung call is a row, not an exception; the transcript and detection are kept on success", async () => {
  const ok = await transcribeOnce(async () => new Response(JSON.stringify({ text: " 你好 ", languages: [{ code: "zh" }] })), "k", Buffer.from("a"), SAY2B_CONDITIONS[2]!);
  assert.equal(ok.ok, true); assert.equal(ok.text, "你好"); assert.deepEqual(ok.sent, ["zh", "en"]);
  const bad = await transcribeOnce(async () => new Response("bad languages", { status: 400 }), "k", Buffer.from("a"), SAY2B_CONDITIONS[2]!);
  assert.equal(bad.ok, false); assert.equal(bad.status, 400); assert.match(bad.error!, /bad languages/);
  const hung = await transcribeOnce((_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))), "k", Buffer.from("a"), SAY2B_CONDITIONS[0]!, 20);
  assert.equal(hung.ok, false); assert.match(hung.error!, /Timeout/);
  const clip = SAY2B_CLIPS[0]!;
  const row = scoreRow(clip, SAY2B_CONDITIONS[2]!, bad, 1, 0);
  assert.deepEqual(row.issues, ["call failed"]); assert.equal(row.rate, null);
});

test("summary: failures counted and kept out of the error rate; wrong-language and latency per category × condition", () => {
  const short = SAY2B_CLIPS.find((c) => c.id === "short-3")!; // 你好吗
  const en = SAY2B_CONDITIONS.find((c) => c.id === "en")!;
  const res = (text: string, ms: number, ok = true) => ({ ok, text, ms, sent: ["en"], detected: [{ code: "fi" }] });
  const rows = [scoreRow(short, en, res("Mitä kuuluu?", 400), 1, 0), scoreRow(short, en, res("你好吗", 600), 1, 0), scoreRow(short, en, res("", 900, false), 1, 0)];
  const [s] = summarize(rows) as any[];
  assert.equal(s.calls, 3); assert.equal(s.failed, 1); assert.equal(s.exact, 1); assert.equal(s.wrongLanguage, 1);
  assert.equal(s.detectedUnexpected, 2); assert.equal(s.meanRate, 0.5); assert.equal(s.pooledRate, 0.5);
  assert.equal(s.medianMs, 400); assert.equal(s.p90Ms, 600);
});

test("budget: reserves before a call, settles after, keeps failed calls, stops before passing the cap", () => {
  const b = new Say2bBudget(1, 0.9);
  const r = b.reserve(0.05);
  assert.equal(+b.usedUsd.toFixed(6), 0.95);
  r.settle(0.02);
  assert.equal(+b.usedUsd.toFixed(6), 0.92);
  b.reserve(0.03).retain(); // a failure keeps its reservation
  assert.equal(+b.usedUsd.toFixed(6), 0.95);
  assert.throws(() => b.reserve(0.06), /stopped before the cap/);
  assert.equal(b.halted, true);
  assert.throws(() => b.reserve(0.0001), /halted/, "once halted, nothing more is sent");
  assert.ok(b.usedUsd <= 1);
});

test("budget: a cost above its reservation halts; a reservation can't close twice; an exhausted group can't start", () => {
  const b = new Say2bBudget(1);
  const r = b.reserve(0.01);
  assert.throws(() => r.settle(0.02), /exceeded/);
  assert.equal(b.halted, true);
  assert.throws(() => r.settle(0.0), /already closed/);
  assert.throws(() => new Say2bBudget(1, 1), /at or over/);
  assert.throws(() => new Say2bBudget(1).reserve(-1), /invalid/);
});

test("cost: STT seconds round up; the whole run is estimated well under the $1 cap", () => {
  assert.equal(sttCostUsd(0.2), (1 / 60) * 0.0045);
  assert.equal(sttCostUsd(2.01), (3 / 60) * 0.0045);
  const e = estimateRun();
  assert.equal(e.sttRequests, 200); assert.equal(e.ttsRequests, 40);
  assert.ok(e.totalUsd > 0 && e.totalUsd < 0.5, `estimate ${e.totalUsd}`);
});

test("Azure request: SSML language follows the voice and the text is escaped", () => {
  const en = azureTtsRequest(SAY2B_CLIPS.find((c) => c.category === "en")!, "k");
  assert.match(en.ssml, /xml:lang="en-US"/); assert.match(en.ssml, /en-US-JennyNeural/);
  const zh = azureTtsRequest(SAY2B_CLIPS[0]!, "k");
  assert.match(zh.ssml, /xml:lang="zh-CN"/);
  assert.match(azureTtsRequest({ ...SAY2B_CLIPS[0]!, text: "a<b>" }, "k").ssml, /a&lt;b&gt;/);
  assert.equal(en.init.headers["X-Microsoft-OutputFormat"], "raw-24khz-16bit-mono-pcm");
});
