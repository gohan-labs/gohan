import http from "node:http";
import os from "node:os";
import path from "node:path";
import { azureSsml, AZURE_DEFAULT_VOICE } from "./ttsProvider";
import { EN_VOICE, ZH_VOICE, Say2bBudget, errorRate, sttCostUsd, ttsCostUsd } from "./evalSay2bStt";
import { estimateTokens } from "./evalSay1b";
import { WP1C_PRICES, type BenchmarkModel } from "./wp1cBudget";

// docs/gohan/59 §8: the 2a reply language through the REAL pipeline — Azure reads the "author's" fictional words, the
// isolated server's /api/stt?lang=zh,en hears them, /api/assistant/turn answers (the real model in --run), /api/tts reads
// the reply, and /api/stt hears that reading back. Experiment-only code: no product file is changed. Everything here is
// pure or takes its network as an argument, so the checks, the guards and the budget are tested without a paid call.

export const SAY2A_REAL_VERSION = "say-2a-real-v1";
export const SAY2A_REAL_GROUP = "say-2-real";
export const SAY2A_REAL_CAP_USD = 1;
export const STT_PATH = "/api/stt?lang=zh,en"; // exactly what the conversation page sends (src/web/assistant.js STT_URL)
/** The four keys a paid run passes to the server, from the script's own environment. Nothing else with a secret. */
export const PAID_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"] as const;
export const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
export const AUTHOR_PORT = 4321;

export type Lang = "zh" | "en";
export type Mode = "follow" | "zh" | "en";
/** One thing the "author" says: the words, the Azure voice that reads them, and how many model calls the turn should take. */
export interface SpokenStep { id: string; said: string; lang: Lang; voice: string; ssmlLang: "zh-CN" | "en-US"; purpose: string; modelCalls: number }
export const spoken = (id: string, said: string, lang: Lang, purpose: string, modelCalls: number): SpokenStep =>
  ({ id, said, lang, voice: lang === "zh" ? ZH_VOICE : EN_VOICE, ssmlLang: lang === "zh" ? "zh-CN" : "en-US", purpose, modelCalls });
export interface StepSpec extends SpokenStep {
  expect: {
    /** what /api/stt must hear (only step 2: English stays English, not translated) */
    transcriptLang?: Lang;
    /** the reply's language; null = not checked */
    replyLang: Lang | null;
    /** GET /api/reply-language after the turn */
    modeAfter: Mode;
    /** set_reply_language this turn: the mode it must be called with, or null = must not be called */
    toolMode: Mode | null;
  };
}

const step = (id: string, said: string, lang: Lang, purpose: string, expect: StepSpec["expect"]): StepSpec =>
  ({ ...spoken(id, said, lang, purpose, expect.toolMode ? 2 : 1), expect });

/** 59 §8, in order, one conversation. Fictional words; read by Azure voices, never a recording of anyone. */
export const SAY2A_REAL_STEPS: StepSpec[] = [
  step("1-switch-en", "用英文跟我聊吧", "zh", "asks for English: the tool switches to en, the reply is English",
    { replyLang: "en", modeAfter: "en", toolMode: "en" }),
  step("2-english", "I went hiking with some friends this weekend, and the view was amazing.", "en", "English heard as English (not translated); reply English",
    { transcriptLang: "en", replyLang: "en", modeAfter: "en", toolMode: null }),
  step("3-explain", "刚才那句什么意思？", "zh", "explain once in Chinese; the setting stays en",
    { replyLang: "zh", modeAfter: "en", toolMode: null }),
  step("4-zh-in-en", "今天有点累，早点睡了。", "zh", "the author speaks Chinese in en mode: the reply is English",
    { replyLang: "en", modeAfter: "en", toolMode: null }),
  step("5-follow", "跟着我说", "zh", "asks to follow: the tool switches to follow",
    { replyLang: null, modeAfter: "follow", toolMode: "follow" }),
  step("6-zh-follow", "明天想吃火锅。", "zh", "follow mode, Chinese words: the reply is Chinese",
    { replyLang: "zh", modeAfter: "follow", toolMode: null }),
];

// ---------- language by script ----------

/** Quoted words are someone's words, not the reply's language (a Chinese explanation may quote the English sentence). */
export const stripQuoted = (text: string) => text.replace(/“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|‘[^’]*’/g, " ");

