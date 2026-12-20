import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, anthropicCreate, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { pushInbox } from "../src/core/inbox";
import { fakeStreamingFetch } from "../src/core/wp1cFirstSentence";
import { replyStreamOn, sendTurnStream } from "../src/server/wp1cReplyStream";

// docs/gohan/15 §6 step 2, with fake models (no network, no cost). PROVES: only the winning stream's text is forwarded;
// Assistant.turn releases first-call sentences (never a lone opener before a tool, never on a live turn), says what is
// left, voids them on a refusal and logs what was read; the NDJSON route sends sentences then the final result, and the
// switch is off unless both the env and the page ask. DOES NOT PROVE the page, the audio or a real model's stream.

function msg(text: string, stop: Anthropic.Message["stop_reason"], tool?: string): Anthropic.Message {
  const content: any[] = [];
  if (text) content.push({ type: "text", text });
  if (tool) content.push({ type: "tool_use", id: `t-${tool}`, name: tool, input: { query: "x" } });
  return { id: "m", type: "message", role: "assistant", model: "fake", stop_reason: stop, stop_sequence: null, content, usage: { input_tokens: 1, output_tokens: 1 } } as Anthropic.Message;
}
/** A fake streaming model: each scripted reply is "written" in chunks through onText, then returned. */
function streamer(script: { chunks: string[]; stop: Anthropic.Message["stop_reason"]; tool?: string }[], seen: { onText: boolean[] } = { onText: [] }): CreateMessage {
  let i = 0;
  return async (_p, opts) => {
    const s = script[i++]!;
    seen.onText.push(!!opts?.onText);
    for (const c of s.chunks) opts?.onText?.(c);
    return msg(s.chunks.join(""), s.stop, s.tool);
  };
}
async function setup(create: CreateMessage, agents?: any) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-rs-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const a = new Assistant(wiki, create, { model: "fake", logDir: path.join(dir, "log"), now: () => new Date("2026-11-24T02:00:00Z"), ...(agents ? { agents } : {}) });
  const log = async () => (await fs.readFile(path.join(dir, "log", "2026-11-24.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  return { a, dir, log };
}

test("one-call reply: sentences come out while it is written, the last at the end; final says nothing is left; the log keeps what was read", async () => {
  const seen = { onText: [] as boolean[] };
  const { a, log } = await setup(streamer([{ chunks: ["长城很长", "。它建了", "两千年。最后", "一句。"], stop: "end_turn" }], seen));
  const said: string[] = [];
  const r = await a.turn("c1", "讲讲长城", undefined, undefined, { onSentence: (s) => said.push(s) });
  assert.deepEqual(said, ["长城很长。", "它建了两千年。", "最后一句。"]);
  assert.equal(r.reply, "长城很长。它建了两千年。最后一句。");
  assert.deepEqual(r.early, { spoken: "长城很长。它建了两千年。最后一句。", rest: "" });
  assert.equal((await log()).at(-1).earlySpoken, "长城很长。它建了两千年。最后一句。");
  assert.deepEqual(seen.onText, [true]);
});

test("without onSentence nothing changes: no onText to the model, no early field, no log field", async () => {
  const seen = { onText: [] as boolean[] };
  const { a, log } = await setup(streamer([{ chunks: ["好的。", "第二句。"], stop: "end_turn" }], seen));
  const r = await a.turn("c1", "你好");
  assert.equal(r.early, undefined);
  assert.deepEqual(seen.onText, [false]);
  assert.equal((await log()).at(-1).earlySpoken, undefined);
});

test("a lone opener before a tool is never read; two sentences before a tool: the first is, and the whole final reply is still to say", async () => {
  const lone = await setup(streamer([{ chunks: ["我查一下。"], stop: "tool_use", tool: "search_wiki" }, { chunks: ["没查到。"], stop: "end_turn" }]));
  const said: string[] = [];
  const r = await lone.a.turn("c1", "查一下预算", undefined, undefined, { onSentence: (s) => said.push(s) });
  assert.deepEqual(said, []);
  assert.equal(r.early, undefined);
  assert.equal(r.reply, "没查到。");
  const two = await setup(streamer([{ chunks: ["好的。", "我查一下。"], stop: "tool_use", tool: "search_wiki" }, { chunks: ["没查到。"], stop: "end_turn" }], { onText: [] }));
  const said2: string[] = [];
  const r2 = await two.a.turn("c1", "查一下预算", undefined, undefined, { onSentence: (s) => said2.push(s) });
  assert.deepEqual(said2, ["好的。"]);
  assert.deepEqual(r2.early, { spoken: "好的。", rest: "没查到。" });
});

test("only the first call is read early: the call after a tool gets no onText", async () => {
  const seen = { onText: [] as boolean[] };
  const { a } = await setup(streamer([{ chunks: ["我查一下。"], stop: "tool_use", tool: "search_wiki" }, { chunks: ["查到了。", "在牛津。"], stop: "end_turn" }], seen));
  const said: string[] = [];
  await a.turn("c1", "查一下", undefined, undefined, { onSentence: (s) => said.push(s) });
  assert.deepEqual(seen.onText, [true, false]);
  assert.deepEqual(said, []);
});

test("rule 2: a turn with an unmerged change task in play reads nothing early", async () => {
  const task = { id: "t1", mode: "change", merged: false, discarded: false };
  const seen = { onText: [] as boolean[] };
  const { a } = await setup(streamer([{ chunks: ["好的。", "第二句。"], stop: "end_turn" }], seen), { get: (id: string) => (id === "t1" ? task : undefined), list: () => [], allowed: async () => [], start: async () => { throw new Error("no"); }, view: () => ({}) });
  const session = new Sessions().get(undefined);
  pushInbox(session, "task_done", "[任务 t1 完成了]", ["t1"]);
  const said: string[] = [];
  const r = await a.turn(session.id, "怎么样了", session, undefined, { onSentence: (s) => said.push(s) });
  assert.deepEqual(said, []);
  assert.equal(r.early, undefined);
  assert.deepEqual(seen.onText, [false]);
});

test("rule 2 via the previous turn: a change task whose result reached the model last turn keeps this turn from reading early", async () => {
  const task = { id: "t1", mode: "change", merged: false, discarded: false };
  const seen = { onText: [] as boolean[] };
  const { a } = await setup(streamer([{ chunks: ["好的。"], stop: "end_turn" }, { chunks: ["还在等你合并。", "看看差异吧。"], stop: "end_turn" }], seen), { get: (id: string) => (id === "t1" ? task : undefined), list: () => [], allowed: async () => [], start: async () => { throw new Error("no"); }, view: () => ({}) });
  const session = new Sessions().get(undefined);
  pushInbox(session, "task_done", "[任务 t1 完成了]", ["t1"]);
  await a.turn(session.id, "怎么样了", session); // its notice rides this turn → changeInPlay = {t1}
  const said: string[] = [];
  const r = await a.turn(session.id, "那现在呢", session, undefined, { onSentence: (s) => said.push(s) }); // no notice now
  assert.deepEqual(said, []);
  assert.equal(r.early, undefined);
  assert.deepEqual(seen.onText, [false, false]);
});

/** A model that writes, then waits until the turn is cut (Stop / deadline). */
const writesThenHangs: CreateMessage = async (_p, opts) => {
  opts?.onText?.("好的。"); opts?.onText?.("然后");
  return new Promise((_, reject) => opts!.signal!.addEventListener("abort", () => reject(opts!.signal!.reason ?? new Error("aborted")), { once: true }));
};
async function withActions(create: CreateMessage, extra: Record<string, unknown> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-rs-"));
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "fake", logDir: path.join(dir, "log"), now: () => new Date("2026-11-24T02:00:00Z"), actions, ...extra });
  const log = async () => (await fs.readFile(path.join(dir, "log", "2026-11-24.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  return { a, actions, session: sessions.get(undefined), log };
}

test("Stop after a sentence was read: the stopped line keeps what was read, with the session's taint", async () => {
  const { a, actions, session, log } = await withActions(writesThenHangs);
  session.tainted = true; session.taintReasons = ["web"];
  const said: string[] = [];
  const turn = a.turn(session.id, "讲讲", session, undefined, { onSentence: (s) => said.push(s) });
  while (!said.length) await new Promise((r) => setTimeout(r, 5));
  actions.inflight.abortSession(session.id);
  const r = await turn;
  assert.equal(r.stopped, true);
  const last = (await log()).at(-1);
  assert.equal(last.stopped, true); assert.equal(last.earlySpoken, "好的。");
  assert.equal(last.tainted, true); assert.deepEqual(last.taintReasons, ["web"]);
});

test("the turn's deadline after a sentence was read: the timeout line keeps what was read, with the session's taint", async () => {
  const { a, session, log } = await withActions(writesThenHangs, { turnDeadlineMs: 200 });
  session.tainted = true; session.taintReasons = ["mail"];
  const r = await a.turn(session.id, "讲讲", session, undefined, { onSentence: () => {} });
  assert.equal(r.timeout, true);
  const last = (await log()).at(-1);
  assert.equal(last.timeout, "deadline"); assert.equal(last.earlySpoken, "好的。");
  assert.equal(last.tainted, true); assert.deepEqual(last.taintReasons, ["mail"]);
});

test("a failed turn after a sentence was read: the line carries the taint too; nothing read early adds nothing", async () => {
  let n = 0;
  const create: CreateMessage = async (_p, opts) => { if (n++ === 0) { opts?.onText?.("好的。"); opts?.onText?.("我查"); return msg("好的。我查一下。", "tool_use", "search_wiki"); } throw new Error("boom"); };
  const { a, session, log } = await withActions(create);
  session.tainted = true; session.taintReasons = ["web"];
  await assert.rejects(a.turn(session.id, "查", session, undefined, { onSentence: () => {} }));
  const last = (await log()).at(-1);
  assert.equal(last.failed, true); assert.equal(last.tainted, true);
  const quiet = await withActions(writesThenHangs, { turnDeadlineMs: 200 });
  quiet.session.tainted = true;
  await quiet.a.turn(quiet.session.id, "讲讲", quiet.session); // no onSentence: nothing read early
  const q = (await quiet.log()).at(-1);
  assert.equal(q.earlySpoken, undefined); assert.equal(q.tainted, undefined, "the default path's timeout line is unchanged");
});

test("15 §8 item 5: a refusal after sentences were read replaces the reply and voids them; the log says so", async () => {
  const { a, log } = await setup(streamer([{ chunks: ["好的。", "不过"], stop: "refusal" }]));
  const said: string[] = [];
  const r = await a.turn("c1", "x", undefined, undefined, { onSentence: (s) => said.push(s) });
  assert.deepEqual(said, ["好的。"]);
  assert.equal(r.reply, "这个我没法帮你。");
  assert.deepEqual(r.early, { spoken: "好的。", rest: "这个我没法帮你。", voided: true });
  const last = (await log()).at(-1);
  assert.equal(last.earlyVoided, true); assert.equal(last.earlySpoken, "好的。");
});

test("a failed turn after sentences were read still logs them", async () => {
  let n = 0;
  const create: CreateMessage = async (_p, opts) => { if (n++ === 0) { opts?.onText?.("好的。"); opts?.onText?.("我查"); return msg("好的。我查一下。", "tool_use", "search_wiki"); } throw new Error("boom"); };
  const { a, log } = await setup(create);
  await assert.rejects(a.turn("c1", "查", undefined, undefined, { onSentence: () => {} }));
  const last = (await log()).at(-1);
  assert.equal(last.failed, true); assert.equal(last.earlySpoken, "好的。");
});

// The `winner !== run` check in anthropicCreate is an extra safeguard that NO test here proves: with the SDK as it is, a
// stream's events in one network chunk are emitted without interleaving, and an aborted loser receives no further chunks,
// so loser text after the claim could not be produced on purpose (tried 2026-11-24; see the speak-while-writing report).
test("anthropicCreate with a hedge: onText carries the text of the reply that is returned", async () => {
  const slow = fakeStreamingFetch(() => ({ chunks: ["慢的", "一句。"] }), { firstMs: 400, chunkMs: 5 });
  const fast = fakeStreamingFetch(() => ({ chunks: ["快的", "一句。"] }), { firstMs: 10, chunkMs: 5 });
  let k = 0;
  const fetchImpl = ((url: any, init: any) => (k++ === 0 ? slow : fast)(url, init)) as typeof fetch;
  const create = anthropicCreate("fake-key", fetchImpl, 50, "claude-sonnet-5-5");
  const got: string[] = [];
  const res = await create({ model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }, { onText: (d) => got.push(d) });
  assert.equal((res.content[0] as Anthropic.TextBlock).text, "快的一句。");
  assert.deepEqual(got, ["快的", "一句。"]);
});

test("NDJSON route: sentences then final; an error after a sentence is the last line; the switch needs env AND page", async () => {
  assert.equal(replyStreamOn({}, { stream: true }), false);
  assert.equal(replyStreamOn({ REPLY_STREAM: "1" }, { stream: "yes" }), false);
  assert.equal(replyStreamOn({ REPLY_STREAM: "1" }, {}), false);
  assert.equal(replyStreamOn({ REPLY_STREAM: "1" }, { stream: true }), true);
  const srv = http.createServer((req, res) => sendTurnStream(res, { id: "s1" }, async (_signal, say) => {
    say("第一句。");
    if (req.url === "/fail") throw Object.assign(new Error("overloaded"), { status: 529 });
    return { reply: "第一句。", show: null, early: { spoken: "第一句。", rest: "" } };
  }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/ok`);
    assert.match(ok.headers.get("content-type") ?? "", /ndjson/);
    const lines = (await ok.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines, [{ t: "sentence", text: "第一句。" }, { t: "final", reply: "第一句。", show: null, early: { spoken: "第一句。", rest: "" }, sessionId: "s1" }]);
    const bad = (await (await fetch(`http://127.0.0.1:${port}/fail`)).text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(bad.length, 2); assert.equal(bad[1].t, "error"); assert.match(bad[1].error, /太忙/); assert.equal(bad[1].sessionId, "s1");
  } finally { srv.close(); }
});
