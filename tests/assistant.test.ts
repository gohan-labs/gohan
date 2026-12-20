import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";

function msg(content: any[], stop_reason: Anthropic.Message["stop_reason"]): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} as any } as Anthropic.Message;
}

async function setup(script: Anthropic.Message[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asst-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  await wiki.upsertPage({ title: "tidewell-core 上传模块", slug: "upload", type: "topic", summary: "处理上传。",
    timeline: [{ date: "2026-05-30", text: "修复内部端口问题", provenance: "observed", sources: ["git:6d1d013"] }] }, "test");
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift()!; };
  const a = new Assistant(wiki, create, { model: "claude-opus-5-5", logDir: path.join(dir, "log"), now: () => new Date("2026-10-29T21:40:00Z") });
  return { a, calls, dir };
}

test("find → show: the assistant searches, shows the page, and the screen is told to show it", async () => {
  const { a, calls } = await setup([
    msg([{ type: "tool_use", id: "t1", name: "search_wiki", input: { query: "上传" } }], "tool_use"),
    msg([{ type: "tool_use", id: "t2", name: "show_wiki_page", input: { slug: "upload" } }], "tool_use"),
    msg([{ type: "text", text: "找到了，是 5 月 30 日那次。" }], "end_turn"),
  ]);
  const r = await a.turn("c1", "帮我找一下上传端口那个问题");
  assert.equal(r.reply, "找到了，是 5 月 30 日那次。");
  assert.equal(r.show?.kind, "wiki");
  assert.equal(r.show?.kind === "wiki" && r.show.page.slug, "upload");
  // the search result and the page content were fed back to the model
  const last = calls[2]!.messages;
  assert.match(JSON.stringify(last), /upload/);
  assert.match(JSON.stringify(last), /修复内部端口问题/);
  assert.equal(calls[0]!.model, "claude-opus-5-5");
});

test("history is append-only across turns (full assistant content kept)", async () => {
  const { a, calls } = await setup([
    msg([{ type: "text", text: "晚上好。" }], "end_turn"),
    msg([{ type: "text", text: "好的。" }], "end_turn"),
  ]);
  await a.turn("c1", "你好");
  await a.turn("c1", "再见");
  const second = calls[1]!.messages;
  assert.equal(second.length, 3);
  assert.deepEqual(second[1], { role: "assistant", content: [{ type: "text", text: "晚上好。" }] });
});

test("hide_content tells the screen to put the content away", async () => {
  const { a } = await setup([
    msg([{ type: "tool_use", id: "t1", name: "hide_content", input: {} }], "tool_use"),
    msg([{ type: "text", text: "好，我们接着聊。" }], "end_turn"),
  ]);
  const r = await a.turn("c1", "回到刚才的话题");
  assert.deepEqual(r.show, { kind: "none" });
});

test("an unknown slug is a tool error, not a crash — and nothing is shown", async () => {
  const { a, calls } = await setup([
    msg([{ type: "tool_use", id: "t1", name: "show_wiki_page", input: { slug: "nope" } }], "tool_use"),
    msg([{ type: "text", text: "没找到。" }], "end_turn"),
  ]);
  const r = await a.turn("c1", "打开不存在的");
  assert.equal(r.show, null);
  assert.match(JSON.stringify(calls[1]!.messages), /No page with that slug/);
});

