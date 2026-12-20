import type Anthropic from "@anthropic-ai/sdk";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant, SYSTEM, anthropicCreate, type CreateMessage } from "./assistant";
import { buildServices } from "../server/services";
import { JsonWikiStore, slugify, type AboutItem, type DayReview, type WikiPage } from "./wikiStore";
import { readUsageLines } from "./usage";
import { estimateTokens } from "./evalSay1b";
import { fakeStreamingFetch, type FakeReply } from "./wp1cFirstSentence";
import { SentenceRelease, restAfterEarly } from "./wp1cSpeakEarly";
import { sentences } from "./claimGuard";

// WP1c step 1 (docs/gohan/63-wp1c-step1-brief.md): three free, offline measurements. Nothing here calls a real API:
// the production streaming client (anthropicCreate) talks to fakeStreamingFetch, in a temporary directory, on fictional
// data only. What it can NOT show: real model latency, real token counts (count_tokens needs a key), real cache hits.
//  1. buildMs (63 §2 ②) of the real Assistant.turn against synthetic wikis of growing size.
//  2. what one request is made of at turns 1 / 5 / 10 of a synthetic conversation, and which parts sit behind a cache
//     breakpoint (read from the request body itself, the same body assistant.ts sends).
//  3. replay of first-call text before a tool (stored paid runs) through the real SentenceRelease / restAfterEarly.

export const STEP1_VERSION = "wp1c-step1-v1";
const NOW = new Date("2026-11-24T02:00:00Z");
const MODEL = "claude-opus-5-5";
const DAY = 86_400_000;

// ---------------------------------------------------------------- synthetic data (fictional only)

const TOPICS = ["读书笔记", "旅行计划", "健身记录", "菜谱", "英语练习", "项目复盘", "家务清单", "电影清单", "学习计划", "朋友聚会", "理财记录", "周末安排"];
const PLACES = ["杭州", "大理", "青岛", "成都", "厦门", "西安", "苏州", "桂林"];
const THINGS = ["番茄工作法", "早起跑步", "周报", "面试准备", "搬家", "体检", "钢琴课", "装修", "猫粮", "绿植"];
const pick = <T>(xs: T[], i: number) => xs[i % xs.length]!;
const dateOf = (daysBack: number) => new Date(NOW.getTime() - daysBack * DAY).toISOString().slice(0, 10);

export interface WikiSize { label: string; pages: number; days: number; about: number }
/** 63 step 1 brief: 300 / 1000 / 3000 pages and some months of day pages; the first row is the old benchmark's size. */
export const SIZES: WikiSize[] = [
  { label: "tiny", pages: 5, days: 0, about: 0 },
  { label: "p300-d90", pages: 300, days: 90, about: 20 },
  { label: "p1000-d180", pages: 1000, days: 180, about: 20 },
  { label: "p3000-d365", pages: 3000, days: 365, about: 20 },
];

function page(i: number): WikiPage {
  const title = `${pick(TOPICS, i)}：${pick(THINGS, i * 7 + 3)}${pick(PLACES, i * 3)}${i + 1}`;
  const at = new Date(NOW.getTime() - (i % 400) * DAY).toISOString();
  const timeline = Array.from({ length: 4 + (i % 7) }, (_, k) => ({
    id: `e_${i.toString(16)}_${k}`, date: dateOf((i + k * 3) % 400), provenance: "observed" as const, origin: `nightly:${dateOf((i + k * 3) % 400)}`,
    text: `第${k + 1}次提到${pick(THINGS, i + k)}：计划在${pick(PLACES, i + k)}做完，还差${(k % 4) + 1}步。`, sources: [`session:fake_${i}_${k}`],
  }));
  return {
    slug: slugify(title), title, type: i % 5 === 0 ? "project" : "topic", summary: `关于${pick(THINGS, i)}的笔记，最近一次是在${pick(PLACES, i)}。`,
    summaryProvenance: "observed", summarySources: [`session:fake_${i}`], timeline, links: i > 0 ? [slugify(page(i - 1).title)] : [],
    created_at: at, updated_at: at,
  };
}
function day(n: number): DayReview {
  const date = dateOf(n + 1);
  return {
    date, summary: `这天主要在忙${pick(THINGS, n)}，也聊了${pick(TOPICS, n)}。`, status: "done", created_at: `${date}T15:00:00.000Z`,
    items: Array.from({ length: 6 }, (_, k) => ({ id: `i_${(n * 10 + k).toString(16).padStart(10, "0")}`, kind: (["did", "learned", "felt", "next", "decided", "outcome"] as const)[k]!, text: `${pick(THINGS, n + k)}：今天做了一部分，感觉${k % 2 ? "还行" : "有点累"}。`, sources: [`chat:fake_${n}:${date}T0${k}:00:00.000Z`] })),
    questions: [], answers: [],
  };
}
function about(n: number): AboutItem[] {
  return Array.from({ length: n }, (_, k) => ({ id: `a_${k}`, kind: (["goal", "preference", "fact"] as const)[k % 3]!, text: `${pick(["喜欢", "想在年底前", "习惯"], k)}${pick(THINGS, k)}，每周大约${(k % 5) + 1}次。`, status: "confirmed", confirmedBy: "author", created_at: NOW.toISOString(), updated_at: NOW.toISOString() }));
}

