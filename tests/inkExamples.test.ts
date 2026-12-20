import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { EXAMPLES, exampleFor, isExampleLine } from "../src/core/examples";
import { NightlyPaths, processDay, runNight, writeJsonAtomic } from "../src/core/nightly";
import { addDays, assistantSource, type DayTraces, type Trace } from "../src/core/traces";
import { readAuthorEarlier } from "../src/core/todayLog";
import { hasSpoken } from "../src/core/firstWords";
import { createDaySendable } from "../src/core/daySendable";
import { jarvisJobs } from "../src/core/baseline";
import { JsonWikiStore, type DayReview, type SearchHit } from "../src/core/wikiStore";

// docs/gohan/61 §3 step 3 + 61-ink-step3-brief §3 + the pre-review's 「建议的验收」 (61-ink-step3-prereview.md): the home
// page's two clickable examples are logged as usual with `example`, and are not the author's own words anywhere that
// reads the log. Fictional data in temp folders; the conversation model and the nightly model are fakes (no network, no
// cost). PROVES: the server keeps the marker only for the two fixed sentences; the author's line and EVERY reachable
// ending Gohan logs for the turn carry it (reply, 已停止, 超时, 出错 after an early read), the next typed turn does not;
// the mixed story (example → 再试一次 → the same words typed → another conversation the same day): what the nightly model
// actually receives in call A has the typed turn and the other conversation, never the two example turns; 1c (earlier
// today) and the new conversation's prompt carry the typed sentence once, not the example; first-time setup says
// 「说过」 only after a typed sentence; search_wiki's whole tool_result never has an item backed by an example line, and
// daySendable refuses a reply line marked as an example even if it was once stored; an example reply that read a
// 「只这一次」 project still hides the later typed reply of its conversation (the skip is after judgeLog); the page repeats
// the same two sentences. DOES NOT PROVE: the browser (tests/e2e/ink3_examples_ui.py), a real model, or real data.
// The two relay endings (startRelayByVoice: 接力开始 / 被拒) carry the marker in code but cannot be reached with one: they
// need the sentence 「开始」, which is not an example, so the marker is dropped (asserted below).

const D = "2026-12-09"; // the story's day (local)
const local = (day: string, hh: number, mm = 0, ss = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`);
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const tool = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random().toString(16).slice(2), name, input }], "tool_use");
type Step = Anthropic.Message | ((o: { signal?: AbortSignal; onText?: (t: string) => void }) => Promise<Anthropic.Message>);

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink3-examples-"));
  return { dir, logDir: path.join(dir, "assistant"), p: new NightlyPaths(dir), wiki: new JsonWikiStore(path.join(dir, "wiki")) };
}
type W = Awaited<ReturnType<typeof world>>;
/** an assistant whose clock moves one second per reading (distinct `at` per log line), with a scripted fake model */
function assistant(w: W, steps: Step[], o: { start?: Date; deadline?: number; daySendable?: boolean } = {}) {
  let t = (o.start ?? local(D, 10)).getTime();
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(w.dir, "actions")), new AlwaysAllow(path.join(w.dir, "actions", "always.json")));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p, opt) => {
    calls.push(structuredClone(p));
    const s = steps.shift();
    if (!s) return text("好。");
    return typeof s === "function" ? s({ signal: opt?.signal, onText: opt?.onText }) : s;
  };
  const a = new Assistant(w.wiki, create, { model: "m", logDir: w.logDir, actions, now: () => new Date((t += 1000)), earlierMs: 10_000, ...(o.deadline ? { turnDeadlineMs: o.deadline } : {}), ...(o.daySendable ? { daySendable: () => createDaySendable({ dataDir: w.dir }) } : {}) });
  return { a, calls, actions, sessions, newSession: () => sessions.get(undefined) as SessionState };
}
async function logLines(w: W): Promise<any[]> {
  const out: any[] = [];
  for (const f of (await fs.readdir(w.logDir).catch(() => [] as string[])).sort()) for (const l of (await fs.readFile(path.join(w.logDir, f), "utf8")).split("\n")) if (l.trim()) out.push(JSON.parse(l));
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
const hang: Step = (o) => new Promise((_, rej) => o.signal?.addEventListener("abort", () => rej(o.signal!.reason ?? new Error("aborted")), { once: true }));
const writesThenHangs: Step = (o) => { o.onText?.("好的。"); o.onText?.("然后"); return hang(o); };
const count = (s: string, sub: string) => s.split(sub).length - 1;

// ---- the marker itself ----

test("exampleFor: only a known id whose sentence is exactly the text (trimmed); anything else is ignored (D2)", () => {
  assert.equal(exampleFor("chat", "今天还好，没再加需求"), "chat");
  assert.equal(exampleFor("task", "  帮我查周末的展览 \n"), "task");
  assert.equal(exampleFor("chat", "帮我查周末的展览"), undefined, "the other example's words");
  assert.equal(exampleFor("chat", "随口聊聊：今天还好，没再加需求"), undefined, "the label is never sent (D1)");
  assert.equal(exampleFor("chat", "今天还好，没再加需求。"), undefined);
  assert.equal(exampleFor("other", "今天还好，没再加需求"), undefined);
  assert.equal(exampleFor("toString", "今天还好，没再加需求"), undefined, "no inherited keys");
  assert.equal(exampleFor("CHAT", "今天还好，没再加需求"), undefined, "the id is exact: no case folding");
  assert.equal(exampleFor(" chat", "今天还好，没再加需求"), undefined, "the id is exact: not trimmed");
  for (const bad of [undefined, null, 1, true, {}, ["chat"]]) assert.equal(exampleFor(bad, "今天还好，没再加需求"), undefined);
  assert.equal(isExampleLine({ example: "chat" }), true);
  assert.equal(isExampleLine({ example: "anything-older" }), true, "readers look at the field, not today's wording");
  for (const no of [{}, { example: "" }, { example: 1 }, { example: true }, null, undefined, "x"]) assert.equal(isExampleLine(no), false);
});

test("the page sends the server's two sentences (src/web/assistant.js repeats EXAMPLES; the grey line is gone)", async () => {
  const js = await fs.readFile(path.join(import.meta.dirname, "..", "src", "web", "assistant.js"), "utf8");
  for (const [id, sentence] of Object.entries(EXAMPLES)) assert.match(js, new RegExp(`\\{ id: "${id}", label: "[^"]+", text: "${sentence}" \\}`), id);
  assert.doesNotMatch(js, /练一下口语」 · /, "the old line");
});

