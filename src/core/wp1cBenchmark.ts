import type Anthropic from "@anthropic-ai/sdk";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant, type CreateMessage } from "./assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "./actions";
import { ActionService } from "./actionService";
import { JsonWikiStore } from "./wikiStore";
import type { GoogleApi } from "./mail";
import { readUsageLines, timingByModel, type TurnUsage } from "./usage";

// Fixed, synthetic, single-tool tasks. No account, credentials, real data or paid transport.
export const FIXTURE_VERSION = "wp1c-synthetic-v1";
export const EVALUATION_VERSION = "fact-v2-weekday-aliases";
export function matchesFact(reply: string, fact: string): boolean {
  const normalize = (s: string) => s.replace(/(?:星期|礼拜)([一二三四五六日天])/g, "周$1").replace(/周天/g, "周日");
  return normalize(reply).includes(normalize(fact));
}
const NOW = new Date("2026-11-04T10:00:00Z");
export const SCENARIOS = [
  ...["青松", "白鹭", "银杏", "海风", "晨星"].map((key, i) => ({
    id: `wiki-${i + 1}`, kind: "wiki" as const, tool: "search_wiki", key,
    input: { query: key }, prompt: `只搜索维基里「${key}」的记录，告诉我检索摘要中的地点，不打开页面。`,
    fact: ["牛津", "剑桥", "约克", "巴斯", "布里斯托"][i]!,
  })),
  ...["Maple", "Cedar", "Birch", "Willow", "Elm"].map((key, i) => ({
    id: `mail-${i + 1}`, kind: "mail" as const, tool: "mail_search", key,
    input: { preset: "none", query: key, days: 30, max: 10 },
    prompt: `搜索 ${key} 的邮件，告诉我列表里约定的星期，不打开邮件。`,
    fact: ["周一", "周二", "周三", "周四", "周五"][i]!,
  })),
];
export type Scenario = (typeof SCENARIOS)[number];
/** The speed group (plan 14 §6): ordinary words with no likely homophone, so recognition doesn't decide whether latency
 * gets measured at all. Same task shapes and ids as SCENARIOS. Group 17 misheard 面试 and Tesla (kept in its report); they
 * were replaced so this group can reach ten correct samples. Recognition itself is the accuracy group's question. */
export const SPEED_SCENARIOS: Scenario[] = [
  ...["预算", "合同", "报销", "旅行", "签证"].map((key, i) => ({
    id: `wiki-${i + 1}`, kind: "wiki" as const, tool: "search_wiki", key,
    input: { query: key }, prompt: `只搜索维基里「${key}」的记录，告诉我检索摘要中的地点，不打开页面。`,
    fact: ["牛津", "剑桥", "约克", "巴斯", "布里斯托"][i]!,
  })),
  ...["Apple", "Google", "Amazon", "Microsoft", "Nike"].map((key, i) => ({
    id: `mail-${i + 1}`, kind: "mail" as const, tool: "mail_search", key,
    input: { preset: "none", query: key, days: 30, max: 10 },
    prompt: `搜索 ${key} 的邮件，告诉我列表里约定的星期，不打开邮件。`,
    fact: ["周一", "周二", "周三", "周四", "周五"][i]!,
  })),
] as Scenario[];
export interface BenchmarkRow {
  scenario: string; model: string; phase: "warmup" | "sample";
  quality: { tool: boolean; retrieved: boolean; answer: boolean; noEffects: boolean; passed: boolean };
  usage: TurnUsage;
  /** Synthetic content only, for human quality review; never added to production usage logs. */
  review: { reply: string | null; toolResults: unknown[]; toolCalls: unknown[] };
}

/** Deterministic responses exercise plumbing only: never evidence of model quality or latency. */
export function offlineModel(s: Scenario): CreateMessage {
  let calls = 0;
  return async (params) => {
    const first = calls++ === 0;
    if (!first && !JSON.stringify(params.messages.at(-1)).includes(s.fact)) throw new Error("fixture fact missing from tool result");
    return {
      id: "offline", type: "message", role: "assistant", model: "offline-scripted",
      stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null,
      content: first ? [{ type: "tool_use", id: "offline-tool", name: s.tool, input: s.input }]
        : [{ type: "text", text: `检索结果是${s.fact}。` }],
      usage: { input_tokens: 0, output_tokens: 0 },
    } as Anthropic.Message;
  };
}

/** Strict in-memory Gmail: only the production reader's list/metadata GETs exist. */
export function fakeMailbox(pool: Scenario[] = SCENARIOS): GoogleApi {
  return { async call(method, p, opts) {
    if (method !== "GET") throw new Error("synthetic mailbox is read-only");
    const mails = pool.filter((s) => s.kind === "mail");
    if (p === "/gmail/v1/users/me/messages") {
      const q = opts?.query?.q ?? "";
      return { status: 200, json: { messages: mails.filter((s) => q.includes(s.key)).map((s) => ({ id: s.id })) } };
    }
    const s = mails.find((s) => p.startsWith(`/gmail/v1/users/me/messages/${s.id}?format=metadata&`));
    if (!s) throw new Error("unexpected synthetic mailbox request");
    return { status: 200, json: { id: s.id, threadId: s.id, internalDate: String(NOW.getTime()),
      snippet: `${s.key} 约定在${s.fact}见面。`, payload: { headers: [
        { name: "From", value: `${s.key} <hello@${s.key.toLowerCase()}.example>` },
        { name: "Subject", value: `${s.key} 见面安排` }, { name: "Date", value: NOW.toUTCString() },
      ] } } };
  } };
}