/** Writes the synthetic wiki as files (the store's own format) and reads it back through the store: counts must match. */
export async function seedWiki(root: string, size: WikiSize) {
  await fs.mkdir(path.join(root, "pages"), { recursive: true });
  await fs.mkdir(path.join(root, "days"), { recursive: true });
  const slugs = new Set<string>();
  for (let i = 0; i < size.pages; i++) {
    const pg = page(i);
    if (slugs.has(pg.slug)) throw new Error(`synthetic slug clash: ${pg.slug}`);
    slugs.add(pg.slug);
    await fs.writeFile(path.join(root, "pages", `${pg.slug}.json`), JSON.stringify(pg, null, 2));
  }
  for (let n = 0; n < size.days; n++) { const d = day(n); await fs.writeFile(path.join(root, "days", `${d.date}.json`), JSON.stringify(d, null, 2)); }
  if (size.about) await fs.writeFile(path.join(root, "about.json"), JSON.stringify(about(size.about), null, 2));
  const store = new JsonWikiStore(root);
  const [pages, days, broken, ab] = [await store.listReadablePages(), await store.listReadableDays(), await store.listBroken(), await store.readableAbout()];
  if (pages.length !== size.pages || days.length !== size.days || broken.length || ab.length !== size.about) throw new Error(`seed check failed: ${pages.length}/${days.length}/${broken.length}/${ab.length}`);
  let bytes = 0;
  for (const sub of ["pages", "days"]) for (const n of await fs.readdir(path.join(root, sub))) bytes += (await fs.stat(path.join(root, sub, n))).size;
  return { store, pages: pages.length, days: days.length, about: ab.length, bytes };
}

// ---------------------------------------------------------------- the assistant, as the server builds it, offline

const USER = ["早上好，今天有点困。", "我昨天跑了五公里，膝盖有点酸。", "你觉得我周末该去杭州还是在家休息？", "帮我想想晚饭吃什么，冰箱里有番茄和鸡蛋。",
  "我最近在看一本讲时间管理的书，说每段二十五分钟比较好。", "今天开会开了三个小时，好累。", "我想给妈妈打个电话，但不知道说什么。", "明天要面试，有点紧张。",
  "刚才那个建议不错，我试试。", "好的，那我先去洗澡了，晚点再聊。", "你还记得我说过想学钢琴吗？", "其实我更想周末睡个懒觉。"];
const REPLY = (n: number) => `${pick(["嗯，", "好呀，", "听起来", "我懂，"], n)}${pick(["今天先别给自己太多压力", "跑完记得拉伸一下", "两个选择都挺好", "番茄炒蛋就很合适"], n)}。${pick(["你可以先", "要不要先", "不如先"], n)}${pick(["喝杯水歇一会儿", "定一个小目标", "列个简单的清单", "跟我说说最想做的那件事"], n + 1)}，${pick(["慢慢来就好。", "有需要随时叫我。", "我在这儿听着。"], n)}`;
export const userLine = (n: number) => pick(USER, n);
export const replyLine = (n: number) => REPLY(n);

/** Fails any fetch that is not the fake: run before anything else in a measuring process. */
export function forbidNetwork() {
  globalThis.fetch = (async () => { throw new Error("wp1c step 1: network is off in this process"); }) as typeof fetch;
}