// ---- 6 endings (S1-2): the author's line and each line Gohan writes for the turn ----

test("reply: the author's line and the reply carry `example`; the next typed turn in the same session carries nothing", async () => {
  const w = await world();
  const r = assistant(w, [text("那挺好的。"), text("嗯。")]);
  const s = r.newSession();
  await r.a.turn(s.id, "今天还好，没再加需求", s, undefined, { example: "chat" });
  await r.a.turn(s.id, "今天还好，没再加需求", s); // typed, the same words
  const l = await logLines(w);
  assert.deepEqual(l.map((e) => [e.role, e.text, e.example]), [
    ["user", "今天还好，没再加需求", "chat"], ["assistant", "那挺好的。", "chat"],
    ["user", "今天还好，没再加需求", undefined], ["assistant", "嗯。", undefined],
  ]);
  assert.equal("example" in (s as any), false, "the session keeps nothing");
});

test("the marker is dropped (logged as the author's own) for other words, an unknown id, or 「开始」 (why the relay endings can't carry one)", async () => {
  const w = await world();
  const r = assistant(w, []);
  const s = r.newSession();
  await r.a.turn(s.id, "帮我查周末的展览吧", s, undefined, { example: "task" });
  await r.a.turn(s.id, "帮我查周末的展览", s, undefined, { example: "weekend" });
  await r.a.turn(s.id, "开始", s, undefined, { example: "chat" });
  const l = await logLines(w);
  assert.equal(l.length, 6);
  assert.ok(l.every((e) => !("example" in e)), JSON.stringify(l.filter((e) => "example" in e)));
});

test("已停止: Stop during an example turn → the stopped line carries `example` (with what was read early)", async () => {
  const w = await world();
  const r = assistant(w, [writesThenHangs]);
  const s = r.newSession();
  const said: string[] = [];
  const turn = r.a.turn(s.id, "帮我查周末的展览", s, undefined, { example: "task", onSentence: (x) => said.push(x) });
  while (!said.length) await new Promise((res) => setTimeout(res, 5));
  r.actions.inflight.abortSession(s.id);
  assert.equal((await turn).stopped, true);
  const l = await logLines(w);
  assert.deepEqual(l.map((e) => [e.role, e.text, e.example, e.stopped ?? null]), [["user", "帮我查周末的展览", "task", null], ["assistant", "（已停止）", "task", true]]);
  assert.equal(l[1].earlySpoken, "好的。");
});

