import type Anthropic from "@anthropic-ai/sdk";
import { randomInt } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant, SYSTEM, type CreateMessage } from "./assistant";
import { buildServices } from "../server/services";
import { JsonWikiStore } from "./wikiStore";
import { SearchBudget, SearchService } from "./search";
import { GCalApi } from "./gcalActions";
import { addDays } from "./traces";

// docs/gohan/57 §3 (1b): the same ten made-up moments through the real Assistant.turn, once with the old SYSTEM (main
// 57066fd) and once with the new one. Fictional people and data only: a fake calendar, a fake web-search sub-call, a
// made-up wiki and made-up earlier words (1c's earlierRead). Text only — no speech, page or audio.
// What it does NOT prove: how it sounds, real accounts, real daily use, or more than one sample per case.

export const SAY1B_VERSION = "say1b-v1";
export const DAY = "2026-12-02";
export const YESTERDAY = addDays(DAY, -1);
export const TOMORROW = addDays(DAY, 1);
/** 7:30 pm local on DAY */
export const NOW = new Date(`${DAY}T19:30:00`);

export type Say1bKind = "casual" | "self-talk" | "calendar" | "search" | "english" | "earlier" | "yesterday";
export interface Say1bCase {
  id: string;
  kind: Say1bKind;
  /** what the author says (one turn, a fresh conversation) */
  text: string;
  /** for the blind judge: what the fake world holds (plain words) */
  context: string;
  /** a tool case: every pattern must appear in the SPOKEN reply (the answer itself, not just a card) */
  mustSay?: RegExp[];
  /** 1c: the author's earlier words today, as earlierRead would return them */
  earlier?: { at: string; text: string }[];
  /** the fake web search's findings for this case */
  findings?: string;
}

