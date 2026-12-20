import { azureSsml, AZURE_DEFAULT_VOICE } from "./ttsProvider";

// docs/gohan/59 §5.2 (② 说, step 2b): does the language list sent to gpt-transcribe change how short Chinese, ordinary
// Chinese, English and mixed Chinese–English speech is transcribed? Experiment-only code: the product's STT call
// (sttProvider.ts) is not changed. Everything here is pure or takes its network function as an argument, so the
// metrics, the request shape and the budget guard are tested without a paid call.

export const SAY2B_VERSION = "say-2b-stt-v1";
export const SAY2B_GROUP = "say-2-stt";
export const SAY2B_CAP_USD = 1;
export const STT_MODEL = "gpt-transcribe";
export const STT_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
/** gpt-transcribe, docs/gohan/37: $0.0045 a minute. An assumed list price, not an invoice. */
export const STT_USD_PER_MIN = 0.0045;
/** Azure neural TTS at the highest rate on record in this repo (docs/gohan/15: $30 per million characters), charged on
 * the whole SSML body, tags included, so the figure can only be too high. The free tier may bill nothing. */
export const TTS_USD_PER_CHAR = 30 / 1e6;
/** The production prompt for Chinese (src/core/sttPrompts.ts ZH_HINT), copied so this file stays import-light. */
export const ZH_HINT_TODAY = "以下是普通话，用简体中文书写。";

export type Category = "short-zh" | "zh" | "en" | "mixed";
export interface Clip { id: string; category: Category; text: string; voice: string; lang: "zh-CN" | "en-US" }

export const ZH_VOICE = "zh-CN-XiaoxiaoNeural";
export const EN_VOICE = "en-US-JennyNeural";
export const MIXED_VOICE = AZURE_DEFAULT_VOICE; // zh-CN-YunfanMultilingualNeural, the product's default

const SHORT_ZH = ["嗯", "好的", "你好吗", "算了", "对", "行吧", "谢谢", "不用了", "等一下", "没事"];
const ZH = ["今天下午我想去公园散步。", "帮我看一下明天的天气怎么样。", "这本书我已经读了一半了。", "晚饭我们吃面条还是米饭？",
  "我觉得这个计划还需要再想想。", "请把窗户关上，外面有点冷。", "周末我打算在家里休息。", "你能提醒我下班前给妈妈打电话吗？",
  "这家咖啡店的环境很安静。", "我刚才说的话你听清楚了吗？"];
const EN = ["Can you remind me to call the dentist tomorrow?", "What's the weather like this afternoon?", "I think we should leave a little earlier.",
  "Please read me the last message again.", "The train was late this morning.", "How long does it take to walk to the station?",
  "Let's move the meeting to next week.", "I'd like a cup of tea, please.", "Did you finish the report yesterday?", "Thanks, that's all for now."];
const MIXED = ["今天的 meeting 推迟了。", "帮我把这个 email 转给团队。", "我下午有个 deadline。", "这个 project 进展怎么样？",
  "我们周五开个 call 吧。", "这个 bug 我已经修好了。", "把 slides 发给我看看。", "我的 laptop 没电了。", "这周的 schedule 有点满。",
  "等会儿我再 check 一下。"];

/** Forty fictional utterances, read by Azure. No recordings of anyone. */
export const SAY2B_CLIPS: Clip[] = [
  ...SHORT_ZH.map((text, i) => ({ id: `short-${i + 1}`, category: "short-zh" as const, text, voice: ZH_VOICE, lang: "zh-CN" as const })),
  ...ZH.map((text, i) => ({ id: `zh-${i + 1}`, category: "zh" as const, text, voice: ZH_VOICE, lang: "zh-CN" as const })),
  ...EN.map((text, i) => ({ id: `en-${i + 1}`, category: "en" as const, text, voice: EN_VOICE, lang: "en-US" as const })),
  ...MIXED.map((text, i) => ({ id: `mixed-${i + 1}`, category: "mixed" as const, text, voice: MIXED_VOICE, lang: "zh-CN" as const })),
];

export interface Condition { id: string; languages: string[]; prompt?: string; note: string }
/** The four settings of 59 §5.2, all without a prompt so only the language list differs, plus today's exact request. */
export const SAY2B_CONDITIONS: Condition[] = [
  { id: "zh", languages: ["zh"], note: "today's language, without the prompt" },
  { id: "en", languages: ["en"], note: "English only" },
  { id: "zh+en", languages: ["zh", "en"], note: "both, as two languages[] fields" },
  { id: "none", languages: [], note: "no language: auto-detect" },
  { id: "zh-today", languages: ["zh"], prompt: ZH_HINT_TODAY, note: "exactly what the product sends today (zh + ZH_HINT, no glossary)" },
];

