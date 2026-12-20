import { createHash } from "node:crypto";
import { ExperimentBudget } from "./wp1cBudget";
import { SCENARIOS } from "./wp1cBenchmark";
import { sttPromptFromGlossary } from "./sttProvider";
import { normalizeSpeech, speechAccuracy } from "./wp1cSpeech";

export const STT_PREDECESSOR_SHA = "27e92de2e1bb916aa005fb078beff3220eb422ae3a7e3d945662cc1ec6a48390";
export const STT_ARMS = {
  baseline: "以下是普通话，用简体中文书写。",
  glossary: sttPromptFromGlossary({ project_id: "synthetic-wp1c", built_at: "2026-11-04T10:00:00Z",
    terms: SCENARIOS.filter((s) => s.kind === "wiki").map((s) => ({ canonical: s.key, aliases: [], category: "concept", sourceRefs: ["synthetic:" + s.id] })) }),
};
export function sttPriorSpend(raw: Buffer): number {
  if (createHash("sha256").update(raw).digest("hex") !== STT_PREDECESSOR_SHA) throw new Error("predecessor hash mismatch");
  const r = JSON.parse(raw.toString());
  if (r.state !== "halted" || r.capUsd !== 2 || r.retainedAllocationUsd !== 0 || r.knownUsageUsd !== .035017) throw new Error("predecessor ledger mismatch");
  return r.knownUsageUsd;
}
export class SttPromptBudget extends ExperimentBudget {
  reserveStt() {
    if (this.halted || this.requests >= 12 || this.committedUsd + this.uncertainUsd + .1 > this.capUsd + 1e-9) {
      this.halted = true; throw new Error("STT comparison budget exhausted");
    }
    this.requests++; this.uncertainUsd += .1;
    let settled = false;
    return { settle: (usd: number) => {
      if (settled || !Number.isFinite(usd) || usd < 0 || usd > .1) { this.halted = true; throw new Error("invalid STT usage; allocation retained"); }
      settled = true; this.uncertainUsd = Math.max(0, this.uncertainUsd - .1); this.committedUsd += usd;
    } };
  }
}
export function sttPromptScore(expected: string, transcript: string, key: string | null) {
  return { ...speechAccuracy(expected, transcript), properNamePresent: key == null ? null : transcript.includes(key),
    silenceEmpty: key == null ? normalizeSpeech(transcript).length === 0 : null };
}

/** Inspect the actual production provider's multipart body before any billable fetch. */
export async function validateSttForm(body: unknown, expectedAudioSha: string, prompt: string) {
  if (!(body instanceof FormData) || body.get("model") !== "gpt-4o-transcribe" || body.get("language") !== "zh"
    || body.get("prompt") !== prompt || body.get("response_format") !== "json") throw new Error("STT request field mismatch");
  const file = body.get("file");
  if (!(file instanceof Blob) || file.type !== "audio/webm"
    || createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex") !== expectedAudioSha) throw new Error("STT request audio mismatch");
}


export const STT_COMPARISON_SHA = "21cfc7689610dcfa98ffa8fb2153a9cd8dc193f598dfc2cbda24bc88c5c1111e";
export function sttFollowupSpend(raw: Buffer): number {
  if (createHash("sha256").update(raw).digest("hex") !== STT_COMPARISON_SHA) throw new Error("STT comparison hash mismatch");
  const r = JSON.parse(raw.toString());
  if (r.state !== "complete" || r.capUsd !== 2 || r.priorCommittedUsd !== .035017 || r.uncertainUsd !== 0
    || r.rows.length !== 12 || !Number.isFinite(r.committedUsd) || r.committedUsd < .035017 || r.committedUsd >= 2) throw new Error("invalid STT predecessor ledger");
  return r.committedUsd;
}