test("超时: the deadline during an example turn → the timeout line carries `example`", async () => {
  const w = await world();
  const r = assistant(w, [hang], { deadline: 150 });
  const s = r.newSession();
  assert.equal((await r.a.turn(s.id, "今天还好，没再加需求", s, undefined, { example: "chat" })).timeout, true);
  const l = await logLines(w);
  assert.deepEqual(l.map((e) => [e.role, e.text, e.example]), [["user", "今天还好，没再加需求", "chat"], ["assistant", "（超时，没做完）", "chat"]]);
  assert.equal(l[1].timeout, "deadline");
});

test("出错: an example turn that fails after a sentence was read early → the failed line carries `example`", async () => {
  const w = await world();
  let n = 0;
  const failing: Step = async (o) => { if (n++ === 0) { o.onText?.("好的。"); o.onText?.("我查"); return msg([{ type: "text", text: "好的。我查一下。" }, { type: "tool_use", id: "t1", name: "search_wiki", input: { query: "展览" } }], "tool_use"); } throw new Error("boom"); };
  const r = assistant(w, [failing, failing]);
  const s = r.newSession();
  await assert.rejects(r.a.turn(s.id, "帮我查周末的展览", s, undefined, { example: "task", onSentence: () => {} }));
  const l = await logLines(w);
  assert.deepEqual(l.map((e) => [e.role, e.text, e.example, e.failed ?? null]), [["user", "帮我查周末的展览", "task", null], ["assistant", "（出错，没做完）", "task", true]]);
  assert.equal(l[1].earlySpoken, "好的。");
});

// ---- the mixed story (61 step 3 验收; pre-review question 3) ----

const S = EXAMPLES.chat;
async function story(w: W) {
  const r = assistant(w, [
    async () => { throw new Error("model down"); }, // ① the click fails (no early read: only the author's line is logged)
    text("REPLY-EX-RETRY 那挺好。"), // ② 再试一次 — the same request, still an example
    text("REPLY-TYPED 那就好。"), // ③ she types the same words herself
    text("REPLY-B 散步不错。"), // another conversation, the same day
  ]);
  const a = r.newSession(), b = r.newSession();
  const spokeBefore = await hasSpoken(w.logDir, local(D, 23));
  await assert.rejects(r.a.turn(a.id, S, a, undefined, { example: "chat" }));
  await r.a.turn(a.id, S, a, undefined, { example: "chat" });
  const spokeAfterExamples = await hasSpoken(w.logDir, local(D, 23));
  await r.a.turn(a.id, S, a);
  await r.a.turn(b.id, "下午去散步了", b);
  const l = await logLines(w);
  return { r, a, b, l, spokeBefore, spokeAfterExamples };
}

test("story: the log — ① and ②'s lines carry `example`, ③ and the other conversation don't", async () => {
  const w = await world();
  const { l } = await story(w);
  assert.deepEqual(l.map((e) => [e.role, e.text.split(" ")[0], e.example ?? null]), [
    ["user", S, "chat"],
    ["user", S, "chat"], ["assistant", "REPLY-EX-RETRY", "chat"],
    ["user", S, null], ["assistant", "REPLY-TYPED", null],
    ["user", "下午去散步了", null], ["assistant", "REPLY-B", null],
  ]);
});

test("story: what the nightly model receives (call A) has ③ and the other conversation, never the example turns", async () => {
  const w = await world();
  const { l } = await story(w);
  const typed = l.find((e) => e.role === "user" && e.text === S && !e.example)!;
  const o = await processDay(w.p, D, { sources: [assistantSource(w.logDir, new Set())], granted: new Set() });
  assert.equal(o.record!.status, "collected");
  const prompts: { label: string; user: string }[] = [];
  const u = { input_tokens: 0, output_tokens: 0 };
  const call = (async ({ label, user }: { label: string; user: string }) => {
    prompts.push({ label, user });
    if (label.startsWith("daily")) return { parsed: { noteworthy: true, summary: "作者说今天还好。", items: [{ text: `作者说「${S}」`, kind: "felt", sources: [o.traces!.traces[0]!.id] }], entities: [] }, usage: u };
    if (label.startsWith("merge")) return { parsed: { pages: [], question: "" }, usage: u };
    return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: u };
  }) as any;
  assert.equal(await runNight(w.p, D, { call }), "done");
  const daily = prompts.find((x) => x.label.startsWith("daily"))!.user;
  const traces = /<traces>([\s\S]*)<\/traces>/.exec(daily)![1]!;
  assert.equal(count(traces, S), 1, "the sentence once: ③");
  assert.match(traces, /REPLY-TYPED/);
  assert.match(traces, /下午去散步了/);
  assert.match(traces, /REPLY-B/);
  for (const p of prompts) assert.doesNotMatch(p.user, /REPLY-EX-RETRY/, p.label);
  for (const e of l.filter(isExampleLine)) for (const p of prompts) assert.ok(!p.user.includes(`${e.conversationId}:${e.at}`), `${p.label}: no id of an example line`);
  // the stored records behind it (checked after the prompt, so a revert fails on what the model received)
  assert.deepEqual(o.traces!.traces.map((t) => t.text), [`author said: ${S}`, "assistant replied: REPLY-TYPED 那就好。", "author said: 下午去散步了", "assistant replied: REPLY-B 散步不错。"]);
  assert.equal(o.traces!.traces[0]!.id, `chat:${typed.conversationId}:${typed.at}`, "the author's line kept is ③, not ① or ②");
});

