import type http from "node:http";
import type { SessionState } from "../core/actions";
import type { TurnResult } from "../core/assistant";
import { setupFix } from "../core/providerError";
import { turnErrorDetail, turnErrorZh } from "./services";

// Speak-while-writing, step 2 (docs/gohan/15 §3): POST /api/assistant/turn answers in NDJSON when the page asks for it
// AND the server's switch is on. One line per event:
//   {"t":"sentence","text":"…"}                         a sentence of the first call that may be read now
//   {"t":"final", …TurnResult, "sessionId":"…"}          the turn's result, as the JSON route would send it
//   {"t":"error","error":"…","detail":"…","sessionId":"…"} the turn failed (after headers: this is the last line)
// Every other caller, an old page, /api/clips/read (15 §8 item 4) and the switch off all keep the plain JSON reply.

/** The switch: REPLY_STREAM=1 (default off) and the page asked for a stream. */
export function replyStreamOn(env: NodeJS.ProcessEnv, body: unknown): boolean {
  return env.REPLY_STREAM === "1" && !!body && typeof body === "object" && (body as { stream?: unknown }).stream === true;
}

export async function sendTurnStream(res: http.ServerResponse, session: Pick<SessionState, "id">, run: (signal: AbortSignal, onSentence: (text: string) => void) => Promise<TurnResult>) {
  // as sendTurn: the page gave up / navigated away → the turn is cut (a response that finished is never "gone")
  const gone = new AbortController();
  res.on("close", () => { if (!res.writableFinished) gone.abort(new Error("client gone")); });
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const line = (o: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + "\n"); };
  try {
    const result = await run(gone.signal, (text) => line({ t: "sentence", text }));
    line({ t: "final", ...result, sessionId: session.id });
  } catch (e: any) {
    console.error("[assistant] turn failed:", String(e?.message ?? e).slice(0, 300));
    const setup = setupFix(e, "anthropic");
    line({ t: "error", error: setup?.message ?? turnErrorZh(e), detail: turnErrorDetail(e), sessionId: session.id, ...(setup ? { setup } : {}) });
  } finally {
    if (!res.writableEnded) res.end();
  }
}