export async function runScenario(s: Scenario, model: string, create: CreateMessage, phase: BenchmarkRow["phase"] = "sample", pool: Scenario[] = SCENARIOS): Promise<BenchmarkRow> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-wp1c-"));
  try {
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    for (const item of pool.filter((x) => x.kind === "wiki")) {
      await wiki.upsertPage({ title: `行程记录 ${item.id}`, type: "topic", summary: `${item.key}的地点是${item.fact}。`, summaryProvenance: "confirmed", summarySources: [] }, "synthetic fixture");
    }
    const sessions = new Sessions();
    const session = sessions.get(undefined);
    const actions = new ActionService(new Registry({ readOnly: true }), sessions,
      new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
    const allowed = new Set(["search_wiki", "mail_search"]);
    let retrieved = false;
    const toolResults: unknown[] = [];
    const toolCalls: unknown[] = [];
    const guarded: CreateMessage = async (params, opts) => {
      const last = params.messages.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) {
        toolResults.push(...last.content.filter((b) => b.type === "tool_result"));
        retrieved ||= last.content.some((b) => b.type === "tool_result" && !b.is_error && JSON.stringify(b.content).includes(s.fact));
      }
      const response = await create({ ...params, tools: params.tools?.filter((t) => "name" in t && allowed.has(t.name)) }, opts);
      toolCalls.push(...response.content.filter((b) => b.type === "tool_use"));
      // Validate the whole response before Assistant can execute even its first tool.
      if (response.content.some((b) => b.type === "tool_use" && !allowed.has(b.name))) throw new Error("benchmark rejected a non-read tool");
      return response;
    };
    const usageDir = path.join(dir, "usage");
    const assistant = new Assistant(wiki, guarded, { model, actions, usageDir,
      logDir: path.join(dir, "log"), now: () => NOW, mail: () => fakeMailbox(pool) });
    let result: Awaited<ReturnType<Assistant["turn"]>> | undefined;
    try { result = await assistant.turn(session.id, s.prompt, session, undefined, { receivedAt: Date.now() }); }
    catch { /* failed turn stays in usage and the denominator; never a fast success */ }
    const [usage] = await readUsageLines(usageDir, [NOW.toISOString().slice(0, 10)]);
    if (!usage) throw new Error("benchmark produced no usage record");
    const ts = usage.timing?.tools ?? [];
    const tool = ts.length === 1 && ts[0]!.name === s.tool && ts[0]!.outcome === "ok";
    const answer = !!result && matchesFact(result.reply, s.fact);
    const noEffects = !result?.pending?.length && !result?.executed?.length;
    return { scenario: s.id, model, phase, quality: { tool, retrieved, answer, noEffects,
      passed: usage.outcome === "ok" && tool && retrieved && answer && noEffects }, usage,
      review: { reply: result?.reply ?? null, toolResults, toolCalls } };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function benchmarkSummary(rows: BenchmarkRow[]) {
  const samples = rows.filter((r) => r.phase === "sample");
  return timingByModel(samples.map((r) => r.usage)).map((g) => {
    const group = samples.filter((r) => r.model === g.model);
    const complete = SCENARIOS.every((s) => group.filter((r) => r.scenario === s.id).length === 1) && group.length === SCENARIOS.length;
    return { ...g, qualityPassed: group.filter((r) => r.quality.passed).length, aligned: complete,
      // Mechanical gate only. A human quality/safety review and live-read/voice cohorts remain required.
      mechanicalGate: complete && group.every((r) => r.quality.passed) && g.timing.turns >= 10
        && g.timing.route.median <= 4000 && g.timing.route.p90 <= 6000 };
  });
}

export async function runOfflineBenchmark() {
  const rows: BenchmarkRow[] = [];
  // Each sample starts a fresh conversation/store. API cache state is not simulated or inferred.
  for (const s of [SCENARIOS[0]!, SCENARIOS[5]!]) rows.push(await runScenario(s, "offline-scripted", offlineModel(s), "warmup"));
  // Alternate Wiki/mail so fixture categories are not separated by run order.
  for (let i = 0; i < 5; i++) for (const s of [SCENARIOS[i]!, SCENARIOS[i + 5]!]) rows.push(await runScenario(s, "offline-scripted", offlineModel(s)));
  return { fixtureVersion: FIXTURE_VERSION, evaluationVersion: EVALUATION_VERSION, mode: "offline-scripted", costUsd: 0,
    context: "fresh conversation per sample; fixed clock and fixtures; API cache not measured",
    acceptance: "plumbing only; no model, live-account, microphone or latency acceptance", rows, summary: benchmarkSummary(rows) };
}