test("story: a day with ONLY example turns is not reviewed (nothing of hers to write)", async () => {
  const w = await world();
  const r = assistant(w, [text("那挺好。"), text("周末有几个展。")]);
  const s = r.newSession();
  await r.a.turn(s.id, EXAMPLES.chat, s, undefined, { example: "chat" });
  await r.a.turn(s.id, EXAMPLES.task, s, undefined, { example: "task" });
  assert.equal((await logLines(w)).length, 4, "logged as usual");
  const o = await processDay(w.p, D, { sources: [assistantSource(w.logDir, new Set())], granted: new Set() });
  assert.equal(o.action, "empty", "no records: nothing stored, no review");
  let calls = 0;
  assert.equal(await runNight(w.p, D, { call: (async () => { calls++; throw new Error("no call expected"); }) as any }), "no-run", "no run record: nothing to review");
  assert.equal(calls, 0);
});

test("story: 1c — a new conversation carries ③ and the other conversation's words, not the example (reader and the prompt)", async () => {
  const w = await world();
  const { r, l } = await story(w);
  const typed = l.find((e) => e.role === "user" && e.text === S && !e.example)!;
  const earlier = await readAuthorEarlier(w.logDir, D, "c-new");
  assert.deepEqual(earlier, [{ at: typed.at, text: S }, { at: l.find((e) => e.text === "下午去散步了")!.at, text: "下午去散步了" }]);
  const c = r.newSession();
  const before = r.calls.length;
  await r.a.turn(c.id, "嗯", c);
  const sent = JSON.stringify(r.calls.slice(before));
  assert.equal(count(sent, S), 1, "the earlier block has the sentence once (③)");
  assert.match(sent, /下午去散步了/);
});

test("story: first-time setup — only example turns is not 「说过」; the typed sentence is", async () => {
  const w = await world();
  const { spokeBefore, spokeAfterExamples } = await story(w);
  assert.equal(spokeBefore, false);
  assert.equal(spokeAfterExamples, false, "① and ② alone");
  assert.equal(await hasSpoken(w.logDir, local(D, 23)), true, "after ③");
});

test("story: the developer's job counts (baseline) count ③ and the other conversation only", async () => {
  const w = await world();
  await story(w);
  const jobs = await jarvisJobs(w.logDir, D);
  assert.equal(Object.values(jobs).reduce((a, b) => a + b, 0), 2);
});

test("story: search_wiki — the whole tool_result has the item backed by ③ and none backed by an example line", async () => {
  const w = await world();
  const { l } = await story(w);
  await writeJsonAtomic(path.join(w.dir, "consent.json"), {});
  await processDay(w.p, D, { sources: [assistantSource(w.logDir, new Set())], granted: new Set() });
  const id = (e: any) => `chat:${e.conversationId}:${e.at}`;
  const exUser = l.filter((e) => e.example && e.role === "user"), exReply = l.find((e) => e.example && e.role === "assistant")!;
  const typed = l.find((e) => e.role === "user" && e.text === S && !e.example)!;
  const page: DayReview = { date: D, summary: "", summarySources: [], observed: [], questions: [], answers: [], status: "done", created_at: `${D}T22:00:00Z`, items: [
    { id: "i_typed", kind: "felt", text: "TYPED-ITEM 加需求的事还好", sources: [id(typed)], verbatim: true },
    { id: "i_ex1", kind: "felt", text: "EXAMPLE-AUTHOR-1 加需求的事还好", sources: [id(exUser[0])] },
    { id: "i_ex2", kind: "felt", text: "EXAMPLE-AUTHOR-2 加需求的事还好", sources: [id(exUser[1])] },
    { id: "i_exr", kind: "did", text: "EXAMPLE-REPLY 加需求的事还好", sources: [id(exReply)] },
  ] };
  await w.wiki.saveDay(page);
  const r = assistant(w, [tool("search_wiki", { query: "加需求" }), text("好。")], { start: local(addDays(D, 1), 12), daySendable: true });
  const s = r.newSession();
  await r.a.turn(s.id, "我之前说过加需求吗", s);
  const res = (r.calls[1]!.messages.at(-1)!.content as any[]).find((c) => c.type === "tool_result");
  const raw = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
  const hits = JSON.parse(raw) as SearchHit[];
  assert.deepEqual(hits.flatMap((h) => (h.items ?? []).map((i) => i.ref)), [`${D}#i_typed`]);
  for (const no of ["EXAMPLE-AUTHOR-1", "EXAMPLE-AUTHOR-2", "EXAMPLE-REPLY", "REPLY-EX-RETRY"]) assert.ok(!raw.includes(no), no);
});