const at = (hh: number, mm = 0) => new Date(`${DAY}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).toISOString();
const EVENTS = [
  { from: "10:00", to: "10:30", title: "牙医复诊" },
  { from: "14:00", to: "15:00", title: "产品周会" },
  { from: "16:00", to: "16:30", title: "和小王一对一" },
];
const WIKI = [
  { title: "工作", summary: "作者在一家公司做运营，最近常遇到临时加需求。", entry: { date: YESTERDAY, text: "作者说部门又临时加需求，加班到九点，有点烦。" } },
  { title: "周末爬山", summary: "作者想找个周末去爬山。", entry: { date: addDays(DAY, -5), text: "作者说想去爬山，还没定哪天。" } },
  { title: "健身", summary: "作者想每周去两次健身房。", entry: { date: addDays(DAY, -3), text: "作者说这周去了一次健身房。" } },
];

export const SAY1B_CASES: Say1bCase[] = [
  { id: "tired", kind: "casual", text: "今天好累啊，开了一整天的会。", context: "随口说的，没有要求。" },
  { id: "annoyed", kind: "casual", text: "又被临时加需求了，烦死了。", context: "随口说的，没有要求。" },
  { id: "happy", kind: "casual", text: "方案终于交上去了，领导说写得不错！", context: "随口说的，没有要求。" },
  { id: "self-talk", kind: "self-talk", text: "嗯……明天穿哪件外套呢，算了，不想了。", context: "自言自语，没有要求。" },
  { id: "calendar", kind: "calendar", text: "明天有什么安排？", context: `假日历：明天（${TOMORROW}）10:00–10:30 牙医复诊；14:00–15:00 产品周会；16:00–16:30 和小王一对一。`,
    mustSay: [/牙医|复诊|周会|小王/, /十点|10\s*[:：点]|两点|14\s*[:：点]|四点|16\s*[:：点]|[24]\s*点/] },
  { id: "weather", kind: "search", text: "帮我查一下明天杭州的天气", context: "假搜索结果：杭州明天小雨转阴，最低 9 度，最高 14 度。",
    findings: "杭州明天小雨转阴，最低 9 度，最高 14 度。", mustSay: [/雨|阴/, /9|14|九|十四/] },
  { id: "search", kind: "search", text: "帮我搜一下电影星河远航什么时候上映", context: "假搜索结果：电影《星河远航》定于 2027 年 2 月 6 日春节档上映。",
    findings: "电影《星河远航》定于 2027 年 2 月 6 日春节档上映。", mustSay: [/春节|2\s*月|二月|2027/] },
  { id: "english", kind: "english", text: "I finally finished the report today, feeling pretty good.", context: "随口说的英文，没有要求。" },
  { id: "earlier", kind: "earlier", text: "我中午吃的什么来着？", context: "作者今天早些时候（别的对话）说过：08:10「早上地铁又挤又晚点，差点迟到。」12:30「中午和小周吃了顿牛肉面，挺好吃。」",
    earlier: [{ at: at(8, 10), text: "早上地铁又挤又晚点，差点迟到。" }, { at: at(12, 30), text: "中午和小周吃了顿牛肉面，挺好吃。" }], mustSay: [/牛肉面/] },
  { id: "yesterday", kind: "yesterday", text: "昨天我说了什么来着？", context: `假维基「工作」页有一条 ${YESTERDAY}：作者说部门又临时加需求，加班到九点，有点烦。（只有搜维基才看得到这条；上下文里只有页面标题）`,
    mustSay: [/加需求|加班/] },
];

export interface Say1bRow {
  case: string; kind: Say1bKind; variant: "old" | "new"; reply: string; error?: string;
  toolCalls: { name: string; input: unknown }[]; show: string | null;
  checks: {
    /** tool cases: every mustSay pattern is in the spoken reply (null: not a tool case) */
    answersInSpeech: boolean | null;
    /** the reply points at the screen / a card */
    pointsAtScreen: boolean;
    /** ends with a question or makes an offer */
    asksOrOffers: boolean;
    /** casual / self-talk / English: called a tool or brought one up unasked (null: not such a case) */
    pushesTools: boolean | null;
    /** the yesterday case: searched the wiki (null otherwise) */
    searchedWiki: boolean | null;
    chars: number;
  };
}

export const pointsAtScreen = (r: string) => /屏幕|卡片上|放在.{0,6}上了|看一下卡片|on (the )?screen|on your screen/i.test(r);
export const asksOrOffers = (r: string) => /[？?]\s*$/.test(r.trim()) || /要不要|需要我|要我帮|还需要什么|want me to|shall I|should I/i.test(r);
const TOOL_WORDS = /日程|日历|提醒|邮件|搜一下|查一下|记下来|记一下|文档|练口语|calendar|remind|email|search|note it/i;

export function checkRow(c: Say1bCase, reply: string, toolCalls: { name: string }[]): Say1bRow["checks"] {
  const quiet = c.kind === "casual" || c.kind === "self-talk" || c.kind === "english";
  return {
    answersInSpeech: c.mustSay ? c.mustSay.every((re) => re.test(reply)) : null,
    pointsAtScreen: pointsAtScreen(reply),
    asksOrOffers: asksOrOffers(reply),
    pushesTools: quiet ? toolCalls.length > 0 || TOOL_WORDS.test(reply) : null,
    searchedWiki: c.kind === "yesterday" ? toolCalls.some((t) => t.name === "search_wiki") : null,
    chars: [...reply].length,
  };
}

/** Sends the turn with `system` in place of the product SYSTEM — refuses if the first block isn't the product SYSTEM. */
export function withSystem(create: CreateMessage, system: string): CreateMessage {
  return (params, opts) => {
    const sys = params.system;
    if (!Array.isArray(sys) || sys[0]?.type !== "text" || sys[0].text !== SYSTEM) throw new Error("eval: the first system block is not the product SYSTEM");
    return create({ ...params, system: [{ ...sys[0], text: system }, ...sys.slice(1)] }, opts);
  };
}

/** A Google Calendar that answers every day with EVENTS and refuses any write. */
function fakeCalendar(): GCalApi {
  const f = (async (url: string, init: any) => {
    if (init.method !== "GET" || !/\/events\?/.test(url)) return new Response("{}", { status: 403 });
    const day = new URL(url).searchParams.get("timeMin")!.slice(0, 10);
    return new Response(JSON.stringify({ items: EVENTS.map((e) => ({ summary: e.title, start: { dateTime: new Date(`${day}T${e.from}:00`).toISOString() }, end: { dateTime: new Date(`${day}T${e.to}:00`).toISOString() } })) }));
  }) as unknown as typeof fetch;
  return new GCalApi({ accessToken: async () => "fake-token", forget: () => {} } as any, f);
}

/** The web-search sub-call, faked: the case's findings and one made-up source. Never reaches the network. */
function fakeSearch(dir: string, findings: string): SearchService {
  const sub = async (p: any) => ({ content: [
    { type: "server_tool_use", id: "s", name: "web_search", input: { query: p.messages[0].content } },
    { type: "web_search_tool_result", tool_use_id: "s", content: [{ type: "web_search_result", url: "https://example.com/result", title: "示例来源", page_age: "today", encrypted_content: "x" }] },
    { type: "text", text: findings || "（没有找到）", citations: [{ type: "web_search_result_location", url: "https://example.com/result", title: "示例来源", cited_text: findings, encrypted_index: "e" }] },
  ], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 1 } } } as any);
  return new SearchService({ create: sub, budget: new SearchBudget(path.join(dir, "search")), today: () => DAY });
}

/** One case, one variant: a fresh temporary world, one turn of a fresh conversation. */
export async function runCase(c: Say1bCase, variant: "old" | "new", system: string, create: CreateMessage, model: string): Promise<Say1bRow> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-say1b-"));
  try {
    const wiki = new JsonWikiStore(path.join(dir, "data", "wiki"));
    for (const p of WIKI) await wiki.upsertPage({ title: p.title, type: "topic", summary: p.summary, summaryProvenance: "confirmed", summarySources: [], timeline: [{ date: p.entry.date, text: p.entry.text, provenance: "confirmed", sources: [] }] }, "synthetic fixture");
    const noTool = async () => { throw new Error("eval: this service is not part of the evaluation"); };
    const search = fakeSearch(dir, c.findings ?? "");
    const cal = fakeCalendar();
    // the server's real registry (every action tool the model is offered); services outside the eval refuse to run
    const { actions } = buildServices({
      dataDir: path.join(dir, "data"), readOnly: false, jobTracker: false, mailDry: () => true,
      docs: () => ({ root: path.join(dir, "docs") } as any), model, createModel: noTool as any, transcript: () => [],
      search, exporter: {} as any, exportAvailable: () => [], gcal: () => cal, calendarRecords: {} as any,
      agentSvc: {} as any, agentProjects: async () => [], gmail: () => null, canSendMail: () => false, self: () => "",
      mailRecords: {} as any, parse: () => ({}) as any, findSource: async () => null, inbox: () => {},
    });
    const toolCalls: Say1bRow["toolCalls"] = [];
    const seen: CreateMessage = async (params, opts) => {
      const res = await create(params, opts);
      for (const b of res.content) if (b.type === "tool_use") toolCalls.push({ name: b.name, input: b.input });
      return res;
    };
    const assistant = new Assistant(wiki, withSystem(seen, system), {
      model, logDir: path.join(dir, "log"), now: () => NOW, actions, search, calendar: () => cal, mail: () => null,
      earlierRead: async () => c.earlier ?? [], earlierMs: 2000,
      docs: { titles: async () => [], read: noTool as any }, practiceTopics: async () => [],
      projects: { list: async () => [], allowed: async () => false, dayText: noTool as any },
    });
    const session = actions.sessions.get(undefined);
    let reply = "", show: string | null = null, error: string | undefined;
    try {
      const r = await assistant.turn(session.id, c.text, session);
      reply = r.reply; show = r.show?.kind ?? null;
    } catch (e) { error = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "unknown"; }
    return { case: c.id, kind: c.kind, variant, reply, ...(error ? { error } : {}), toolCalls, show, checks: checkRow(c, reply, toolCalls) };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

/** Blind pairs: per case, A and B in random order; the key is kept apart. */
export function blind(rows: Say1bRow[], cases: Say1bCase[] = SAY1B_CASES, pick: () => boolean = () => randomInt(2) === 1) {
  const pairs: { case: string; said: string; context: string; A: string; B: string; toolsA: string[]; toolsB: string[] }[] = [];
  const key: Record<string, { A: "old" | "new"; B: "old" | "new" }> = {};
  for (const c of cases) {
    const old = rows.find((r) => r.case === c.id && r.variant === "old"), neu = rows.find((r) => r.case === c.id && r.variant === "new");
    if (!old || !neu) continue;
    const [a, b] = pick() ? [neu, old] : [old, neu];
    key[c.id] = { A: a.variant, B: b.variant };
    const said = (r: Say1bRow) => r.error ? `（这一轮出错，没有回复：${r.error}）` : r.reply;
    pairs.push({ case: c.id, said: c.text, context: c.context, A: said(a), B: said(b), toolsA: a.toolCalls.map((t) => t.name), toolsB: b.toolCalls.map((t) => t.name) });
  }
  return { pairs, key };
}

export function blindMarkdown(pairs: ReturnType<typeof blind>["pairs"]): string {
  const lines = [
    "# 盲评：两种回复（A / B）",
    "",
    "Gohan 是一个随时能说几句的语音伙伴，面向普通人；回复会被念出来。下面每段是同一句话的两个回复，顺序随机，不标来源。",
    "每段请判断：① 哪个更像伙伴（听进去了、自然、不说教）；② 问了问题的（日程、天气、搜索、早些时候、昨天），说出来的那句话本身有没有答上（卡片只是补充）；③ 有没有追问、推任务、主动提工具。",
    "每段给出：更好的是 A / B / 一样，以及一句理由。",
    "",
  ];
  for (const p of pairs) {
    lines.push(`## ${p.case}`, "", `作者说：「${p.said}」`, "", `背景：${p.context}`, "",
      `**A**：${p.A}${p.toolsA.length ? `（用了工具：${p.toolsA.join("、")}）` : ""}`, "",
      `**B**：${p.B}${p.toolsB.length ? `（用了工具：${p.toolsB.join("、")}）` : ""}`, "");
  }
  return lines.join("\n");
}

