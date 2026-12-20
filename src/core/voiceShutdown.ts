// docs/gohan/38: OpenAI's older speech models are being shut down. The dates live here and nowhere else; the speech
// providers pick their defaults from this file, and the "voice" health check (doctor and the settings page) warns from it.
// Only local state is read: the environment and the last results the server saw. No paid or extra network call.

export type VoiceKind = "tts" | "stt";
export interface Shutdown { model: string; kind: VoiceKind; date: string; successor: string }

/** https://developers.openai.com/api/docs/deprecations, checked 2026-11-26 (docs/gohan/37 §2). */
export const SHUTDOWNS: readonly Shutdown[] = [
  { model: "gpt-4o-mini-tts", kind: "tts", date: "2027-01-06", successor: "Azure 语音" },
  { model: "tts-1", kind: "tts", date: "2027-01-06", successor: "Azure 语音" },
  { model: "tts-1-hd", kind: "tts", date: "2027-01-06", successor: "Azure 语音" },
  { model: "gpt-4o-mini-transcribe-2025-03-20", kind: "stt", date: "2027-01-20", successor: "gpt-transcribe" },
  { model: "gpt-4o-transcribe", kind: "stt", date: "2027-02-26", successor: "gpt-transcribe" },
  { model: "gpt-4o-mini-transcribe", kind: "stt", date: "2027-02-26", successor: "gpt-transcribe" },
  { model: "whisper-1", kind: "stt", date: "2027-02-26", successor: "gpt-transcribe" },
];
export const WARN_DAYS = 60;
export const STT_DEFAULT_MODEL = "gpt-transcribe";
export const OPENAI_TTS_DEFAULT_MODEL = "gpt-4o-mini-tts";

const day = (now: Date) => now.toLocaleDateString("sv-SE");
const DAY_MS = 86_400_000;

export function shutdownOf(model: string): Shutdown | null {
  return SHUTDOWNS.find((s) => s.model === model) ?? null;
}

/** "closed" from the shutdown date on (local calendar day); "soon" within WARN_DAYS before it. */
export function shutdownState(model: string, now = new Date()): { state: "closed" | "soon"; date: string; daysLeft: number; successor: string } | null {
  const s = shutdownOf(model);
  if (!s) return null;
  const daysLeft = Math.round((Date.parse(s.date) - Date.parse(day(now))) / DAY_MS);
  if (daysLeft <= 0) return { state: "closed", date: s.date, daysLeft: 0, successor: s.successor };
  if (daysLeft <= WARN_DAYS) return { state: "soon", date: s.date, daysLeft, successor: s.successor };
  return null;
}

export const sttModel = (env: NodeJS.ProcessEnv = process.env) => env.STT_MODEL || STT_DEFAULT_MODEL;
export const openAiTtsModel = (env: NodeJS.ProcessEnv = process.env) => env.TTS_MODEL || OPENAI_TTS_DEFAULT_MODEL;

export type TtsChoice =
  | { provider: "azure" | "openai"; why: "set" | "azure-key"; name?: undefined }
  | { provider: "browser"; why: "no-azure"; name?: undefined }
  | { provider: "unknown"; name: string };

/** Who reads replies aloud. A TTS_PROVIDER the user set is always respected, even a model that is shut down (it warns).
 * Unset: an Azure key means Azure; no Azure key means the system voice from day one, never OpenAI's voice that is being
 * shut down (the author's decision, 2026-11-26, docs/gohan/38). */
export function ttsChoice(env: NodeJS.ProcessEnv = process.env): TtsChoice {
  const name = env.TTS_PROVIDER;
  if (name) return name === "azure" || name === "openai" ? { provider: name, why: "set" } : { provider: "unknown", name };
  if (env.AZURE_SPEECH_KEY) return { provider: "azure", why: "azure-key" };
  return { provider: "browser", why: "no-azure" };
}

/** Thrown when replies are read by the system voice by design; the page then speaks with it, and nothing is wrong. */
export class SystemVoiceByDesign extends Error {
  constructor() { super("no cloud voice configured: the system voice reads replies"); }
}

