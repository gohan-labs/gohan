import type { Citation, Confidence, GroundedClaim } from "./types";

// FIX 1 + FIX B — the "never confidently wrong" guarantee, with coherent
// multi-citation semantics.
//
// A claim is FULLY SUPPORTED iff at least one structurally-resolving citation has
// support == "yes" (that single citation backs the whole claim). Then `observed`
// is permitted and the weaker citations' "unsupported span" notes are NOT real
// gaps — the grounder suppresses them so the badge and the per-citation notes are
// never contradictory.
//
// If NO citation fully supports the claim, the support cap is the BEST available
// non-yes signal: any "unclear" caps at `inferred`; only "no" caps at `uncertain`.
// In that case the unsupported-span notes ARE genuine partial gaps and are kept.
//
// Displayed confidence = MIN(model self-confidence, structural cap, support cap).

const RANK: Record<Confidence, number> = { uncertain: 0, inferred: 1, observed: 2 };
const BY_RANK: Confidence[] = ["uncertain", "inferred", "observed"];

export function isFullySupported(citations: Citation[]): boolean {
  return citations.some((c) => c.resolves && c.support?.supports === "yes");
}

/**
 * The max confidence rank the support signals permit:
 *   - no citation has a support result -> null (support not run; no cap)
 *   - some citation fully supports (yes) -> 2 (observed allowed)
 *   - else some "unclear"               -> 1 (inferred max)
 *   - else (all "no")                   -> 0 (uncertain max)
 */
export function supportCap(citations: Citation[]): number | null {
  const results = citations.filter((c) => c.resolves && c.support).map((c) => c.support!.supports);
  if (results.length === 0) return null;
  if (results.includes("yes")) return 2;
  if (results.includes("unclear")) return 1;
  return 0;
}

export function reconcileConfidence(modelConfidence: Confidence, citations: Citation[]): Confidence {
  let rank = RANK[modelConfidence];
  if (!citations.some((c) => c.resolves)) rank = Math.min(rank, 0); // structural cap
  const cap = supportCap(citations);
  if (cap != null) rank = Math.min(rank, cap); // semantic support cap
  return BY_RANK[rank]!;
}

/**
 * Suppress contradictory unsupported-span notes: if the claim is fully supported,
 * a weaker citation's "unsupported" annotation is not a real gap, so clear it.
 * Returns the (possibly mutated) citations for storage — single source of truth.
 */
export function suppressRedundantSpans(citations: Citation[]): Citation[] {
  if (!isFullySupported(citations)) return citations;
  for (const c of citations) {
    if (c.support) c.support.unsupported_span = null;
  }
  return citations;
}

// ---- Post-ingest integrity guard (the belt-and-suspenders premise check) ----

export interface IntegrityViolation {
  claim_id: string;
  text: string;
  reason: string;
}

type AuditClaim = Pick<GroundedClaim, "id" | "text" | "confidence" | "citations"> & {
  model_confidence?: Confidence;
};

/**
 * Scan stored claims for the failure mode the whole product guards against:
 * a badge that out-runs its evidence. Catches stale (un-reconciled) claims AND
 * any reconciliation bug. A clean reconciled store yields zero violations.
 */
export function auditClaimIntegrity(claims: AuditClaim[]): IntegrityViolation[] {
  const out: IntegrityViolation[] = [];
  for (const c of claims) {
    // 1. Stale claim that never went through reconciliation (FIX A leftover).
    if (!c.model_confidence) {
      out.push({ claim_id: c.id, text: c.text, reason: "stale claim: missing model_confidence (not reconciled)" });
      continue;
    }
    // 2. Core premise: `observed` requires a fully-supporting citation when any
    //    citation's support is unclear/no.
    const hasWeak = c.citations.some(
      (ci) => ci.resolves && ci.support && (ci.support.supports === "unclear" || ci.support.supports === "no"),
    );
    if (c.confidence === "observed" && hasWeak && !isFullySupported(c.citations)) {
      out.push({
        claim_id: c.id,
        text: c.text,
        reason: "badge 'observed' but no citation fully supports the claim (a citation's support is unclear/no)",
      });
    }
    // 3. General: stored confidence must equal what reconciliation permits.
    const expected = reconcileConfidence(c.model_confidence, c.citations);
    if (c.confidence !== expected) {
      out.push({
        claim_id: c.id,
        text: c.text,
        reason: `confidence '${c.confidence}' was not reconciled (expected '${expected}')`,
      });
    }
  }
  return out;
}