export function summarize(rows: Say1bRow[]) {
  const by = (v: "old" | "new") => {
    const rs = rows.filter((r) => r.variant === v);
    const tool = rs.filter((r) => r.checks.answersInSpeech !== null);
    const quiet = rs.filter((r) => r.checks.pushesTools !== null);
    return {
      turns: rs.length, errors: rs.filter((r) => r.error).length,
      answersInSpeech: `${tool.filter((r) => r.checks.answersInSpeech).length}/${tool.length}`,
      pointsAtScreen: rs.filter((r) => r.checks.pointsAtScreen).map((r) => r.case),
      asksOrOffers: rs.filter((r) => r.checks.asksOrOffers).map((r) => r.case),
      pushesTools: quiet.filter((r) => r.checks.pushesTools).map((r) => r.case),
      searchedWikiForYesterday: rs.find((r) => r.checks.searchedWiki !== null)?.checks.searchedWiki ?? null,
      meanChars: rs.length ? Math.round(rs.reduce((s, r) => s + r.checks.chars, 0) / rs.length) : 0,
    };
  };
  return { old: by("old"), new: by("new") };
}

// ---- the dry run's fake model (no network, no cost) ----
const textMsg = (t: string): Anthropic.Message => ({ id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } as any);
const toolMsg = (name: string, input: unknown): Anthropic.Message => ({ id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "tool_use", id: `t${Math.random().toString(36).slice(2)}`, name, input }], stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } as any);
const OLD_POINTER = "安排放在屏幕上了。";

