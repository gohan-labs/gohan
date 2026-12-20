import { ExperimentBudget } from "./wp1cBudget";

/** One ledger for both vendors; completed binary speech keeps its unknown-cost allocation. */
export class VoiceChainBudget extends ExperimentBudget {
  speechCounts = { stt: 0, tts: 0 };
  reserveSpeech(kind: "stt" | "tts") {
    if (this.halted || this.speechCounts[kind] >= 10 || this.committedUsd + this.uncertainUsd + .1 > this.capUsd + 1e-9) {
      this.halted = true; throw new Error("combined speech/model budget exhausted");
    }
    this.speechCounts[kind]++; this.uncertainUsd += .1;
    let settled = false;
    return { settle: (usd: number) => {
      if (settled || !Number.isFinite(usd) || usd < 0 || usd > .1) {
        this.halted = true; throw new Error("invalid speech usage; allocation retained");
      }
      settled = true; this.uncertainUsd -= .1; this.committedUsd += usd;
    } };
  }
}

/** No request replay, parallel turns, arbitrary text or stage skipping in the isolated bridge. */
export class VoiceChainSequence {
  index = 0;
  stage: "stt" | "turn" | "tts" | "result" | "done" | "halted" = "stt";
  claim(index: number, stage: "stt" | "turn" | "tts" | "result") {
    if (index !== this.index || stage !== this.stage) throw new Error("voice chain sequence fence");
    this.stage = "halted"; // in flight or failed requests cannot be repeated
  }
  complete(stage: "stt" | "turn" | "tts" | "result") {
    if (this.stage !== "halted") throw new Error("stage not claimed");
    if (stage === "result") { this.index++; this.stage = this.index === 10 ? "done" : "stt"; }
    else this.stage = stage === "stt" ? "turn" : stage === "turn" ? "tts" : "result";
  }
}

/** The speed group's result against WP1c's targets. Every sample stays in the report; latency counts only samples whose
 * transcript led to a correct answer, and net of the experiment's own token counting and ledger writes. */
export function speedSummary(rows: any[]) {
  const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]! : null);
    return { n: s.length, median: q(0.5), p90: q(0.9), max: s.at(-1) ?? null };
  };
  const finished = rows.filter((r) => r.client?.timing?.outcome === "ok");
  const correct = finished.filter((r) => r.assistant?.quality?.passed);
  const net = (r: any) => Math.max(0, r.assistant.usage.timing.routeMs - (r.overheadMs ?? 0));
  const route = stats(correct.map(net)), firstSound = stats(correct.map((r) => r.client.timing.replyToFirstSoundMs));
  return {
    finished: finished.length, correct: correct.length,
    transcriptExact: rows.filter((r) => r.accuracy?.cer === 0 || r.accuracy?.exact === true).length,
    routeNet: route, routeRaw: stats(correct.map((r) => r.assistant.usage.timing.routeMs)), firstSoundAfterReply: firstSound,
    targets: {
      routeMedianUnder4s: route.n >= 10 ? route.median! <= 4000 : null,
      routeP90Under6s: route.n >= 10 ? route.p90! <= 6000 : null,
      firstSoundUnder1500ms: firstSound.n >= 10 ? firstSound.median! <= 1500 : null,
    },
  };
}
