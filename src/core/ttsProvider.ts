import { SystemVoiceByDesign, openAiTtsModel, ttsChoice } from "./voiceShutdown";

// Server-side TTS seam (M3.2). BrowserTtsProvider (web/voice.js) stays as the offline
// FALLBACK; OpenAiTtsProvider is the real "Jarvis" voice — a calm, warm register beats the
// robotic speechSynthesis default. AzureTtsProvider replaces it before OpenAI's speech models shut down (2027-01-06);
// createTtsProvider chooses between them (voiceShutdown.ttsChoice). Turn-based: text in, audio out (no realtime/duplex).

export interface ServerTtsProvider {
  id(): string;
  synthesize(text: string, opts?: { voice?: string; lang?: string }): Promise<{ audio: Buffer; mime: string }>;
}

/** OpenAI's speech has taken 17–40 s and the 20 s wait meant silence — after 6 s the browser's own voice speaks. */
export const TTS_TIMEOUT_MS = Number(process.env.TTS_TIMEOUT_MS) || 6000;
type TtsFetchImpl = (url: string, init: any) => Promise<{ ok: boolean; status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; body?: ReadableStream<Uint8Array> | null }>;

export const TTS_PCM_MIME = "audio/pcm;rate=24000";
/** An open speech stream. The first chunk has already arrived, so a failure before it can still fall back to the browser's voice. */
export interface TtsStream { mime: string; first: Uint8Array; rest: AsyncGenerator<Uint8Array>; abort(): void }

async function openPcmStream(fetchImpl: TtsFetchImpl, url: string, init: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<TtsStream> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  let watchdog = setTimeout(abort, timeoutMs);
  const fail = (error: unknown) => { clearTimeout(watchdog); abort(); throw error; };
  const res = await fetchImpl(url, { ...init, signal: controller.signal }).catch(fail);
  if (!res.ok) return fail(new Error(`TTS request failed (${res.status}): ${await res.text()}`));
  if (!res.body) return fail(new Error("TTS response had no body"));
  const reader = res.body.getReader();
  const read = async () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(abort, timeoutMs);
    // Racing the abort: a fetch implementation may not end its read when aborted
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("TTS stream stopped")), { once: true }));
    if (controller.signal.aborted) throw new Error("TTS stream stopped");
    return Promise.race([reader.read(), aborted]);
  };
  const first = await read().catch(fail);
  if (first.done || !first.value?.length) return fail(new Error("TTS stream was empty"));
  const rest = async function* () {
    try {
      for (;;) {
        const chunk = await read();
        if (chunk.done) return;
        yield chunk.value;
      }
    } finally {
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", abort);
      reader.cancel().catch(() => {});
    }
  };
  return { mime: TTS_PCM_MIME, first: first.value, rest: rest(), abort };
}

export class OpenAiTtsProvider implements ServerTtsProvider {
  private apiKey: string;
  private model: string;
  private voice: string;
  private fetchImpl: TtsFetchImpl;
  private timeoutMs: number;

  constructor(opts: { apiKey?: string; model?: string; voice?: string; fetchImpl?: TtsFetchImpl; timeoutMs?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? TTS_TIMEOUT_MS;
    const key = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!key) throw new Error("OPENAI_API_KEY is not set (add it to .env) — needed for cloud TTS.");
    this.apiKey = key;
    this.model = opts.model ?? openAiTtsModel();
    this.voice = opts.voice ?? process.env.TTS_VOICE ?? "onyx"; // calm, warm — the "Jarvis" register
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as TtsFetchImpl);
  }

  id(): string {
    return `openai:${this.model}:${this.voice}`;
  }

  /** Streams 24 kHz 16-bit mono PCM. The time limit applies up to the first chunk, then to any gap between chunks.
   * lang is not sent (OpenAI's speech has no language field; only Azure's SSML takes it). */
  openStream(text: string, opts: { voice?: string; signal?: AbortSignal; lang?: string } = {}): Promise<TtsStream> {
    return openPcmStream(this.fetchImpl, "https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, voice: opts.voice ?? this.voice, input: text, response_format: "pcm" }),
    }, this.timeoutMs, opts.signal);
  }

  async synthesize(text: string, opts: { voice?: string; lang?: string } = {}): Promise<{ audio: Buffer; mime: string }> {
    const res = await this.fetchImpl("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs), // slow / hung → fail fast → the browser voice speaks, never a long silence
      body: JSON.stringify({
        model: this.model,
        voice: opts.voice ?? this.voice,
        input: text,
        response_format: "mp3",
      }),
    });
    if (!res.ok) throw new Error(`TTS request failed (${res.status}): ${await res.text()}`);
    const audio = Buffer.from(await res.arrayBuffer());
    return { audio, mime: "audio/mpeg" };
  }
}