// ---- S2-6: daySendable's own check, for a record stored by mistake (mergeStored keeps it, S3-4) ----

test("daySendable: a reply record stored by mistake whose log line is an example is not sent (control: the same line without the field is)", async () => {
  for (const marked of [true, false]) {
    const w = await world();
    await writeJsonAtomic(path.join(w.dir, "consent.json"), {});
    const at = local(D, 9).toISOString();
    await fs.mkdir(w.logDir, { recursive: true });
    await fs.writeFile(path.join(w.logDir, `${at.slice(0, 10)}.jsonl`), JSON.stringify({ at, conversationId: "cx", role: "assistant", text: "周末有几个展", read: [], ...(marked ? { example: "task" } : {}) }) + "\n");
    const t: Trace = { id: `chat:cx:${at}`, source: "assistant", at, text: "assistant replied: 周末有几个展", untrusted: false, meta: { session: "cx", read: [] } };
    await writeJsonAtomic(w.p.traces(D), { date: D, collectedAt: "", sources: [], traces: [t] } satisfies DayTraces);
    const ds = createDaySendable({ dataDir: w.dir, excludeDays: new Set() });
    assert.equal(await ds.item(D, { id: "i", kind: "did", text: "x", sources: [t.id] } as any), !marked, `marked=${marked}`);
  }
});

// ---- S1-1: the skip is AFTER judgeLog — an example reply that read a 「只这一次」 project still hides what follows ----

test("「只这一次」 still spreads past an example turn: the later typed reply is hidden from the nightly and from daySendable", async () => {
  const w = await world();
  await writeJsonAtomic(path.join(w.dir, "consent.json"), {});
  const [u1, r1, u2, r2] = [local(D, 15), local(D, 15, 1), local(D, 15, 2), local(D, 15, 3)].map((d) => d.toISOString()) as [string, string, string, string];
  const lines = [
    { at: u1, conversationId: "cx", role: "user", text: S, example: "chat" },
    { at: r1, conversationId: "cx", role: "assistant", text: "项目 X 里写着 SECRET-ONE", read: ["proj:/x"], example: "chat" },
    { at: u2, conversationId: "cx", role: "user", text: "第二点说说" },
    { at: r2, conversationId: "cx", role: "assistant", text: "第二点是 SECRET-TWO", read: [] },
  ];
  await fs.mkdir(w.logDir, { recursive: true });
  for (const e of lines) await fs.appendFile(path.join(w.logDir, `${e.at.slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
  const got = (await assistantSource(w.logDir, new Set()).collect(D)).traces;
  assert.deepEqual(got.map((t) => t.text), ["author said: 第二点说说"]);
  // daySendable: the follow-up reply stored before (as if) — judged again in the log, still hidden
  const t: Trace = { id: `chat:cx:${r2}`, source: "assistant", at: r2, text: "assistant replied: 第二点是 SECRET-TWO", untrusted: false, meta: { session: "cx", read: [] } };
  await writeJsonAtomic(w.p.traces(D), { date: D, collectedAt: "", sources: [], traces: [t] } satisfies DayTraces);
  assert.equal(await createDaySendable({ dataDir: w.dir, excludeDays: new Set() }).item(D, { id: "i", kind: "did", text: "x", sources: [t.id] } as any), false);
});

test("a day already collected: clicking an example later adds nothing to its records (no new nightly run, no cost)", async () => {
  const w = await world();
  const r = assistant(w, [text("嗯。"), text("那挺好。")], { start: local(D, 9) });
  const s = r.newSession();
  await r.a.turn(s.id, "早上好", s);
  const before = (await assistantSource(w.logDir, new Set()).collect(D)).traces;
  await r.a.turn(s.id, S, s, undefined, { example: "chat" });
  assert.deepEqual((await assistantSource(w.logDir, new Set()).collect(D)).traces, before);
});