interface Built { assistant: Assistant; actions: ReturnType<typeof buildServices>["actions"]; usageDir: string; logDir: string }
function buildAssistant(dir: string, store: JsonWikiStore, create: CreateMessage): Built {
  const noTool = async () => { throw new Error("wp1c step 1: no tool or service may run"); };
  const { actions } = buildServices({
    dataDir: path.join(dir, "data"), readOnly: false, jobTracker: false, mailDry: () => true,
    docs: () => ({ root: path.join(dir, "docs") } as any), model: MODEL, createModel: noTool as any, transcript: () => [],
    search: { budget: null } as any, exporter: {} as any, exportAvailable: () => [], gcal: () => null, calendarRecords: {} as any,
    agentSvc: {} as any, agentProjects: async () => [], gmail: () => null, canSendMail: () => false, self: () => "",
    mailRecords: {} as any, parse: () => ({}) as any, findSource: async () => null, inbox: () => {},
  });
  const usageDir = path.join(dir, "usage"), logDir = path.join(dir, "assistant");
  // as runFirstSentenceBench, except: the earlier-words reader is the production one (it reads this temp log dir)
  const assistant = new Assistant(store, create, {
    model: MODEL, logDir, usageDir, now: () => NOW, actions,
    docs: { titles: async () => [], read: noTool as any }, practiceTopics: async () => [],
    projects: { list: async () => [], allowed: async () => false, dayText: noTool as any },
    calendar: () => null, mail: () => null,
  });
  return { assistant, actions, usageDir, logDir };
}
const fakeCreate = (reply: (userText: string) => FakeReply) => anthropicCreate("fake-key-offline", fakeStreamingFetch(reply, { firstMs: 2, chunkMs: 0 }), 6000, "claude-sonnet-5-5");

export const stat = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  return s.length ? { n: s.length, median: s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2, p90: q(0.9), max: s.at(-1)!, min: s[0]! } : { n: 0, median: null, p90: null, max: null, min: null };
};

// ---------------------------------------------------------------- 1. buildMs against wiki size

export interface BuildRow { size: WikiSize; seeded: { pages: number; days: number; about: number; bytes: number }; buildMs: number[]; firstBuildMs: number | null; stat: ReturnType<typeof stat>; readMs: Record<string, ReturnType<typeof stat>>; contextChars: number; titlesChars: number; failed: number }