/** The last results the server saw, in memory only (cleared on restart): status codes and counts, never text or audio. */
export class VoiceRecent {
  tts = { fallbacks: 0, lastStatus: null as number | null, provider: null as string | null };
  stt = { failures: 0, lastStatus: null as number | null };
  ttsOk(provider: string) { this.tts = { fallbacks: 0, lastStatus: null, provider }; }
  /** A cloud voice failed, so the browser's voice spoke instead. */
  ttsFailed(provider: string, status: number | null) { this.tts = { fallbacks: this.tts.fallbacks + 1, lastStatus: status, provider }; }
  sttOk() { this.stt = { failures: 0, lastStatus: null }; }
  sttFailed(status: number | null) { this.stt = { failures: this.stt.failures + 1, lastStatus: status }; }
  /** A voice key was connected, replaced or removed: what the old key got says nothing about the new setup. */
  resetTts() { this.tts = { fallbacks: 0, lastStatus: null, provider: null }; }
  resetStt() { this.stt = { failures: 0, lastStatus: null }; }
}

/** The status code in a provider error ("TTS request failed (401): …"), or null for a timeout / network error. */
export function statusOf(e: unknown): number | null {
  const m = /failed \((\d{3})\)/.exec(String((e as any)?.message ?? ""));
  return m ? Number(m[1]) : null;
}

export const FALLBACK_ALERT_AFTER = 3;

export interface VoiceAlert { level: "warning" | "error"; line: string; label: string; href: string }

const closeLine = (what: string, model: string, s: NonNullable<ReturnType<typeof shutdownState>>, fix: string) =>
  s.state === "closed" ? `${what} ${model} 已在 ${s.date} 停用。${fix}` : `${what} ${model} 将在 ${s.date} 停用（还有 ${s.daysLeft} 天）。${fix}`;

/** Everything worth telling the user about speech, most serious first. Plain words, each with what to do. */
export function voiceAlerts(env: NodeJS.ProcessEnv, recent: VoiceRecent, now = new Date()): VoiceAlert[] {
  const out: VoiceAlert[] = [];
  const keys = { label: "去设置", href: "/connections#keys" };
  // speech recognition
  if (env.OPENAI_API_KEY) {
    const model = sttModel(env), s = shutdownState(model, now);
    if (s) out.push({ level: s.state === "closed" ? "error" : "warning", line: closeLine("语音识别模型", model, s, `在 .env 里删掉 STT_MODEL 这一行（或改成 ${STT_DEFAULT_MODEL}），然后重启 Gohan。`), ...keys });
  }
  // reading replies aloud
  const choice = ttsChoice(env);
  if (choice.provider === "unknown") out.push({ level: "error", line: `TTS_PROVIDER=${choice.name} 不认识，可用的值是 azure / openai。回复现在用系统自带的声音。请改 .env 里的这一行，然后重启 Gohan。`, ...keys });
  if (choice.provider === "openai") {
    const model = openAiTtsModel(env), s = shutdownState(model, now);
    if (s) out.push({ level: s.state === "closed" ? "error" : "warning", line: closeLine("OpenAI 朗读模型", model, s, "在设置里填 Azure 语音的密钥，再把 .env 里的 TTS_PROVIDER 改成 azure（或删掉这一行）并重启 Gohan；不想配 Azure 就删掉这一行，回复会用系统自带的声音。"), ...keys });
  }
  // only while Azure still reads replies: after the key is removed, its old refusal is not a problem any more
  if (choice.provider === "azure" && recent.tts.provider?.startsWith("azure") && recent.tts.lastStatus != null) {
    const code = recent.tts.lastStatus;
    if (code === 401 || code === 403) out.push({ level: "error", line: `Azure 语音拒绝了密钥（${code}）：密钥可能失效，或者订阅、赞助已经到期。回复现在用系统自带的声音。请到 Azure 门户查看订阅，再在设置里重新填密钥。`, label: "打开 Azure 门户", href: "https://portal.azure.com/" });
    else if (code === 429) out.push({ level: "warning", line: "Azure 语音暂时拒绝了朗读（429）：可能是免费额度（每月 50 万字）用完了，也可能是请求太多。请到 Azure 门户看用量；这期间回复用系统自带的声音。", label: "打开 Azure 门户", href: "https://portal.azure.com/" });
  }
  if (recent.tts.fallbacks >= FALLBACK_ALERT_AFTER && !out.some((a) => a.href.startsWith("https://portal.azure"))) {
    out.push({ level: "warning", line: `最近连续 ${recent.tts.fallbacks} 次朗读没成功，改用了系统自带的声音。请检查网络，再看设置里的语音密钥。`, ...keys });
  }
  return out;
}

/** The settings-page line for a user with no Azure key (docs/gohan/38, wording from the coordinator, 2026-11-26). */
export const NO_AZURE_LINE = "没有 Azure 密钥：回复用系统自带的声音。想要更自然的声音，可以填 Azure 密钥。";