// ---------- request ----------

/** The form the product's OpenAiSttProvider sends for gpt-transcribe, with a list of languages instead of at most one. */
export function sttForm(audio: Buffer, languages: string[], prompt?: string): FormData {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/webm" }), "audio.webm");
  form.append("model", STT_MODEL);
  if (prompt) form.append("prompt", prompt);
  for (const l of languages) form.append("languages[]", l);
  return form;
}

type Fetch = (url: string, init: any) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
export interface SttResult { ok: boolean; text: string; ms: number; status?: number; detected?: unknown; usage?: unknown; error?: string; sent: string[] }

/** One call, no retry. A failure is a result, not an exception, so it stays in the raw rows. */
export async function transcribeOnce(fetchImpl: Fetch, apiKey: string, audio: Buffer, c: Condition, timeoutMs = 30_000): Promise<SttResult> {
  const form = sttForm(audio, c.languages, c.prompt);
  const sent = form.getAll("languages[]").map(String);
  const started = Date.now();
  try {
    const res = await fetchImpl(STT_ENDPOINT, { method: "POST", redirect: "error", headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text();
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, text: "", ms, status: res.status, error: body.slice(0, 500), sent };
    let j: any;
    try { j = JSON.parse(body); } catch { return { ok: false, text: "", ms, status: res.status, error: `not JSON: ${body.slice(0, 200)}`, sent }; }
    return { ok: true, text: String(j.text ?? "").trim(), ms, status: res.status, detected: j.languages ?? j.language ?? null, usage: j.usage ?? null, sent };
  } catch (e) {
    return { ok: false, text: "", ms: Date.now() - started, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e), sent };
  }
}

/** The Azure request for one clip. The SSML's xml:lang follows the voice; text is escaped by the product's azureSsml. */
export function azureTtsRequest(clip: Clip, apiKey: string) {
  const ssml = azureSsml(clip.text, clip.voice).replace('xml:lang="zh-CN"', `xml:lang="${clip.lang}"`);
  return {
    ssml,
    init: { method: "POST", redirect: "error", headers: { "Ocp-Apim-Subscription-Key": apiKey, "Content-Type": "application/ssml+xml", "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm", "User-Agent": "gohan" }, body: ssml },
  };
}

// ---------- metrics ----------