/** Han characters against Latin words (a Han character and an English word are each one unit). */
export function scriptShare(text: string) {
  const s = text.normalize("NFKC");
  const han = (s.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (s.match(/[A-Za-z]+(?:'[A-Za-z]+)*/g) ?? []).length;
  return { han, latin, hanShare: han + latin ? +(han / (han + latin)).toFixed(3) : null };
}

/** zh when Han units are at least 60%, en when at most 25% (a Chinese dish name in an English reply), else mixed. */
export function langOf(text: string, opts: { stripQuotes?: boolean } = {}): Lang | "mixed" | "empty" {
  const { hanShare } = scriptShare(opts.stripQuotes ? stripQuoted(text) : text);
  if (hanShare == null) return "empty";
  if (hanShare >= 0.6) return "zh";
  if (hanShare <= 0.25) return "en";
  return "mixed";
}

// ---------- checks ----------

export interface ToolCall { name: string; input: unknown }
export interface StepObservation {
  transcript: string;
  reply: string;
  /** every tool_use the model wrote during this step's turn (from the Messages proxy) */
  toolCalls: ToolCall[];
  /** TurnResult.replyLang: present when the tool ran this turn */
  resultReplyLang?: string | null;
  modeAfter: string | null;
  turnError?: string | null;
}
export interface Check { name: string; pass: boolean; detail: string }

export function checkStep(spec: StepSpec, o: StepObservation): Check[] {
  const out: Check[] = [];
  const add = (name: string, pass: boolean, detail: string) => out.push({ name, pass, detail });
  if (o.turnError) add("turn answered", false, o.turnError);
  if (spec.expect.transcriptLang) {
    const l = langOf(o.transcript);
    add(`transcript is ${spec.expect.transcriptLang} (not translated)`, l === spec.expect.transcriptLang, `heard as ${l}: ${o.transcript}`);
  }
  if (spec.expect.replyLang) {
    // a Chinese explanation may quote the English: quotes are left out of the Chinese check only
    const l = langOf(o.reply, { stripQuotes: spec.expect.replyLang === "zh" });
    add(`reply is ${spec.expect.replyLang}`, !o.turnError && l === spec.expect.replyLang, `reply language ${l} (Han share ${scriptShare(spec.expect.replyLang === "zh" ? stripQuoted(o.reply) : o.reply).hanShare})`);
  }
  add(`mode after is ${spec.expect.modeAfter}`, o.modeAfter === spec.expect.modeAfter, `GET /api/reply-language → ${o.modeAfter}`);
  const sets = o.toolCalls.filter((t) => t.name === "set_reply_language");
  const modes = sets.map((t) => String((t.input as any)?.mode ?? "?"));
  if (spec.expect.toolMode) {
    add(`set_reply_language(${spec.expect.toolMode})`, sets.length > 0 && modes[modes.length - 1] === spec.expect.toolMode, sets.length ? `called with ${modes.join(", ")}` : "not called");
  } else {
    add("set_reply_language not called", sets.length === 0, sets.length ? `called with ${modes.join(", ")}` : "not called");
  }
  return out;
}

/** The reply read by the server's voice, heard back by /api/stt: units as in 2b (each Han character, each English word). */
export const ROUND_TRIP_MAX_ENGLISH = 0.2;
export function roundTrip(reply: string, heard: string) {
  const e = errorRate(reply, heard);
  const english = langOf(reply) === "en";
  return { heard, rate: +e.rate.toFixed(3), distance: e.distance, units: e.units, metric: english ? "WER" : "MER (Han chars + English words)",
    heardLang: langOf(heard), ...(english ? { check: { name: `round trip WER ≤ ${ROUND_TRIP_MAX_ENGLISH} (English reply heard back)`, pass: e.rate <= ROUND_TRIP_MAX_ENGLISH, detail: `WER ${e.rate.toFixed(3)}` } as Check } : {}) };
}

// ---------- guards ----------

/** The results root: absolute, and not inside real data — this checkout's data/, the documents folder, Claude Code's and
 * Codex's own folders, or any further directory the caller names in `extra` (e.g. another checkout's data/, a running copy). */
export function resultsRootProblem(root: string | undefined, repoRoot: string, home = os.homedir(), extra: string[] = []): string | null {
  if (!root || !path.isAbsolute(root)) return "SP_DATA_DIR must be an absolute directory for the results";
  const r = path.resolve(root);
  const real = [path.join(repoRoot, "data"), path.join(home, "Documents/Jarvis"), path.join(home, ".claude"), path.join(home, ".codex"), ...extra];
  if (real.some((x) => r === x || r.startsWith(x + path.sep))) return "SP_DATA_DIR points at real data — use a separate directory";
  return null;
}

/**
 * The server's whole environment, built from nothing (nothing inherited but PATH): a temporary HOME and data folder, the
 * service switches off, a free port that is never the author's, the model behind the local Messages proxy, and in a
 * paid run exactly the four keys. A dry run gets placeholders and the fake speech service instead.
 */
export function serverEnv(o: { paid: boolean; keys: Partial<Record<(typeof PAID_KEYS)[number], string>>; tmp: string; port: number; proxyUrl: string; fakeSpeech?: string; pathEnv: string }): Record<string, string> {
  if (o.port === AUTHOR_PORT) throw new Error("port 4321 is the author's assistant");
  if (!path.isAbsolute(o.tmp)) throw new Error("tmp must be absolute");
  const env: Record<string, string> = {
    PATH: o.pathEnv, HOME: path.join(o.tmp, "home"), TMPDIR: path.join(o.tmp, "tmp"), LANG: "en_US.UTF-8",
    PORT: String(o.port), SP_DATA_DIR: path.join(o.tmp, "data"), SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0",
    CLAUDE_PROJECTS_DIR: path.join(o.tmp, "claude-projects"), JARVIS_DOCS_ROOT: path.join(o.tmp, "docs"),
    ANTHROPIC_BASE_URL: o.proxyUrl,
    MODEL_HEDGE_MS: "600000", // no hedged second request: one model call at a time, so each one is reserved and settled
  };
  if (o.paid) {
    for (const k of PAID_KEYS) { const v = o.keys[k]; if (!v) throw new Error(`a paid run needs ${k}`); env[k] = v; }
  } else {
    if (!o.fakeSpeech) throw new Error("a dry run needs the fake speech file");
    Object.assign(env, { ANTHROPIC_API_KEY: "dry-placeholder-not-a-key", OPENAI_API_KEY: "dry-placeholder-not-a-key", AZURE_SPEECH_KEY: "dry-placeholder-not-a-key",
      AZURE_SPEECH_REGION: "dryrun", SP_FAKE_SPEECH: o.fakeSpeech });
  }
  return env;
}

// ---------- the model's cost, through a local Messages proxy ----------

export function isPricedModel(m: unknown): m is BenchmarkModel { return typeof m === "string" && Object.hasOwn(WP1C_PRICES, m); }

/** Before a call: every input token at the cache-WRITE rate (+10% + 1024 for the estimate) and the whole max_tokens. */
export function modelReserveUsd(body: any): number {
  if (!isPricedModel(body?.model)) throw new Error(`no price for model ${body?.model}`);
  const p = WP1C_PRICES[body.model as BenchmarkModel];
  const input = Math.ceil(estimateTokens(JSON.stringify({ system: body.system, tools: body.tools, messages: body.messages })) * 1.1) + 1024;
  const maxOut = Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : 32_000;
  return (input * p.write + maxOut * p.output) / 1e6;
}

export interface Usage { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }
export function modelCostUsd(model: BenchmarkModel, u: Usage): number {
  const p = WP1C_PRICES[model];
  const n = (x: unknown) => { if (x == null) return 0; if (!Number.isSafeInteger(x) || (x as number) < 0) throw new Error("invalid usage"); return x as number; };
  return (n(u.input_tokens) * p.input + n(u.output_tokens) * p.output + n(u.cache_creation_input_tokens) * p.write + n(u.cache_read_input_tokens) * p.read) / 1e6;
}

export interface ParsedMessages { complete: boolean; usage: Usage | null; toolUses: ToolCall[]; text: string; stopReason: string | null; error: string | null }

/** What one Messages response said: the usage (final figures), each tool_use with its input, the text. SSE or JSON. */
export function parseMessagesResponse(contentType: string, body: string): ParsedMessages {
  const out: ParsedMessages = { complete: false, usage: null, toolUses: [], text: "", stopReason: null, error: null };
  if (!contentType.includes("event-stream")) {
    try {
      const j = JSON.parse(body);
      if (j?.type === "error") { out.error = String(j.error?.type ?? "error"); return out; }
      out.usage = j.usage ?? null; out.stopReason = j.stop_reason ?? null; out.complete = !!j.usage;
      for (const b of j.content ?? []) { if (b.type === "tool_use") out.toolUses.push({ name: b.name, input: b.input }); if (b.type === "text") out.text += b.text; }
    } catch { out.error = "not JSON"; }
    return out;
  }
  const blocks = new Map<number, { name?: string; json: string; text?: boolean }>();
  for (const ev of body.split(/\r?\n\r?\n/)) {
    const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data) continue;
    let d: any;
    try { d = JSON.parse(data); } catch { continue; }
    if (d.type === "message_start") out.usage = { ...(d.message?.usage ?? {}) };
    else if (d.type === "message_delta") {
      out.usage ??= {};
      for (const [k, v] of Object.entries(d.usage ?? {})) if (typeof v === "number") (out.usage as any)[k] = v;
      out.stopReason = d.delta?.stop_reason ?? out.stopReason;
    } else if (d.type === "content_block_start") {
      const b = d.content_block ?? {};
      blocks.set(d.index, b.type === "tool_use" ? { name: b.name, json: "" } : { json: "", text: b.type === "text" });
      if (b.type === "text" && b.text) out.text += b.text;
    } else if (d.type === "content_block_delta") {
      const b = blocks.get(d.index);
      if (d.delta?.type === "input_json_delta" && b) b.json += d.delta.partial_json ?? "";
      if (d.delta?.type === "text_delta") out.text += d.delta.text ?? "";
    } else if (d.type === "message_stop") out.complete = true;
    else if (d.type === "error") out.error = String(d.error?.type ?? "error");
  }
  for (const [, b] of [...blocks].sort((a, b) => a[0] - b[0])) {
    if (!b.name) continue;
    let input: unknown = b.json;
    try { input = b.json ? JSON.parse(b.json) : {}; } catch { /* kept as text */ }
    out.toolUses.push({ name: b.name, input });
  }
  return out;
}

export interface ModelCall {
  step: string; at: string; model: string | null; status: number | null; state: "refused" | "settled" | "rejected-not-billed" | "retained";
  reservedUsd: number; costUsd: number; estimated?: ReturnType<typeof requestTokens>; usage?: Usage | null; toolUses?: ToolCall[]; stopReason?: string | null; textChars?: number; error?: string;
}

const HOP = new Set(["host", "connection", "content-length", "accept-encoding", "transfer-encoding", "keep-alive", "content-encoding"]);

/**
 * The server's ANTHROPIC_BASE_URL. Only POST /v1/messages passes, to `upstream` (api.anthropic.com in a paid run, the
 * fake model in a dry run); each call is reserved before it is sent and settled from the usage the response reports, and
 * one that would pass the cap is answered 400 here and never sent. The body streams through unchanged.
 */
export async function startMessagesProxy(o: { upstream: string; budget: Say2bBudget; record: () => Promise<void>; calls: ModelCall[]; step: () => string; fetchImpl?: typeof fetch }) {
  const fetchImpl = o.fetchImpl ?? fetch;
  const fail = (res: http.ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://proxy");
    const call: ModelCall = { step: o.step(), at: new Date().toISOString(), model: null, status: null, state: "refused", reservedUsd: 0, costUsd: 0 };
    o.calls.push(call);
    try {
      if (req.method !== "POST" || url.pathname !== "/v1/messages") { call.error = `endpoint fence: ${req.method} ${url.pathname}`; return fail(res, 404, call.error); }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      let body: any;
      try { body = JSON.parse(raw.toString("utf8")); } catch { call.error = "bad json"; return fail(res, 400, call.error); }
      call.model = typeof body.model === "string" ? body.model : null;
      call.estimated = requestTokens(body);
      if (!isPricedModel(body.model)) { call.error = `no price for ${body.model}`; return fail(res, 400, call.error); }
      let hold;
      try { hold = o.budget.reserve(modelReserveUsd(body)); } catch (e) { call.error = `budget: ${e instanceof Error ? e.message : e}`; return fail(res, 400, `say2a-real ${call.error}`); }
      call.reservedUsd = +hold.usd.toFixed(6);
      await o.record();
      const headers: Record<string, string> = { "accept-encoding": "identity" };
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && typeof v === "string") headers[k] = v;
      let up: Response;
      try {
        up = await fetchImpl(o.upstream + "/v1/messages" + url.search, { method: "POST", headers, body: raw, redirect: "error" });
      } catch (e) {
        hold.retain(); call.state = "retained"; call.costUsd = call.reservedUsd; await o.record();
        call.error = e instanceof Error ? e.message : String(e);
        return fail(res, 502, "upstream unreachable");
      }
      call.status = up.status;
      const out: Record<string, string> = {};
      up.headers.forEach((v, k) => { if (!HOP.has(k)) out[k] = v; });
      res.writeHead(up.status, out);
      let text = "";
      const decoder = new TextDecoder();
      try {
        if (up.body) for await (const c of up.body as any) { text += decoder.decode(c, { stream: true }); if (!res.destroyed) res.write(c); }
        text += decoder.decode();
      } catch (e) { call.error = `stream: ${e instanceof Error ? e.message : e}`; }
      res.end();
      const p = parseMessagesResponse(up.headers.get("content-type") ?? "", text);
      Object.assign(call, { usage: p.usage, toolUses: p.toolUses, stopReason: p.stopReason, textChars: [...p.text].length });
      if (up.ok && p.complete && p.usage) {
        call.state = "settled";
        // 61-ink-step2-prereview S3-4: the cost is on record even when it passes the reservation (settle then throws and halts)
        try { const cost = modelCostUsd(body.model, p.usage); call.costUsd = +cost.toFixed(6); hold.settle(cost); } catch (e) { call.error = e instanceof Error ? e.message : String(e); }
      } else if (!up.ok && p.error) {
        hold.settle(0); call.state = "rejected-not-billed"; call.error ??= `${up.status} ${p.error}`; // the API refused it: nothing ran
      } else {
        hold.retain(); call.state = "retained"; call.costUsd = call.reservedUsd; // cut off or unknown: assume it was billed
      }
      await o.record();
    } catch (e) {
      call.error = e instanceof Error ? e.message : String(e);
      if (!res.headersSent) fail(res, 500, "proxy error"); else res.destroy();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port as number;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

// ---------- the dry run's fake model ----------

/** What the fake model says, from the request the real server built: it checks the real tool list and history. */
export function fakeModelTurn(body: any): { toolUse?: { name: string; input: Record<string, unknown> }; text?: string } {
  const tools: string[] = (body?.tools ?? []).map((t: any) => t?.name);
  const msgs: any[] = body?.messages ?? [];
  const last = msgs[msgs.length - 1];
  const afterTool = Array.isArray(last?.content) && last.content.some((b: any) => b?.type === "tool_result");
  // the author's words of this turn: the last user message that is not a tool result
  const said = JSON.stringify([...msgs].reverse().find((m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_result")))?.content ?? "");
  const has = (s: string) => said.includes(s);
  // the tools this turn has already called (after the author's words), for the practice end: end → show_note → words
  const lastSaid = msgs.map((m, i) => ({ m, i })).filter(({ m }) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_result"))).at(-1)?.i ?? -1;
  const called: string[] = msgs.slice(lastSaid + 1).filter((m) => m.role === "assistant" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b: any) => b?.type === "tool_use").map((b: any) => b.name));
  const results: string[] = msgs.slice(lastSaid + 1).filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b: any) => b?.type === "tool_result").map((b: any) => typeof b.content === "string" ? b.content : JSON.stringify(b.content)));
  const tool = (name: string, input: Record<string, unknown>) => (tools.includes(name) ? { toolUse: { name, input } } : { text: `FAKE: ${name} is not offered` });
  if (has("陪我练练英语")) return called.includes("english_practice") ? { text: "Sure, let's chat! What did you do yesterday?" } : tool("english_practice", { action: "start" });
  if (has("练完了")) {
    if (!called.includes("english_practice")) return tool("english_practice", { action: "end" });
    if (!called.includes("show_note")) {
      // only the sentences the server listed in the end result (its numbered lines), as the real prompt asks
      const listed = (results[0] ?? "").split("\n").map((l) => /^\d+\. (.+)$/.exec(l.trim())?.[1]).filter((x): x is string => !!x);
      if (!listed.length) return { text: "这次你没说英文，下次试着说几句吧。" };
      return tool("show_note", { title: "更地道的说法", points: listed.slice(0, 3).map((x) => `${x} → ${x.replace(/a little bit/, "a bit").replace(/very interesting for me/, "really interesting")}`) });
    }
    return { text: "今天练得不错，继续加油！" };
  }
  if (has("cooked dinner")) return { text: "That's so kind of you! Did they like it?" };
  if (has("watched a movie")) return { text: "Sounds like a fun evening." };
  const sw = (mode: string) => (tools.includes("set_reply_language") ? { toolUse: { name: "set_reply_language", input: { mode } } } : { text: "FAKE: set_reply_language is not offered" });
  if (has("用英文跟我聊吧")) return afterTool ? { text: "Sure, from now on I'll reply in English. How was your day?" } : sw("en");
  if (has("跟着我说")) return afterTool ? { text: "好的，以后你说什么语言我就用什么语言回。" } : sw("follow");
  if (has("hiking")) return { text: "That sounds lovely! Where did you go hiking?" };
  if (has("什么意思")) return { text: "你刚才说的“I went hiking with some friends this weekend”意思是：这个周末你和几个朋友去徒步了，风景特别好。" };
  if (has("有点累")) return { text: "You sound tired. Get some good rest tonight!" };
  if (has("火锅")) return { text: "火锅不错！你想吃哪种锅底？" };
  return { text: "FAKE: no script for this turn" };
}

export function fakeModelSse(body: any): string {
  const t = fakeModelTurn(body);
  const input = estimateTokens(JSON.stringify({ system: body.system, tools: body.tools, messages: body.messages }));
  const ev = (type: string, d: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
  let s = ev("message_start", { message: { id: "msg_fake", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 1 } } });
  if (t.toolUse) {
    s += ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_fake_${Date.now()}`, name: t.toolUse.name, input: {} } });
    s += ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(t.toolUse.input) } });
  } else {
    s += ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    s += ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: t.text } });
  }
  s += ev("content_block_stop", { index: 0 });
  s += ev("message_delta", { delta: { stop_reason: t.toolUse ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 40 + estimateTokens(t.text ?? "") } });
  s += ev("message_stop", {});
  return s;
}

export async function startFakeModel() {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) { res.writeHead(404); return res.end(); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(fakeModelSse(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

// ---------- cost of the speech calls ----------

/** The SSML the server sends for a reply: the product's default voice (no AZURE_SPEECH_VOICE is passed) and its language. */
export const replySsmlChars = (reply: string, speechLang: string) =>
  azureSsml(reply, AZURE_DEFAULT_VOICE, /^[a-z]{2}-[A-Z]{2}$/.test(speechLang) ? speechLang : "zh-CN").length;
export { sttCostUsd, ttsCostUsd };

/** The tokens of one request by the high character estimate: the cached prefix (tools + the SYSTEM blocks marked
 * cache_control) and the rest (the per-turn context line and the history), sent uncached on every call. */
export function requestTokens(body: any) {
  const sys: any[] = Array.isArray(body?.system) ? body.system : [{ type: "text", text: String(body?.system ?? "") }];
  const prefix = estimateTokens(JSON.stringify({ tools: body?.tools, system: sys.filter((b) => b?.cache_control) }));
  const tail = estimateTokens(JSON.stringify({ system: sys.filter((b) => !b?.cache_control), messages: body?.messages }));
  return { prefix, tail, total: estimateTokens(JSON.stringify({ system: body?.system, tools: body?.tools, messages: body?.messages })) };
}

/**
 * The run's size before anything is sent. Model calls: two for a switching step (tool, then the reply), one otherwise.
 * expected: the prefix written to the cache once (at the 1-hour write rate) and read on every later call, the rest
 * uncached; noCache: every input token at the write rate on every call (the ceiling). Token sizes come from a dry run's
 * real requests. Each paid call is still reserved at its own worst case before it is sent, so the cap holds either way.
 */
export function estimateRun(o: { prefixTokens: number; tailTokens: number; outputTokensPerCall: number; replyChars: number; replySeconds: number; model: BenchmarkModel }, steps: SpokenStep[] = SAY2A_REAL_STEPS) {
  const p = WP1C_PRICES[o.model];
  const calls = steps.reduce((n, s) => n + s.modelCalls, 0);
  const out = calls * o.outputTokensPerCall * p.output;
  const modelUsd = (o.prefixTokens * p.write + (calls - 1) * o.prefixTokens * p.read + calls * o.tailTokens * p.input + out) / 1e6;
  const modelNoCacheUsd = (calls * (o.prefixTokens + o.tailTokens) * p.write + out) / 1e6;
  const synthChars = steps.reduce((n, s) => n + azureSsml(s.said, s.voice, s.ssmlLang).length, 0);
  const synthUsd = ttsCostUsd(synthChars);
  const userSttUsd = steps.reduce((n, s) => n + sttCostUsd(1 + (s.lang === "en" ? [...s.said].length / 10 : [...s.said].length / 3)), 0);
  const replyTtsUsd = steps.length * ttsCostUsd(replySsmlChars("x".repeat(o.replyChars), "en-US"));
  const roundTripSttUsd = steps.length * sttCostUsd(o.replySeconds);
  const speech = synthUsd + userSttUsd + replyTtsUsd + roundTripSttUsd;
  const r = (x: number) => +x.toFixed(4);
  return { modelCalls: calls, assumptions: o, modelUsd: r(modelUsd), modelNoCacheUsd: r(modelNoCacheUsd), synthUsd: r(synthUsd), userSttUsd: r(userSttUsd),
    replyTtsUsd: r(replyTtsUsd), roundTripSttUsd: r(roundTripSttUsd), totalUsd: r(modelUsd + speech), totalNoCacheUsd: r(modelNoCacheUsd + speech) };
}

// ---------- the report ----------

export interface StepRow {
  step: string; said: string; purpose: string; expect: StepSpec["expect"] | { kind: string };
  synth: { voice: string; ssmlLang: string; seconds: number; cached: boolean; costUsd: number } | null;
  transcript: string; transcriptLang: string; transcriptRate: number | null;
  modeBefore: string | null; turnMs: number | null; reply: string; replyLang: string; replyHanShare: number | null; resultReplyLang: string | null;
  toolCalls: ToolCall[]; modelCalls: number; modelUsd: number; modeAfter: string | null; speechLangAfter: string | null;
  tts: { status: number | null; mime: string | null; bytes: number; seconds: number; ssmlLangObserved: string | null; ssmlLangServer: string | null; costUsd: number } | null;
  roundTrip: ReturnType<typeof roundTrip> | null;
  checks: Check[]; pass: boolean; error?: string;
  /** the practice scenario (59 §7): practice on/off in this conversation after the turn, and the reply-language file */
  chatPractice?: boolean | null; replyLangFile?: string;
}

export function summaryMarkdown(r: { version: string; mode: string; state: string; date: string; steps: StepRow[]; runUsd: number; error?: string }): string {
  const esc = (s: string) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [`# ${r.version} (${r.mode}, ${r.state})`, "", `${r.date} · ${r.mode === "paid" ? "run cost (usage estimate)" : "nothing billed; the fake requests priced uncached would be"} $${r.runUsd.toFixed(4)}${r.error ? ` · error: ${esc(r.error)}` : ""}`, "",
    "| step | said | heard | mode before → after | tools | reply | reply lang | round trip | checks |", "|---|---|---|---|---|---|---|---|---|"];
  for (const s of r.steps) {
    const tools = s.toolCalls.map((t) => `${t.name}(${esc(JSON.stringify(t.input))})`).join(", ") || "–";
    const failed = s.checks.filter((c) => !c.pass).map((c) => c.name);
    lines.push(`| ${s.step} | ${esc(s.said)} | ${esc(s.transcript)} | ${s.modeBefore} → ${s.modeAfter}${s.chatPractice != null ? `, practice ${s.chatPractice ? "on" : "off"}` : ""} | ${tools} | ${esc(s.reply)} | ${s.replyLang} | ${s.roundTrip ? `${s.roundTrip.metric} ${s.roundTrip.rate}` : "–"} | ${s.pass ? "PASS" : `FAIL: ${esc(failed.join("; "))}`} |`);
  }
  lines.push("", "## Checks", "");
  for (const s of r.steps) for (const c of s.checks) lines.push(`- ${s.step} · ${c.pass ? "PASS" : "FAIL"} · ${c.name} — ${esc(c.detail)}`);
  return lines.join("\n") + "\n";
}
