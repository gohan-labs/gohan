import type { ProjectGlossary } from "./types";
import { sttModel } from "./voiceShutdown";
import { ZH_HINT } from "./sttPrompts";

// Server-side STT seam. BrowserSttProvider (in web/voice.js) stays as a dev/
// fallback provider; OpenAiSttProvider is the dogfood DEFAULT because browser STT
// mangles accented + technical speech. WhisperSttProvider / DeepgramSttProvider
// can be added behind this same interface later. Turn-based only: one audio blob
// in, one transcript out — no realtime/duplex.

export interface SttProvider {
  id(): string;
  /** Transcribe one recorded turn. `prompt` biases toward the project's real terms. */
  transcribe(audio: Buffer, opts: { mimeType: string; prompt?: string; language?: string | string[] }): Promise<{ text: string }>;
}

/** docs/gohan/59 §6.3: the route's `lang` — one code ("zh", older pages) or a list ("zh,en", the conversation page).
 * Two-letter codes only, no repeats, at most 3; nothing → [] (auto, the practice page). */
export function sttLanguages(param: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of String(param ?? "").split(",")) {
    const code = part.trim().toLowerCase();
    if (/^[a-z]{2}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out.slice(0, 3);
}

/** The Chinese hint goes only with a request for Chinese alone (59 §6.2: zh + hint translated an English sentence into
 * Chinese, so the conversation page's zh,en goes without it). A project glossary prompt always wins. */
export const sttPromptFor = (languages: string[], glossaryPrompt: string) =>
  glossaryPrompt || (languages.length === 1 && languages[0] === "zh" ? ZH_HINT : "");

/** A transcript that is only the Chinese hint (an echo on silence) counts as nothing heard — whatever the request was. */
export const isHintEcho = (text: string) => {
  const bare = (s: string) => s.replace(/[\s，。,.]/g, "");
  return !!bare(text) && bare(text) === bare(ZH_HINT);
};

/**
 * Build the STT bias prompt FROM the ProjectGlossary (not hardcoded), so the model
 * is primed for the project's real terms (product names, FastAPI, pgvector, Celery, …).
 */
export function sttPromptFromGlossary(glossary: ProjectGlossary | null): string {
  // ANTI-HALLUCINATION: a prompt that DESCRIBES the product (sentences) gets echoed
  // back verbatim by gpt-4o-transcribe on near-silent audio. So bias SPELLING ONLY —
  // a bare term list (no sentences, no description to parrot). Product terms first.
  const terms = glossary?.terms ?? [];
  if (!terms.length) return ""; // empty prompt is the safest default (no content to echo)
  const ordered = [...terms].sort((a, b) => (b.product ? 1 : 0) - (a.product ? 1 : 0));
  return `Spelling reference for technical terms: ${ordered.map((t) => t.canonical).join(", ")}.`;
}

type FetchImpl = (url: string, init: any) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<any> }>;

export class OpenAiSttProvider implements SttProvider {
  private apiKey: string;
  private model: string;
  private fetchImpl: FetchImpl;

  constructor(opts: { apiKey?: string; model?: string; fetchImpl?: FetchImpl } = {}) {
    const key = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!key) throw new Error("OPENAI_API_KEY is not set (add it to .env) — needed for cloud STT.");
    this.apiKey = key;
    this.model = opts.model ?? sttModel(); // gpt-transcribe unless STT_MODEL says otherwise (docs/gohan/38)
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchImpl);
  }

  id(): string {
    return `openai:${this.model}`;
  }

  async transcribe(audio: Buffer, opts: { mimeType: string; prompt?: string; language?: string | string[] }): Promise<{ text: string }> {
    const langs = (Array.isArray(opts.language) ? opts.language : opts.language ? [opts.language] : []).filter(Boolean);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: opts.mimeType || "audio/webm" }), "audio.webm");
    form.append("model", this.model);
    if (opts.prompt) form.append("prompt", opts.prompt);
    // ISO-639-1 hint. Auto-detection misheard short Chinese as Finnish ("Mitä kuuluu?") in a real
    // assistant session; the assistant pins "zh" (English words inside Chinese still come through).
    // gpt-transcribe, the successor (older models shut down 2027-02-26), takes a list instead and has no documented
    // response_format; its default is the JSON this reads.
    // 59 §6.3: a list ("zh,en") becomes one languages[] field per code; the older models take one — the first (zh).
    if (this.model === "gpt-transcribe") {
      for (const l of langs) form.append("languages[]", l);
    } else {
      if (langs[0]) form.append("language", langs[0]);
      form.append("response_format", "json");
    }
    const res = await this.fetchImpl("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(30_000), // a hung request must fail → "type instead" fallback, not a frozen turn
    });
    if (!res.ok) throw new Error(`STT request failed (${res.status}): ${await res.text()}`);
    const j = await res.json();
    return { text: (j.text ?? "").trim() };
  }
}
