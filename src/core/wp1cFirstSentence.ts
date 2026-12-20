import type Anthropic from "@anthropic-ai/sdk";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant, type CreateMessage } from "./assistant";
import { buildServices } from "../server/services";
import { JsonWikiStore } from "./wikiStore";
import { earlyReadStats } from "./claimGuard";
import { readUsageLines, timingTable, type TurnUsage } from "./usage";

// WP1c offline speed baseline (docs/gohan/28 「离线测速方案」): request received → first sentence written, for turns
// that answer without a tool. In process: the real Assistant.turn, the production tool list (TOOLS + the server's
// registry built with fakes), a temporary directory, a synthetic wiki and no account. A turn whose first model call asks
// for a tool is stopped before any tool runs and counted on its own. What this does NOT show: speech recognition, TTS,
// the page, real history or real data — see the report's `limits`.

export const FIRST_SENTENCE_VERSION = "wp1c-first-sentence-v1";
export type PromptKind = "warmup" | "chat" | "explain" | "long";
export interface BenchPrompt { id: string; kind: PromptKind; text: string }

const CHAT = ["早上好！", "你叫什么名字？", "你最近怎么样？", "我有点累了，想歇会儿。", "晚安，明天见。",
  "你觉得周末适合做点什么放松一下？", "说句鼓励我的话吧。", "我今天跑了五公里。", "你喜欢什么颜色？", "好的，我知道了。"];
const EXPLAIN = ["为什么天空是蓝色的？", "简单解释一下什么是通货膨胀。", "光合作用是怎么回事？", "为什么飞机能飞起来？", "什么是机器学习？",
  "解释一下复利是什么意思。", "为什么会有四季？", "咖啡因为什么能让人提神？", "什么是区块链，简单说说。", "地震是怎么形成的？"];
const LONG = ["给我讲一个一分钟的小故事。", "用五句话介绍一下长城。", "详细讲讲怎么做西红柿炒鸡蛋，一步一步说。", "用六句话说说早起的好处。",
  "讲一个大概两分钟的睡前故事，关于一只小狐狸。", "用五句话讲讲人工智能的历史。", "给我念一首关于秋天的短诗，再用三句话讲讲它的意思。",
  "用八句话讲讲怎么准备一次面试。", "第一次去海边旅行要准备什么？详细说说，至少五句。", "用五句话讲讲月亮为什么会有阴晴圆缺。"];
/** 2 warm-ups (not counted), then the three kinds interleaved so run order doesn't separate them. */
export const PROMPTS: BenchPrompt[] = [
  { id: "warmup-1", kind: "warmup", text: "你好，在吗？" },
  { id: "warmup-2", kind: "warmup", text: "谢谢你，辛苦了。" },
  ...CHAT.flatMap((_, i) => [
    { id: `chat-${i + 1}`, kind: "chat" as const, text: CHAT[i]! },
    { id: `explain-${i + 1}`, kind: "explain" as const, text: EXPLAIN[i]! },
    { id: `long-${i + 1}`, kind: "long" as const, text: LONG[i]! },
  ]),
];

/** Synthetic wiki pages: the wiki title list in the prompt is not empty, as in daily use. Fictional content only. */
const WIKI = [
  { title: "读书笔记：时间管理", summary: "番茄工作法每段二十五分钟。" },
  { title: "旅行清单", summary: "出门前检查护照、充电器和雨伞。" },
  { title: "健身计划", summary: "每周跑步三次，每次五公里。" },
  { title: "菜谱：番茄炒蛋", summary: "先炒蛋，再炒番茄，最后合在一起。" },
  { title: "英语口语练习", summary: "每天练习十分钟自我介绍。" },
];

/** Thrown at a first call that asks for a tool: Assistant rolls the turn back and no tool runs. */
export class ToolTurnStopped extends Error {
  constructor(readonly tools: string[]) { super(`benchmark stopped a tool turn (${tools.join(", ")})`); }
}