// A voice name goes into SSML and a region into the URL, so both are checked rather than escaped.
const AZURE_VOICE = /^[a-z]{2,3}-[A-Z]{2,4}-[A-Za-z0-9:-]+$/;
const AZURE_REGION = /^[a-z0-9]+$/;
export const AZURE_DEFAULT_VOICE = "zh-CN-YunfanMultilingualNeural"; // the author chose it by ear, 2026-11-06, for Chinese and English

const SSML_LANG = /^[a-z]{2}-[A-Z]{2}$/;

/** The reply as SSML. A reply can quote an email, so its text must never be able to add markup.
 * lang: xml:lang — zh-CN unless the reply language is English (docs/gohan/59 §5.1, then en-US). */
export function azureSsml(text: string, voice: string, lang = "zh-CN"): string {
  if (!AZURE_VOICE.test(voice)) throw new Error(`invalid Azure voice: ${voice}`);
  if (!SSML_LANG.test(lang)) throw new Error(`invalid SSML language: ${lang}`);
  const safe = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, " ")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}">${safe}</voice></speak>`;
}

/** Azure AI Speech reads text as written, unlike the Realtime API that replaces OpenAI's speech models (shut down 2027-01-06). */
export class AzureTtsProvider implements ServerTtsProvider {
  private apiKey: string;
  private region: string;
  private voice: string;
  private fetchImpl: TtsFetchImpl;
  private timeoutMs: number;

  constructor(opts: { apiKey?: string; region?: string; voice?: string; fetchImpl?: TtsFetchImpl; timeoutMs?: number } = {}) {
    const key = opts.apiKey ?? process.env.AZURE_SPEECH_KEY;
    if (!key) throw new Error("AZURE_SPEECH_KEY is not set (add it to .env) — needed for Azure TTS.");
    const region = opts.region ?? process.env.AZURE_SPEECH_REGION ?? "";
    if (!AZURE_REGION.test(region)) throw new Error("AZURE_SPEECH_REGION is not set or is not a region name (for example eastus).");
    this.apiKey = key;
    this.region = region;
    this.voice = opts.voice ?? process.env.AZURE_SPEECH_VOICE ?? AZURE_DEFAULT_VOICE;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as TtsFetchImpl);
    this.timeoutMs = opts.timeoutMs ?? TTS_TIMEOUT_MS;
  }

  id(): string {
    return `azure:${this.region}:${this.voice}`;
  }

  private request(text: string, voice: string | undefined, format: string, lang?: string) {
    return {
      method: "POST",
      redirect: "error",
      headers: { "Ocp-Apim-Subscription-Key": this.apiKey, "Content-Type": "application/ssml+xml", "X-Microsoft-OutputFormat": format, "User-Agent": "gohan" },
      body: azureSsml(text, voice ?? this.voice, lang),
    };
  }
  private get url() { return `https://${this.region}.tts.speech.microsoft.com/cognitiveservices/v1`; }

  /** Streams 24 kHz 16-bit mono PCM, the format the browser player already takes. */
  openStream(text: string, opts: { voice?: string; signal?: AbortSignal; lang?: string } = {}): Promise<TtsStream> {
    return Promise.resolve().then(() => openPcmStream(this.fetchImpl, this.url, this.request(text, opts.voice, "raw-24khz-16bit-mono-pcm", opts.lang), this.timeoutMs, opts.signal));
  }

  async synthesize(text: string, opts: { voice?: string; lang?: string } = {}): Promise<{ audio: Buffer; mime: string }> {
    const res = await this.fetchImpl(this.url, { ...this.request(text, opts.voice, "riff-24khz-16bit-mono-pcm", opts.lang), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`TTS request failed (${res.status}): ${await res.text()}`);
    return { audio: Buffer.from(await res.arrayBuffer()), mime: "audio/wav" };
  }
}

/** TTS_PROVIDER picks the service and is always respected; unset, an Azure key means Azure, and no Azure key means the
 * system voice (SystemVoiceByDesign). A typo fails loudly, so the browser voice speaks and the error says why. */
export function createTtsProvider(opts: { fetchImpl?: TtsFetchImpl } = {}): OpenAiTtsProvider | AzureTtsProvider {
  const choice = ttsChoice();
  if (choice.provider === "azure") return new AzureTtsProvider(opts);
  if (choice.provider === "openai") return new OpenAiTtsProvider(opts);
  if (choice.provider === "browser") throw new SystemVoiceByDesign();
  throw new Error(`unknown TTS_PROVIDER: ${choice.name} (use azure or openai)`);
}
