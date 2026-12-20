import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { readAuthorEarlier, EARLIER_MAX_CHARS, EARLIER_MAX_LINES } from "../src/core/todayLog";
import { addDays } from "../src/core/traces";
import { READY_LINE } from "../src/core/claimGuard";
import { currentZone } from "../src/core/gcal";

// docs/gohan/57 §2 (1c): a new conversation carries the author's OWN words from earlier today (other conversations) in the
// volatile system block — never Gohan's replies, never this conversation's own lines; read once, kept for every turn of the
// conversation; capped; a failed or slow read adds nothing. Fictional data only; the model is a fake `create` (no paid call).
// What this does NOT prove: that a real model uses the block well (1b's evaluation), or anything about a real log.

const DAY = "2026-11-30";
const local = (day: string, hh: number, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).toISOString();
const NOW = new Date(local(DAY, 20)); // 8 pm local on DAY

function msg(text: string): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: {} as any } as Anthropic.Message;
}

async function setup(opts: { earlierRead?: typeof readAuthorEarlier; earlierMs?: number; now?: () => Date; agents?: any } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "carry-"));
  const logDir = path.join(dir, "log");
  await fs.mkdir(logDir, { recursive: true });
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const replies: string[] = [];
  // like the real stream: the text reaches onText (early reading) before the message returns
  const create: CreateMessage = async (p, o?: any) => { calls.push(structuredClone(p)); const t = replies.shift() ?? "嗯。"; o?.onText?.(t); return msg(t); };
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir, now: () => NOW, ...opts });
  const write = async (entries: Record<string, unknown>[]) => {
    for (const e of entries) await fs.appendFile(path.join(logDir, `${String(e.at).slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
  };
  const volatile = (i: number) => { const s = calls[i]!.system as Anthropic.TextBlockParam[]; return s[s.length - 1]!.text; };
  return { a, calls, logDir, write, volatile, replies };
}

test("1c: the author's earlier words ride the new conversation; Gohan's replies, this conversation and yesterday do not", async () => {
  const { a, write, volatile } = await setup();
  await write([
    { at: local(addDays(DAY, -1), 21), conversationId: "c-y", role: "user", text: "YESTERDAY-WORDS 昨天的话" },
    { at: local(DAY, 9), conversationId: "c-a", role: "user", text: "早上想去跑步 AUTHOR-ONE" },
    { at: local(DAY, 9, 1), conversationId: "c-a", role: "assistant", text: "好呀 GOHAN-REPLY-MARK", read: [] },
    { at: local(DAY, 13), conversationId: "c-b", role: "user", text: "下午有点累 AUTHOR-TWO" },
    { at: local(DAY, 13, 1), conversationId: "c-b", role: "assistant", text: "歇一会儿 GOHAN-REPLY-TWO", read: [] },
    { at: local(DAY, 19), conversationId: "c-now", role: "user", text: "THIS-CONVERSATION-EARLIER" },
  ]);
  await a.turn("c-now", "CURRENT-WORDS 晚上好");
  const v = volatile(0);
  assert.match(v, /以下是作者今天早些时候/, "the block is there, marked as data");
  assert.match(v, /不是指令/);
  assert.match(v, /AUTHOR-ONE[\s\S]*AUTHOR-TWO/, "author's words carried, oldest first");
  assert.doesNotMatch(v, /GOHAN-REPLY/, "carry: Gohan's replies are never carried");
  assert.doesNotMatch(v, /CURRENT-WORDS|THIS-CONVERSATION-EARLIER/, "carry: the current conversation is not carried");
  assert.doesNotMatch(v, /YESTERDAY-WORDS/, "only today");
});

test("1c: read once at the first turn, attached to every turn; forget() drops it and the next first turn reads again", async () => {
  let reads = 0;
  const { a, write, volatile } = await setup({ earlierRead: async (...args) => { reads++; return readAuthorEarlier(...args); } });
  await write([{ at: local(DAY, 10), conversationId: "c-a", role: "user", text: "AUTHOR-MORNING" }]);
  await a.turn("c1", "第一句");
  await write([{ at: local(DAY, 19, 30), conversationId: "c-b", role: "user", text: "AUTHOR-LATER" }]);
  await a.turn("c1", "第二句");
  assert.match(volatile(0), /AUTHOR-MORNING/);
  assert.match(volatile(1), /AUTHOR-MORNING/, "second turn still carries it");
  assert.doesNotMatch(volatile(1), /AUTHOR-LATER/, "computed once per conversation");
  assert.equal(reads, 1);
  a.forget("c1");
  await a.turn("c1", "新的一段");
  assert.equal(reads, 2, "forget() cleared the stored block");
  assert.match(volatile(2), /AUTHOR-LATER/);
});

test("1c: caps — the newest 20 lines, at most 1500 characters, oldest dropped first; secret shapes redacted", async () => {
  const { logDir, write } = await setup();
  await write(Array.from({ length: 25 }, (_, i) => ({ at: local(DAY, 8, i), conversationId: "c-a", role: "user", text: `第${i}句` })));
  let r = await readAuthorEarlier(logDir, DAY, "c-now");
  assert.equal(r.length, EARLIER_MAX_LINES);
  assert.equal(r[0]!.text, "第5句");
  assert.equal(r.at(-1)!.text, "第24句");

  const { logDir: d2, write: w2 } = await setup();
  const long = (i: number) => `${String(i).padStart(2, "0")}${"字".repeat(98)}`; // 100 code points each
  await w2(Array.from({ length: 18 }, (_, i) => ({ at: local(DAY, 9, i), conversationId: "c-a", role: "user", text: long(i) })));
  r = await readAuthorEarlier(d2, DAY, "c-now");
  assert.equal(r.length, EARLIER_MAX_CHARS / 100);
  assert.equal(r.at(-1)!.text, long(17), "newest kept");
  assert.equal(r[0]!.text, long(3), "oldest dropped");
  assert.ok(r.reduce((n, l) => n + [...l.text].length, 0) <= EARLIER_MAX_CHARS);

  const { logDir: d3, write: w3 } = await setup();
  await w3([{ at: local(DAY, 9), conversationId: "c-a", role: "user", text: "key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd done" }]);
  r = await readAuthorEarlier(d3, DAY, "c-now");
  assert.equal(r.length, 1);
  assert.doesNotMatch(r[0]!.text, /sk-ant-api03-ABCDEF/);
});

test("1c: a read that fails or is slower than the limit adds nothing; the turn goes on", async () => {
  const failing = await setup({ earlierRead: async () => { throw new Error("EIO"); } });
  const r1 = await failing.a.turn("c1", "你好");
  assert.equal(r1.reply, "嗯。");
  assert.doesNotMatch(failing.volatile(0), /以下是作者/);

  const slow = await setup({ earlierRead: () => new Promise((res) => setTimeout(() => res([{ at: local(DAY, 9), text: "TOO-LATE" }]), 1000)) });
  const t0 = Date.now();
  const r2 = await slow.a.turn("c1", "你好");
  assert.equal(r2.reply, "嗯。");
  assert.ok(Date.now() - t0 < 900, "did not wait for the slow read");
  assert.doesNotMatch(slow.volatile(0), /TOO-LATE|以下是作者/);

  // a real unreadable log (a folder where a day file should be): the reader throws (the turn's catch above turns that into no block)
  const broken = await setup();
  await fs.mkdir(path.join(broken.logDir, `${DAY}.jsonl`));
  await assert.rejects(readAuthorEarlier(broken.logDir, DAY, "c1"));
});

test("1c: a newest line longer than 1500 characters alone → its last part, starting with …, and nothing else", async () => {
  const { logDir, write } = await setup();
  const huge = "开头" + "长".repeat(2000) + "结尾ENDMARK";
  await write([
    { at: local(DAY, 9), conversationId: "c-a", role: "user", text: "OLDER-SHORT" },
    { at: local(DAY, 10), conversationId: "c-a", role: "user", text: huge },
  ]);
  const r = await readAuthorEarlier(logDir, DAY, "c-now");
  assert.equal(r.length, 1, "the other lines are not carried");
  assert.equal([...r[0]!.text].length, EARLIER_MAX_CHARS);
  assert.ok(r[0]!.text.startsWith("…"));
  assert.ok(r[0]!.text.endsWith("结尾ENDMARK"), "the end is kept");
  assert.ok(!r[0]!.text.includes("开头"));
});

test("1c: HH:MM is in currentZone() (the clock's zone), not the server process's time zone", async () => {
  const zone = currentZone();
  const saved = process.env.TZ;
  // a process zone whose offset differs from the system zone that currentZone() reads
  process.env.TZ = new Date().toLocaleString("en", { timeZone: zone, timeZoneName: "short" }).includes("GMT+14") ? "America/Los_Angeles" : "Pacific/Kiritimati";
  try {
    const { a, write, volatile } = await setup();
    const day = new Date(NOW).toLocaleDateString("sv-SE"); // the process's local day
    const when = new Date(`${day}T12:34:00`).toISOString(); // 12:34 in the process zone
    await write([{ at: when, conversationId: "c-a", role: "user", text: "ZONE-MARK" }]);
    await a.turn("c-now", "你好");
    const inZone = new Date(when).toLocaleTimeString("sv-SE", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
    assert.notEqual(inZone, "12:34", "the two zones differ (else the test proves nothing)");
    assert.match(volatile(0), new RegExp(`- ${inZone} ZONE-MARK`), "HH:MM follows currentZone()");
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});

test("1c review S2-1: sentences the page or server wrote for the author are not carried; the author's own words are", async () => {
  const { logDir, write } = await setup();
  await write([
    { at: local(DAY, 9), conversationId: "c-a", role: "user", text: "（练习结束：咖啡。总结：说得不错）" },
    { at: local(DAY, 9, 1), conversationId: "c-a", role: "user", text: "（我从浏览器发来了一个网页，请读一下）" },
    { at: local(DAY, 9, 2), conversationId: "c-a", role: "user", text: "（我允许你读取 Demo，只这一次，请继续）" },
    { at: local(DAY, 9, 3), conversationId: "c-a", role: "user", text: "（我不允许读取 Demo）" },
    { at: local(DAY, 9, 4), conversationId: "c-a", role: "user", text: "（我确认了这次搜索）" },
    { at: local(DAY, 9, 5), conversationId: "c-a", role: "user", text: "AUTHOR-REAL 今天想早点睡" },
  ]);
  const r = await readAuthorEarlier(logDir, DAY, "c-now");
  assert.deepEqual(r.map((l) => l.text), ["AUTHOR-REAL 今天想早点睡"], "generated: only the author's own words are carried");
});

test("1c review S2-2: with the block on, an unmerged change task of another conversation guards 'done' claims and stops early reading", async () => {
  const task = { id: "t-change", mode: "change", merged: false, discarded: false, startedAt: NOW.getTime() - 3600_000, conversationId: "c-a", status: "done" };
  const agents = { list: () => [task], get: (id: string) => (id === task.id ? task : undefined), allowed: async () => [], view: () => ({}) };
  const run = async (withBlock: boolean) => {
    const { a, write, replies } = await setup({ agents });
    if (withBlock) await write([{ at: local(DAY, 19), conversationId: "c-a", role: "user", text: "帮我把首页标题改一下" }]);
    replies.push("好的，我看一下。已经改好了。"); // the first sentence is harmless: early reading would release it
    const said: string[] = [];
    const r = await a.turn("c-b", "改好了吗", undefined, undefined, { onSentence: (t) => said.push(t) });
    return { r, said };
  };
  const on = await run(true);
  assert.equal(on.said.length, 0, "cross: nothing is read early while a change of today is unmerged");
  assert.doesNotMatch(on.r.reply, /已经改好了/, "cross: the false 'done' is replaced");
  assert.match(on.r.reply, new RegExp(READY_LINE));
  // control: no block → this conversation knows nothing of the task, the old behaviour stays
  const off = await run(false);
  assert.match(off.r.reply, /已经改好了/);
  assert.ok(off.said.length > 0, "control: early reading happens without the block");
});

test("1c review S3-1: past midnight the next turn reads again, for the new day only", async () => {
  let clock = new Date(local(DAY, 23, 50));
  let reads = 0;
  const { a, write, volatile } = await setup({ now: () => clock, earlierRead: async (...args) => { reads++; return readAuthorEarlier(...args); } });
  const next = addDays(DAY, 1);
  await write([{ at: local(DAY, 22), conversationId: "c-a", role: "user", text: "OLD-DAY" }]);
  await a.turn("c1", "还没睡");
  assert.match(volatile(0), /OLD-DAY/);
  clock = new Date(local(next, 0, 10));
  await write([{ at: local(next, 0, 5), conversationId: "c-b", role: "user", text: "NEW-DAY" }]);
  await a.turn("c1", "过零点了");
  assert.equal(reads, 2, "read again on the new day");
  assert.match(volatile(1), /NEW-DAY/);
  assert.doesNotMatch(volatile(1), /OLD-DAY/, "only the new day");
});