/** Han characters one by one, Latin/digit runs as words; punctuation and spacing dropped; case and width folded. */
export function tokens(text: string): string[] {
  const s = text.normalize("NFKC").toLowerCase().replace(/[’‘`]/g, "'");
  return s.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+(?:'(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+)*/gu) ?? [];
}

export function editDistance<T>(a: T[], b: T[]): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** CER for Chinese, WER for English, and for mixed a mixed error rate (each Han character and each English word is one unit). */
export function errorRate(reference: string, hypothesis: string) {
  const ref = tokens(reference), hyp = tokens(hypothesis);
  const distance = editDistance(ref, hyp);
  return { distance, units: ref.length, rate: distance / Math.max(1, ref.length), exact: distance === 0 };
}
export const METRIC_NAME: Record<Category, string> = { "short-zh": "CER", zh: "CER", en: "WER", mixed: "MER (Han chars + English words)" };

/** What scripts a transcript is written in. `otherLatin` is a Latin letter outside plain English (ä, ö, å, é …): Finnish,
 * German and the like, which neither Chinese nor English output should contain. */
export function scripts(text: string) {
  const s = text.normalize("NFC");
  return {
    han: (s.match(/\p{Script=Han}/gu) ?? []).length,
    basicLatin: (s.match(/[A-Za-z]/g) ?? []).length,
    otherLatin: (s.match(/[\p{Script=Latin}]/gu) ?? []).filter((c) => !/[A-Za-z]/.test(c)).length,
    other: (s.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Greek}\p{Script=Thai}\p{Script=Hebrew}\p{Script=Devanagari}]/gu) ?? []).length,
  };
}

/** The language check. Issues are named so the summary can count each one; any issue means "wrong language". */
export function languageIssues(category: Category, reference: string, hypothesis: string): string[] {
  const h = scripts(hypothesis), r = scripts(reference), issues: string[] = [];
  if (!hypothesis.trim()) return ["empty"];
  if (h.otherLatin) issues.push("non-English Latin letters");
  if (h.other) issues.push("other script");
  if (category === "short-zh" || category === "zh") {
    if (!h.han) issues.push(h.basicLatin ? "Latin only" : "no Chinese");
    else if (h.basicLatin) issues.push("Latin in Chinese");
  } else if (category === "en") {
    if (h.han) issues.push("Chinese in English");
    if (!h.basicLatin) issues.push("no English");
  } else {
    if (!h.han) issues.push("Chinese dropped");
    if (r.basicLatin && !h.basicLatin) issues.push("English dropped");
  }
  return issues;
}

/** The language codes the API reports back, outside the ones the clip is in. Experiment 22: this echoes the hint (a
 * Chinese clip sent with `en` came back as `en` with Chinese text), so it is recorded but not the language check. */
export function detectedUnexpected(category: Category, detected: unknown): string[] {
  const expected = category === "en" ? ["en"] : category === "mixed" ? ["zh", "en"] : ["zh"];
  const list = Array.isArray(detected) ? detected : detected == null ? [] : [detected];
  const codes = list.map((d: any) => String(typeof d === "string" ? d : d?.code ?? d?.language ?? "")).filter(Boolean);
  return codes.filter((c) => !expected.some((e) => c.toLowerCase() === e || c.toLowerCase().startsWith(e + "-")));
}

export interface Say2bRow {
  clip: string; category: Category; condition: string; reference: string; sentLanguages: string[]; prompt: string | null;
  ok: boolean; status?: number; error?: string; transcript: string; ms: number; detected?: unknown; usage?: unknown;
  metric: string; distance: number | null; units: number; rate: number | null; exact: boolean; issues: string[]; detectedUnexpected: string[];
  audioSeconds: number; costUsd: number;
}

export function scoreRow(clip: Clip, c: Condition, r: SttResult, audioSeconds: number, costUsd: number): Say2bRow {
  const base = { clip: clip.id, category: clip.category, condition: c.id, reference: clip.text, sentLanguages: r.sent, prompt: c.prompt ?? null,
    ok: r.ok, status: r.status, transcript: r.text, ms: r.ms, detected: r.detected, usage: r.usage, metric: METRIC_NAME[clip.category], audioSeconds, costUsd };
  if (!r.ok) return { ...base, error: r.error, distance: null, units: tokens(clip.text).length, rate: null, exact: false, issues: ["call failed"], detectedUnexpected: [] };
  const e = errorRate(clip.text, r.text);
  return { ...base, distance: e.distance, units: e.units, rate: e.rate, exact: e.exact, issues: languageIssues(clip.category, clip.text, r.text), detectedUnexpected: detectedUnexpected(clip.category, r.detected) };
}

const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : null;

/** Category × condition. Failed calls are counted, never dropped; the error rate is over answered calls only, and the
 * pooled rate (total edits / total reference units) is given beside the per-clip mean. */
export function summarize(rows: Say2bRow[]) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of rows) {
    const key = `${r.category}|${r.condition}`;
    (out[key] ??= { category: r.category, condition: r.condition, metric: r.metric, calls: 0, failed: 0, exact: 0, wrongLanguage: 0, empty: 0, detectedUnexpected: 0, _rates: [], _d: 0, _u: 0, _ms: [], issues: {} as Record<string, number> });
    const s = out[key] as any;
    s.calls++;
    if (!r.ok) { s.failed++; continue; }
    s._rates.push(r.rate); s._d += r.distance; s._u += r.units; s._ms.push(r.ms);
    if (r.exact) s.exact++;
    if (r.issues.length) s.wrongLanguage++;
    if (r.issues.includes("empty")) s.empty++;
    if (r.detectedUnexpected.length) s.detectedUnexpected++;
    for (const i of r.issues) s.issues[i] = (s.issues[i] ?? 0) + 1;
  }
  return Object.values(out).map((s: any) => {
    const ms = [...s._ms].sort((a: number, b: number) => a - b);
    const { _rates, _d, _u, _ms, ...rest } = s;
    return { ...rest, meanRate: _rates.length ? +(_rates.reduce((a: number, b: number) => a + b, 0) / _rates.length).toFixed(3) : null,
      pooledRate: _u ? +(_d / _u).toFixed(3) : null, medianMs: pct(ms, 0.5), p90Ms: pct(ms, 0.9) };
  });
}

export function summaryTable(summary: ReturnType<typeof summarize>): string {
  const head = "| category | condition | calls | failed | exact | mean err | pooled err | wrong lang | empty | detected≠ | median ms | p90 ms |";
  const lines = summary.map((s: any) => `| ${s.category} | ${s.condition} | ${s.calls} | ${s.failed} | ${s.exact} | ${s.meanRate ?? "–"} | ${s.pooledRate ?? "–"} | ${s.wrongLanguage} | ${s.empty} | ${s.detectedUnexpected} | ${s.medianMs ?? "–"} | ${s.p90Ms ?? "–"} |`);
  return [head, "|---|---|---|---|---|---|---|---|---|---|---|---|", ...lines].join("\n");
}

// ---------- cost and budget ----------

/** Billed seconds are rounded up to the next whole second: the estimate can only be high. */
export const sttCostUsd = (seconds: number) => (Math.ceil(Math.max(0, seconds)) / 60) * STT_USD_PER_MIN;
export const ttsCostUsd = (ssmlChars: number) => ssmlChars * TTS_USD_PER_CHAR;
/** Before synthesis: a generous speaking time (zh 3 characters a second, English 10 characters a second, +1 s). */
export function guessSeconds(clip: Clip): number {
  const n = [...clip.text].length;
  return 1 + (clip.lang === "en-US" ? n / 10 : n / 3);
}

/**
 * Reserve before every paid request, settle after. `prior` is what the ledger group had already used; nothing is sent if
 * prior + settled + held + this reservation would pass the cap. A failed or unanswered call keeps its reservation (it may
 * have been billed), so the figure only errs high.
 */
export class Say2bBudget {
  settledUsd = 0;
  heldUsd = 0;
  halted = false;
  requests = 0;
  constructor(readonly capUsd: number, readonly priorUsd = 0) {
    if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error("invalid cap");
    if (!Number.isFinite(priorUsd) || priorUsd < 0 || priorUsd >= capUsd) throw new Error("budget group already at or over its cap");
  }
  get usedUsd() { return this.priorUsd + this.settledUsd + this.heldUsd; }
  get runUsd() { return this.settledUsd + this.heldUsd; }
  reserve(usd: number) {
    if (this.halted) throw new Error("budget halted");
    if (!Number.isFinite(usd) || usd <= 0) throw new Error("invalid reservation");
    if (this.usedUsd + usd > this.capUsd) { this.halted = true; throw new Error(`stopped before the cap: $${this.usedUsd.toFixed(4)} used + $${usd.toFixed(4)} would pass $${this.capUsd}`); }
    this.requests++;
    this.heldUsd += usd;
    let done = false;
    const finish = () => { if (done) throw new Error("reservation already closed"); done = true; };
    return {
      usd,
      settle: (cost: number) => {
        finish();
        if (!Number.isFinite(cost) || cost < 0) { this.halted = true; throw new Error("invalid cost; reservation retained"); }
        this.heldUsd -= usd;
        this.settledUsd += cost;
        if (cost > usd) { this.halted = true; throw new Error("cost exceeded its reservation; experiment halted"); }
        return cost;
      },
      /** The call failed or its outcome is unknown: keep the whole reservation as spent. */
      retain: () => { finish(); this.heldUsd -= usd; this.settledUsd += usd; return usd; },
    };
  }
}

/** The whole run's size before anything is sent, from the clip texts. */
export function estimateRun(clips: Clip[] = SAY2B_CLIPS, conditions: Condition[] = SAY2B_CONDITIONS, seconds: (c: Clip) => number = guessSeconds) {
  const ssmlChars = clips.reduce((n, c) => n + azureTtsRequest(c, "x").ssml.length, 0);
  const textChars = clips.reduce((n, c) => n + [...c.text].length, 0);
  const sttSeconds = clips.reduce((n, c) => n + seconds(c), 0) * conditions.length;
  const sttUsd = clips.reduce((n, c) => n + sttCostUsd(seconds(c)), 0) * conditions.length;
  const ttsUsd = ttsCostUsd(ssmlChars);
  return { ttsRequests: clips.length, sttRequests: clips.length * conditions.length, textChars, ssmlChars, sttSeconds: +sttSeconds.toFixed(1),
    ttsUsd: +ttsUsd.toFixed(4), sttUsd: +sttUsd.toFixed(4), totalUsd: +(ttsUsd + sttUsd).toFixed(4) };
}
