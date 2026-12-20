import { appendFileSync, readFileSync } from "node:fs";

// A FAKE OpenAI speech-to-text and OpenAI / Azure text-to-speech, for a data copy only (SP_DATA_DIR + SP_FAKE_SPEECH=<file>),
// so an isolated browser test runs the server's real /api/stt and /api/tts routes and real providers without a key or a
// paid call (docs/gohan/38 step 3). The test rewrites the JSON file between steps:
//   { "stt": "ok" | "fail", "tts": "ok" | "401" | "403" | "429" | "hang", "transcript": "…" }
// Each request is logged to <file>.log as { host, kind, model, Azure's lang } (no text, no audio), so a test can see what was called.

type Scenario = { stt?: string; tts?: string; transcript?: string };
const PCM = new Uint8Array(24_000 * 2 * 0.3).fill(0); // 0.3 s of 24 kHz 16-bit silence

export function fakeSpeechFetch(file: string) {
  const scenario = (): Scenario => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
  const log = (row: Record<string, unknown>) => appendFileSync(file + ".log", JSON.stringify(row) + "\n");
  return async (url: string, init: any = {}): Promise<Response> => {
    const u = new URL(url), s = scenario();
    if (u.hostname === "api.openai.com" && u.pathname === "/v1/audio/transcriptions") {
      // what the form asked for (59 §6.3): languages[] / language, and whether a prompt went (never its text, never audio)
      const f = init.body as FormData;
      log({ host: u.hostname, kind: "stt", model: f?.get?.("model") ?? null, languages: f?.getAll?.("languages[]") ?? [], language: f?.get?.("language") ?? null, prompt: !!f?.get?.("prompt") });
      if (s.stt === "fail") return new Response("upstream error", { status: 500 });
      return new Response(JSON.stringify({ text: s.transcript ?? "今天的日程有什么安排" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const azure = u.hostname.endsWith(".tts.speech.microsoft.com");
    if (azure || (u.hostname === "api.openai.com" && u.pathname === "/v1/audio/speech")) {
      // Azure: the SSML's xml:lang too (docs/gohan/59 §5.1 — en-US only when the reply language is 英文); never the text
      log({ host: u.hostname, kind: "tts", model: azure ? null : JSON.parse(String(init.body ?? "{}")).model ?? null, ...(azure ? { lang: /xml:lang="([^"]+)"/.exec(String(init.body ?? ""))?.[1] ?? null } : {}) });
      const code = Number(s.tts);
      if (code >= 400) return new Response("refused", { status: code });
      if (s.tts === "hang") {
        // never answers: only the provider's own time limit ends it
        return new Promise((_, reject) => {
          const signal: AbortSignal | undefined = init.signal;
          signal?.addEventListener("abort", () => reject(new Error("The operation was aborted due to timeout")), { once: true });
        });
      }
      return new Response(PCM, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    log({ host: u.hostname, kind: "other" });
    throw new Error(`fake speech: no network for ${u.hostname}`);
  };
}