export interface BenchRow {
  id: string; kind: PromptKind;
  outcome: "ok" | "tool" | "failed";
  /** stop_reason of every model call this turn made (one, unless something went wrong) */
  stopReasons: (string | null)[];
  toolNames: string[];
  /** a tool turn: sentences written before the tool (docs/gohan/15 §7 counts ≥2) */
  preToolSentences?: number;
  /** the first model call as the benchmark saw it (a tool turn's usage line has no attempt details: it was stopped) */
  firstCall?: Omit<SeenCall, "text" | "tools" | "stop">;
  /** the synthetic reply (or text before a tool), for review; never a production log */
  text: string;
  error?: string;
  usage: TurnUsage | null;
  /** what the production timing table counts for this turn (null: not a no-tool turn, or no first sentence) */
  firstSentenceMs: number | null;
}

/** Between Assistant and the model: records each call and stops a tool turn before Assistant can run the tool. */
export interface SeenCall { stop: string | null; text: string; tools: string[]; ms: number; outputTokens: number; firstContentMs?: number; firstSentenceMs?: number; hedged?: boolean }
export function stopTools(create: CreateMessage, seen: { calls: SeenCall[] }): CreateMessage {
  return async (params, opts) => {
    const t0 = Date.now();
    const res = await create(params, opts);
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
    const tools = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use").map((b) => b.name);
    const http = (res as any).http as { firstContentMs?: number; firstSentenceMs?: number; hedged?: boolean } | undefined;
    seen.calls.push({ stop: res.stop_reason, text, tools, ms: Date.now() - t0, outputTokens: res.usage?.output_tokens ?? 0,
      ...(http?.firstContentMs != null ? { firstContentMs: http.firstContentMs } : {}), ...(http?.firstSentenceMs != null ? { firstSentenceMs: http.firstSentenceMs } : {}), ...(http?.hedged ? { hedged: true } : {}) });
    if (res.stop_reason === "tool_use" || tools.length) throw new ToolTurnStopped(tools);
    return res;
  };
}

const NOW = new Date("2026-11-24T02:00:00Z");

/**
 * Runs the prompts in order, one fresh conversation each, on ONE Assistant (as the server keeps one). `create` is the
 * production streaming call (anthropicCreate) — wrapped by the caller for budget, never replaced by a non-streaming one.
 */