test("every turn is logged locally (the raw material for the nightly wiki), secrets redacted", async () => {
  const { a, dir } = await setup([msg([{ type: "text", text: "记下了。" }], "end_turn")]);
  await a.turn("c1", "my key is sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd");
  const lines = (await fs.readFile(path.join(dir, "log", "2026-10-29.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.role), ["user", "assistant"]);
  assert.doesNotMatch(lines[0].text, /sk-ant-api03-ABCDEF/);
});

test("a refusal still yields something to say", async () => {
  const { a } = await setup([msg([], "refusal")]);
  const r = await a.turn("c1", "…");
  assert.ok(r.reply.length > 0);
});

// ---- just-in-time project permission (like Claude Code: ask at the moment of need) ----
import type { ProjectAccess } from "../src/core/assistant";
import type { ProjectSource } from "../src/core/sources";

function projectsFake(grantedIds: string[] = []) {
  const src: ProjectSource = { id: "proj:/p/trip-plan-toolkit", label: "trip-plan-toolkit", path: "/p/trip-plan-toolkit", claudeDir: "/cc/x", sessions: 9, lastActive: null, git: true };
  const reads: string[] = [];
  const once = new Set<string>();
  const access: ProjectAccess = {
    list: async () => [src],
    allowed: async (s, conv) => grantedIds.includes(s.id) || once.has(conv + s.id),
    dayText: async (s, day) => { reads.push(`${s.label}@${day}`); return `Project ${s.label} — ${day}\n  author asked: 修复交接文档`; },
  };
  return { access, reads, once, src };
}
async function setupWith(script: Anthropic.Message[], projects: ProjectAccess) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asst-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift()!; };
  const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log"), now: () => new Date("2026-10-29T15:00:00Z"), projects });
  return { a, calls };
}

test("NOT allowed → nothing is read, the screen is asked for permission, the model is told", async () => {
  const { access, reads } = projectsFake();
  const { a, calls } = await setupWith([
    msg([{ type: "tool_use", id: "t1", name: "get_project_activity", input: { project: "trip-plan-toolkit", day: "today" } }], "tool_use"),
    msg([{ type: "text", text: "我需要你允许我读取 trip-plan-toolkit。" }], "end_turn"),
  ], access);
  const r = await a.turn("c1", "我下午在 trip-plan-toolkit 做了什么？");
  assert.deepEqual(reads, [], "nothing read without permission");
  assert.equal(r.permission?.label, "trip-plan-toolkit");
  assert.equal(r.permission?.day, new Date("2026-10-29T15:00:00Z").toLocaleDateString("sv-SE"));
  assert.match(JSON.stringify(calls[1]!.messages), /PERMISSION_REQUIRED/);
  // the project NAMES (not contents) are offered to the model so it can pick one
  assert.match(JSON.stringify(calls[0]!.system), /trip-plan-toolkit/);
});

test("allowed ONCE for this conversation → read; another conversation is still asked", async () => {
  const { access, reads, once, src } = projectsFake();
  once.add("c1" + src.id);
  const tool = { type: "tool_use", id: "t1", name: "get_project_activity", input: { project: "trip-plan", day: "yesterday" } };
  const { a } = await setupWith([
    msg([tool], "tool_use"), msg([{ type: "text", text: "你在修交接文档。" }], "end_turn"),
    msg([tool], "tool_use"), msg([{ type: "text", text: "需要你允许。" }], "end_turn"),
  ], access);
  const r1 = await a.turn("c1", "昨天呢？");
  assert.equal(r1.permission, undefined);
  assert.equal(reads.length, 1, "fuzzy name 'trip-plan' resolved and read once");
  const r2 = await a.turn("c2", "昨天呢？");
  assert.ok(r2.permission, "a different conversation does not inherit a one-time grant");
  assert.equal(reads.length, 1);
});

test("always allowed → read without asking", async () => {
  const { access, reads, src } = projectsFake([ "proj:/p/trip-plan-toolkit" ]);
  const { a } = await setupWith([
    msg([{ type: "tool_use", id: "t1", name: "get_project_activity", input: { project: "trip-plan-toolkit", day: "2026-10-28" } }], "tool_use"),
    msg([{ type: "text", text: "好的。" }], "end_turn"),
  ], access);
  const r = await a.turn("c1", "28 号做了什么");
  assert.equal(r.permission, undefined);
  assert.deepEqual(reads, [`${src.label}@2026-10-28`]);
});

test("long detail goes on screen (show_note); the model sees which projects are already allowed", async () => {
  const { access } = projectsFake(["proj:/p/trip-plan-toolkit"]);
  const { a, calls } = await setupWith([
    msg([{ type: "tool_use", id: "t1", name: "show_note", input: { title: "今天的 trip-plan-toolkit", points: ["做了网站方案", "评审三轮", "修好导航"] } }], "tool_use"),
    msg([{ type: "text", text: "你今天主要在做网站，细节在屏幕上。" }], "end_turn"),
  ], access);
  const r = await a.turn("c1", "我今天做了什么");
  assert.deepEqual(r.show, { kind: "note", title: "今天的 trip-plan-toolkit", points: ["做了网站方案", "评审三轮", "修好导航"] });
  assert.match(JSON.stringify(calls[0]!.system), /trip-plan-toolkit \(allowed\)/);
});

test("start_practice opens practice in the scene — a named topic is matched, an unknown one falls back to picking", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asst-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const script = [
    msg([{ type: "tool_use", id: "t1", name: "start_practice", input: { topic: "story pipeline" } }], "tool_use"),
    msg([{ type: "text", text: "好，我们来练 story pipeline。" }], "end_turn"),
    msg([{ type: "tool_use", id: "t2", name: "start_practice", input: { topic: "nonsense" } }], "tool_use"),
    msg([{ type: "text", text: "选一个话题吧。" }], "end_turn"),
  ];
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const a = new Assistant(wiki, async (p) => { calls.push(structuredClone(p)); return script.shift()!; }, {
    model: "m", logDir: path.join(dir, "log"), practiceTopics: async () => ["product-overview", "story-pipeline"],
  });
  const r1 = await a.turn("c1", "我们练一下 story pipeline");
  assert.deepEqual(r1.show, { kind: "practice", topic: "story-pipeline" });
  assert.match(JSON.stringify(calls[0]!.system), /Practice topics: product-overview, story-pipeline/);
  const r2 = await a.turn("c1", "练一下 nonsense");
  assert.deepEqual(r2.show, { kind: "practice", topic: "" });
});

test("two turns on one conversation never interleave (the second waits); a failed turn leaves the history usable", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asst-q-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const order: string[] = [];
  let calls = 0;
  const create: CreateMessage = async (p) => {
    calls++;
    const last = JSON.stringify(p.messages.at(-1));
    if (calls === 1) { order.push("slow:start"); await new Promise((r) => setTimeout(r, 80)); order.push("slow:end"); return msg([{ type: "tool_use", id: "t1", name: "hide_content", input: {} }], "tool_use"); }
    if (calls === 2) throw new Error("API 529 overloaded"); // the slow turn fails mid-loop (after a tool_use)
    order.push("second:" + (last.includes("第二句") ? "ok" : "?"));
    // the history must be well-formed: every assistant tool_use is followed by its tool_result
    const ms = p.messages;
    for (let i = 0; i < ms.length; i++) {
      const c: any = ms[i]!.content;
      if (ms[i]!.role === "assistant" && Array.isArray(c) && c.some((b: any) => b.type === "tool_use")) assert.ok(JSON.stringify(ms[i + 1]).includes("tool_result"), "orphan tool_use");
    }
    return msg([{ type: "text", text: "好。" }], "end_turn");
  };
  const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log") });
  const first = a.turn("c", "第一句").then(() => "ok", () => "failed");
  const second = a.turn("c", "第二句");
  assert.equal(await first, "failed");
  assert.equal((await second).reply, "好。");
  assert.deepEqual(order, ["slow:start", "slow:end", "second:ok"], "the second turn started only after the first finished");
});