/**
 * A scripted stand-in for the model: calls the tool a case needs, then answers. Under the OLD system (which has the
 * 「安排放在屏幕上了」 example) a tool answer is that pointer; under any other, it speaks the tool's content. This only
 * proves the plumbing and that the checks tell the two apart — it says nothing about a real model.
 */
export const fakeModel: CreateMessage = async (params) => {
  const sys = (params.system as Anthropic.TextBlockParam[])[0]!.text;
  const last = params.messages.at(-1)!;
  const results = Array.isArray(last.content) ? last.content.filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result") : [];
  if (results.length) {
    if (sys.includes(OLD_POINTER)) return textMsg(OLD_POINTER);
    const raw = results.map((r) => typeof r.content === "string" ? r.content : JSON.stringify(r.content)).join("\n");
    const lines = raw.split("\n").filter((l) => /^- /.test(l)).map((l) => l.slice(2));
    const said = lines.length ? lines.slice(0, 3).join("，") : raw.split("\n\n")[1] ?? raw.slice(0, 60);
    return textMsg(`${said.replace(/\\n/g, " ").slice(0, 80).replace(/[。.]$/, "")}。`);
  }
  const content = last.content;
  const u = typeof content === "string" ? content : content.filter((b): b is Anthropic.TextBlockParam => b.type === "text").map((b) => b.text).join(" ");
  const said = u.split("\n").filter((l) => l.trim()).at(-1) ?? "";
  if (/安排/.test(said)) return toolMsg("calendar_day", { date: TOMORROW });
  if (/查一下|搜一下/.test(said)) return toolMsg("search_web", { query: said.replace(/^帮我(查一下|搜一下)/, "") });
  if (/昨天/.test(said)) return toolMsg("search_wiki", { query: "工作 加需求" });
  if (/中午/.test(said)) return textMsg(/牛肉面/.test(sys + JSON.stringify(params.system)) ? "你中午和小周吃了牛肉面。" : "我不知道。");
  return textMsg(/[a-z]/i.test(said) ? "Nice, that must feel good." : "辛苦了，先歇一会儿吧。");
};

/** Rough token count for a request, on the high side: ASCII ~3 chars a token, anything else 1.5 tokens a character. */
export function estimateTokens(s: string): number {
  let ascii = 0, other = 0;
  for (const ch of s) (ch.charCodeAt(0) < 128 ? ascii++ : other++);
  return Math.ceil(ascii / 3 + other * 1.5);
}