export async function runFirstSentenceBench(o: { create: CreateMessage; model: string; prompts?: BenchPrompt[]; onStart?: (p: BenchPrompt) => void; onRow?: (row: BenchRow) => Promise<void> | void; stopAfter?: (row: BenchRow) => boolean }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-wp1c-fs-"));
  try {
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    for (const p of WIKI) await wiki.upsertPage({ title: p.title, type: "topic", summary: p.summary, summaryProvenance: "confirmed", summarySources: [] }, "synthetic fixture");
    const noTool = async () => { throw new Error("benchmark: no tool or service may run"); };
    // The server's real registry (every action tool the model is offered), built with fakes that refuse to run.
    const { actions } = buildServices({
      dataDir: path.join(dir, "data"), readOnly: false, jobTracker: false, mailDry: () => true,
      docs: () => ({ root: path.join(dir, "docs") } as any), model: o.model, createModel: noTool as any, transcript: () => [],
      search: { budget: null } as any, exporter: {} as any, exportAvailable: () => [], gcal: () => null, calendarRecords: {} as any,
      agentSvc: {} as any, agentProjects: async () => [], gmail: () => null, canSendMail: () => false, self: () => "",
      mailRecords: {} as any, parse: () => ({}) as any, findSource: async () => null, inbox: () => {},
    });
    const seen = { calls: [] as SeenCall[] };
    const usageDir = path.join(dir, "usage");
    const assistant = new Assistant(wiki, stopTools(o.create, seen), {
      model: o.model, logDir: path.join(dir, "assistant"), usageDir, now: () => NOW, actions,
      earlierRead: async () => [], // 57 1c review S2-3: no carried block, so the benchmark stays comparable with earlier runs
      // a fresh install: no documents, projects or practice topics yet (the prompt lines they add stay as in production)
      docs: { titles: async () => [], read: noTool as any }, practiceTopics: async () => [],
      projects: { list: async () => [], allowed: async () => false, dayText: noTool as any },
      calendar: () => null, mail: () => null,
    });
    const rows: BenchRow[] = [];
    for (const p of o.prompts ?? PROMPTS) {
      o.onStart?.(p);
      const session = actions.sessions.get(undefined);
      const before = seen.calls.length;
      let reply = "", error: unknown;
      try { reply = (await assistant.turn(session.id, p.text, session, undefined, { receivedAt: Date.now() })).reply; }
      catch (e) { error = e; }
      const calls = seen.calls.slice(before);
      const lines = await readUsageLines(usageDir, [NOW.toISOString().slice(0, 10)]);
      const usage = lines.length === rows.length + 1 ? lines.at(-1)! : null; // exactly one line per turn, or it's not trusted
      const tool = error instanceof ToolTurnStopped;
      const outcome: BenchRow["outcome"] = tool ? "tool" : error || !usage || usage.outcome !== "ok" ? "failed" : "ok";
      const fs1 = usage && outcome === "ok" ? timingTable([usage]).firstSentence : null;
      const first = calls[0];
      const row: BenchRow = {
        id: p.id, kind: p.kind, outcome, stopReasons: calls.map((c) => c.stop), toolNames: calls.flatMap((c) => c.tools),
        ...(tool && first ? { preToolSentences: earlyReadStats(first.text, "tool_use").preToolSentences ?? 0 } : {}),
        ...(first ? { firstCall: { ms: first.ms, outputTokens: first.outputTokens, ...(first.firstContentMs != null ? { firstContentMs: first.firstContentMs } : {}), ...(first.firstSentenceMs != null ? { firstSentenceMs: first.firstSentenceMs } : {}), ...(first.hedged ? { hedged: true } : {}) } } : {}),
        text: tool ? first?.text ?? "" : reply,
        ...(error && !tool ? { error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "unknown" } : {}),
        usage, firstSentenceMs: fs1 && fs1.n === 1 ? fs1.median : null,
      };
      rows.push(row);
      await o.onRow?.(row);
      if (o.stopAfter?.(row)) break;
    }
    return { rows, summary: summarize(rows) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** The numbers the brief asks for, from the production timing table over the counted (non-warm-up) turns. */
export function summarize(rows: BenchRow[]) {
  const samples = rows.filter((r) => r.kind !== "warmup");
  const table = (rs: BenchRow[]) => timingTable(rs.filter((r) => r.outcome === "ok" && r.usage).map((r) => r.usage!));
  const all = table(samples);
  const byKind = Object.fromEntries((["chat", "explain", "long"] as const).map((k) => {
    const rs = samples.filter((r) => r.kind === k), t = table(rs);
    return [k, { samples: rs.length, ok: rs.filter((r) => r.outcome === "ok").length, toolTurns: rs.filter((r) => r.outcome === "tool").length,
      failed: rs.filter((r) => r.outcome === "failed").length, firstSentence: t.firstSentence, route: t.route, longReplies: t.earlyRead.longReplies }];
  }));
  const fsMs = samples.flatMap((r) => (r.firstSentenceMs != null ? [r.firstSentenceMs] : []));
  return {
    samples: samples.length, ok: samples.filter((r) => r.outcome === "ok").length,
    toolTurns: samples.filter((r) => r.outcome === "tool").length, failed: samples.filter((r) => r.outcome === "failed").length,
    /** request received → first sentence written (queue + build + first call's firstSentenceMs), no-tool turns only */
    firstSentence: all.firstSentence,
    withinTarget2500: fsMs.filter((x) => x <= 2500).length,
    /** no-tool turns whose first call wrote ≥201 output tokens (the design's own line) */
    noToolTurns: all.earlyRead.noToolTurns, longReplies: all.earlyRead.longReplies,
    longReplyShare: all.earlyRead.noToolTurns ? all.earlyRead.longReplies / all.earlyRead.noToolTurns : null,
    route: all.route, firstAttempt: all.firstAttempt, build: all.build,
    hedged: samples.filter((r) => r.usage?.timing?.attempts.some((a) => a.hedged)).length,
    byKind,
  };
}

// ---- zero-cost self-test: a fake Messages API that streams like the real one (SSE), behind the production client ----

export interface FakeReply { chunks: string[]; tool?: string; outputTokens?: number }
/** The fake API's answers: a one-sentence chat reply, a two-sentence explanation, a long answer, and two tool turns
 * (one with two sentences before the tool, one with none). */
export function fakeReply(text: string): FakeReply {
  const p = PROMPTS.find((x) => x.text === text);
  if (p?.id === "explain-3") return { chunks: ["好的，", "我先查一下。", "稍等，", "马上就好。"], tool: "search_wiki" };
  if (p?.id === "chat-4") return { chunks: [], tool: "about_remember" };
  if (p?.kind === "long") return { chunks: ["从前，", "有一只小狐狸。", ...Array.from({ length: 30 }, (_, i) => `它走过第${i + 1}座山，`), "最后回到了家。"], outputTokens: 320 };
  if (p?.kind === "explain") return { chunks: ["这是因为", "光会散射。", "蓝光散射得", "最多。"], outputTokens: 40 };
  return { chunks: ["你好", "呀"], outputTokens: 6 };
}
/**
 * A fetch for anthropicCreate: /v1/messages streams `reply(text)` as SSE text deltas, `chunkMs` apart; count_tokens
 * answers a fixed size. Nothing leaves the process. Proves plumbing only — never model latency.
 */
export function fakeStreamingFetch(reply: (userText: string) => FakeReply, o: { chunkMs?: number; firstMs?: number; inputTokens?: number } = {}): typeof fetch {
  const chunkMs = o.chunkMs ?? 20, firstMs = o.firstMs ?? 30;
  let n = 0;
  return (async (url: any, init: any) => {
    const u = String(url instanceof Request ? url.url : url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const headers = { "request-id": `fake-${++n}` };
    if (u.includes("/v1/messages/count_tokens")) return new Response(JSON.stringify({ input_tokens: o.inputTokens ?? 5000 }), { headers: { ...headers, "content-type": "application/json" } });
    if (!u.endsWith("/v1/messages") || !body.stream) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fake: streaming /v1/messages only" } }), { status: 400, headers: { ...headers, "content-type": "application/json" } });
    const last = body.messages.at(-1);
    const userText = typeof last.content === "string" ? last.content : last.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const r = reply(userText);
    const out = r.outputTokens ?? r.chunks.join("").length;
    const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const parts: string[] = [ev("message_start", { message: { id: `msg_fake_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })];
    let idx = 0;
    if (r.chunks.length) {
      parts.push(ev("content_block_start", { index: idx, content_block: { type: "text", text: "" } }));
      for (const c of r.chunks) parts.push(ev("content_block_delta", { index: idx, delta: { type: "text_delta", text: c } }));
      parts.push(ev("content_block_stop", { index: idx++ }));
    }
    if (r.tool) {
      parts.push(ev("content_block_start", { index: idx, content_block: { type: "tool_use", id: `toolu_fake_${n}`, name: r.tool, input: {} } }));
      parts.push(ev("content_block_delta", { index: idx, delta: { type: "input_json_delta", partial_json: "{}" } }));
      parts.push(ev("content_block_stop", { index: idx++ }));
    }
    parts.push(ev("message_delta", { delta: { stop_reason: r.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: out } }));
    parts.push(ev("message_stop", {}));
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        await new Promise((res) => setTimeout(res, firstMs));
        for (const p of parts) {
          ctrl.enqueue(enc.encode(p));
          if (p.startsWith("event: content_block_delta")) await new Promise((res) => setTimeout(res, chunkMs));
        }
        ctrl.close();
      },
    });
    return new Response(stream, { headers: { ...headers, "content-type": "text/event-stream" } });
  }) as typeof fetch;
}