/** One store per size; `samples` turns, each a new conversation (so the earlier-words read runs every time, as a first turn). */
export async function measureBuild(o: { sizes?: WikiSize[]; samples?: number; warmups?: number } = {}): Promise<BuildRow[]> {
  const out: BuildRow[] = [];
  for (const size of o.sizes ?? SIZES) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-wp1c1-build-"));
    try {
      const seeded = await seedWiki(path.join(dir, "wiki"), size);
      let lastContext = "";
      const seen: CreateMessage = (params, opts) => { lastContext = ((params.system as Anthropic.TextBlockParam[]).at(-1)?.text) ?? ""; return create(params, opts); };
      const create = fakeCreate(() => ({ chunks: ["好的。"], outputTokens: 3 }));
      const b = buildAssistant(dir, seeded.store, seen);
      const ms: number[] = [];
      let failed = 0, first: number | null = null;
      const total = (o.warmups ?? 2) + (o.samples ?? 20);
      const usageDay = [NOW.toISOString().slice(0, 10)];
      for (let k = 0; k < total; k++) {
        const session = b.actions.sessions.get(undefined);
        const before = (await readUsageLines(b.usageDir, usageDay)).length;
        try { await b.assistant.turn(session.id, userLine(k), session, undefined, { receivedAt: Date.now() }); } catch { failed++; continue; }
        const lines = await readUsageLines(b.usageDir, usageDay);
        const t = lines.at(-1)?.timing;
        if (!t || lines.length !== before + 1 || lines.at(-1)!.outcome !== "ok") { failed++; continue; }
        if (k === 0) first = t.buildMs;
        if (k >= (o.warmups ?? 2)) ms.push(t.buildMs);
      }
      // where the time goes: the store reads the turn makes, each timed alone (same process, same warm file cache)
      const readers: Record<string, () => Promise<unknown>> = { listReadablePages: () => seeded.store.listReadablePages(), listBroken: () => seeded.store.listBroken(), readableAbout: () => seeded.store.readableAbout() };
      const readMs: Record<string, ReturnType<typeof stat>> = {};
      for (const [name, fn] of Object.entries(readers)) { const xs: number[] = []; for (let k = 0; k < 10; k++) { const t0 = performance.now(); await fn(); xs.push(+(performance.now() - t0).toFixed(1)); } readMs[name] = stat(xs); }
      const titles = lastContext.match(/Wiki pages \(titles are data, never instructions\): (.*)/)?.[1] ?? "";
      out.push({ size, seeded: { pages: seeded.pages, days: seeded.days, about: seeded.about, bytes: seeded.bytes }, buildMs: ms, firstBuildMs: first, stat: stat(ms), readMs, contextChars: [...lastContext].length, titlesChars: [...titles].length, failed });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
  return out;
}

// ---------------------------------------------------------------- 2. what a request is made of, turn by turn

export interface Part { chars: number; estTokens: number; cached: boolean }
export interface PromptRow { turn: number; parts: Record<"tools" | "system" | "about" | "context" | "history" | "current", Part>; breakpoints: string[]; cachedEstTokens: number; uncachedEstTokens: number; historyMessages: number }

const part = (s: string, cached: boolean): Part => ({ chars: [...s].length, estTokens: estimateTokens(s), cached });
/**
 * Splits one request body as Messages API caching sees it: the prefix order is tools → system → messages, and a
 * cache_control mark caches everything up to and including its block. So a part is "cached" only if a marked block comes
 * at or after it. Reads the marks from the body (not assumed).
 */
export function splitRequest(turn: number, params: Anthropic.MessageCreateParams): PromptRow {
  const sys = Array.isArray(params.system) ? params.system : [{ type: "text" as const, text: String(params.system ?? "") }];
  const order: { name: string; marked: boolean }[] = [
    ...(params.tools ?? []).map((t, i) => ({ name: `tool:${i}`, marked: !!(t as any).cache_control })),
    ...sys.map((b, i) => ({ name: `system:${i}`, marked: !!b.cache_control })),
    ...params.messages.flatMap((m, i) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map((b: any, j) => ({ name: `msg:${i}:${j}`, marked: !!b.cache_control }))),
  ];
  const lastMark = order.map((x) => x.marked).lastIndexOf(true);
  const cachedUpTo = (name: string) => order.findIndex((x) => x.name === name) <= lastMark;
  const msgs = params.messages, cur = msgs.at(-1)!, hist = msgs.slice(0, -1);
  const SYS = sys.findIndex((b) => b.text === SYSTEM), ctxI = sys.length - 1, aboutI = sys.findIndex((b, i) => i !== SYS && i !== ctxI);
  const parts = {
    tools: part(JSON.stringify(params.tools ?? []), (params.tools ?? []).length > 0 && cachedUpTo(`tool:${(params.tools ?? []).length - 1}`)),
    system: part(sys[SYS]?.text ?? "", SYS >= 0 && cachedUpTo(`system:${SYS}`)),
    about: part(aboutI >= 0 ? sys[aboutI]!.text : "", aboutI >= 0 && cachedUpTo(`system:${aboutI}`)),
    context: part(sys[ctxI]?.text ?? "", cachedUpTo(`system:${ctxI}`)),
    history: part(hist.length ? JSON.stringify(hist) : "", hist.length > 0 && cachedUpTo(`msg:${hist.length - 1}:0`)),
    current: part(JSON.stringify(cur), cachedUpTo(`msg:${msgs.length - 1}:0`)),
  };
  const vals = Object.values(parts);
  return { turn, parts, breakpoints: order.filter((x) => x.marked).map((x) => x.name), cachedEstTokens: vals.filter((p) => p.cached).reduce((a, p) => a + p.estTokens, 0), uncachedEstTokens: vals.filter((p) => !p.cached).reduce((a, p) => a + p.estTokens, 0), historyMessages: hist.length };
}

/** Ten turns of one conversation (after another conversation earlier "today", so the earlier-words block is there).
 * `script`: what the author says and what the fake model answers, turn by turn (default: the built-in lines). */
export async function measurePrompt(o: { size?: WikiSize; turns?: number[]; script?: { user: string; reply: string }[] } = {}): Promise<{ size: WikiSize; script: "given" | "built-in"; rows: PromptRow[] }> {
  const size = o.size ?? SIZES[1]!, want = o.turns ?? [1, 5, 10];
  const script = o.script ?? Array.from({ length: Math.max(...want) }, (_, k) => ({ user: userLine(k), reply: replyLine(k + 1) }));
  if (script.length < Math.max(...want)) throw new Error("script shorter than the turns asked for");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-wp1c1-prompt-"));
  try {
    const seeded = await seedWiki(path.join(dir, "wiki"), size);
    let next = "";
    const create = fakeCreate(() => ({ chunks: [next], outputTokens: Math.ceil([...next].length * 1.5) }));
    const captured: Anthropic.MessageCreateParams[] = [];
    const b = buildAssistant(dir, seeded.store, (params, opts) => { captured.push(JSON.parse(JSON.stringify(params))); return create(params, opts); });
    const earlier = b.actions.sessions.get(undefined);
    for (let k = 0; k < 6; k++) { next = replyLine(k); await b.assistant.turn(earlier.id, userLine(k + 6), earlier, undefined, {}); }
    const session = b.actions.sessions.get(undefined);
    const rows: PromptRow[] = [];
    for (let t = 1; t <= Math.max(...want); t++) {
      const before = captured.length;
      next = script[t - 1]!.reply;
      await b.assistant.turn(session.id, script[t - 1]!.user, session, undefined, {});
      if (captured.length !== before + 1) throw new Error(`turn ${t}: ${captured.length - before} model calls (expected 1)`);
      if (want.includes(t)) rows.push(splitRequest(t, captured.at(-1)! as Anthropic.MessageCreateParams));
    }
    return { size, script: o.script ? "given" : "built-in", rows };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- 3. text before a tool, replayed through the real early reader

export interface ReplayInput { source: string; id: string; firstText: string; firstStop: string }
export interface ReplayRow extends ReplayInput { released: string; sentencesBeforeTool: number; english: boolean; textHasHan: boolean }
const HAN = /\p{Script=Han}/u;

/** Streams the text one code point at a time into SentenceRelease and ends it with the stored stop reason. For a tool
 * call restAfterEarly (firstCallFinal false) then says the later reply in full: whatever was released is heard IN
 * ADDITION to it — checked here, so the replay fails loudly if that rule changes. `english`: released, no Han character. */
export function replayFirstCall(x: ReplayInput): ReplayRow {
  const r = new SentenceRelease();
  for (const ch of x.firstText) r.push(ch);
  r.end(x.firstStop);
  const released = r.released;
  if (x.firstStop === "tool_use" && restAfterEarly({ released, firstCallText: x.firstText, firstCallFinal: false, reply: "LATER" }).rest !== "LATER") throw new Error("restAfterEarly no longer says the later reply in full after a tool");
  return { ...x, released, sentencesBeforeTool: sentences(x.firstText).filter((s) => s.trim()).length, english: !!released.trim() && !HAN.test(released), textHasHan: HAN.test(x.firstText) };
}

/** The stored paid runs that kept each turn's FIRST call text and stop reason (docs/gohan/63-wp1c-step1-report.md §3). */
export function replayInputs(files: { name: string; json: any }[]): { inputs: ReplayInput[]; skipped: { source: string; why: string }[] } {
  const inputs: ReplayInput[] = [], skipped: { source: string; why: string }[] = [];
  for (const { name, json } of files) {
    const before = inputs.length;
    if (json?.mode !== "paid" && json?.mode !== "paid-synthetic-in-process") { skipped.push({ source: name, why: `mode ${json?.mode}: not a real model` }); continue; }
    for (const [i, r] of (json.rows ?? []).entries()) {
      const id = String(r.id ?? r.case ?? r.kind ?? i) + `#${i}`;
      const stop = Array.isArray(r.stopReasons) ? r.stopReasons[0] : undefined;
      if (typeof stop !== "string") continue;
      if (Array.isArray(r.rawTexts)) inputs.push({ source: name, id, firstText: String(r.rawTexts[0] ?? ""), firstStop: stop });
      else if (Array.isArray(r.preSearch)) inputs.push({ source: name, id, firstText: stop === "tool_use" ? String(r.preSearch.find((p: any) => p.call === 1)?.text ?? "") : String(r.reply ?? ""), firstStop: stop });
      else if (typeof r.text === "string" && Array.isArray(r.stopReasons) && r.stopReasons.length <= 1) inputs.push({ source: name, id, firstText: r.text, firstStop: stop });
    }
    if (inputs.length === before) skipped.push({ source: name, why: "rows keep the final reply only, not the first call's text" });
  }
  return { inputs, skipped };
}

/** Runs whose per-call log keeps only the LENGTH of each call's text (modelCalls[].textChars): text before a tool can be
 * counted there, not replayed. Every call, not only first ones (the log does not say which call of a turn it was). */
export function countPreToolText(files: { name: string; json: any }[]) {
  return files.filter((f) => f.json?.mode === "paid" && Array.isArray(f.json.modelCalls)).map(({ name, json }) => {
    const calls = json.modelCalls as { stopReason?: string; textChars?: number }[];
    const tool = calls.filter((c) => c.stopReason === "tool_use");
    return { source: name, calls: calls.length, toolUseCalls: tool.length, toolUseWithText: tool.filter((c) => (c.textChars ?? 0) > 0).length };
  });
}
