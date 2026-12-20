import type { GroundedClaim } from "./types";

// M3.3 — live grounding: keep Jarvis current as the code changes. These are the pure,
// testable pieces; the orchestration (re-ingest + invalidate units) lives in the server
// refresh handler. Reuses ingest()'s existing per-topic staleness detection.

/** Stale = the repo has moved since we indexed it (a real commit, and it differs). */
export function isStale(indexedCommit: string | null, currentCommit: string | null): boolean {
  return !!currentCommit && indexedCommit !== currentCommit;
}

/** What changed in the practiceable-topic set between two signposts. */
export function compareTopics(oldTopics: string[], newTopics: string[]): { added: string[]; removed: string[] } {
  const o = new Set(oldTopics);
  const n = new Set(newTopics);
  return { added: newTopics.filter((t) => !o.has(t)), removed: oldTopics.filter((t) => !n.has(t)) };
}

const tokens = (s: string) => new Set(String(s).toLowerCase().match(/[a-z0-9]+/g) ?? []);
function jaccard(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

// Re-grounding PURGES a topic's claims and re-creates them with fresh ids + default
// user_status="unconfirmed" — which would silently DROP the builder's confirmations and
// corrections. Carry them across: for each new claim still unconfirmed, find the most
// similar OLD vouched-for claim (high token overlap) and inherit its verification. Kept
// conservative (high threshold) so a refresh never mis-attributes a confirmation.
export const PRESERVE_THRESHOLD = 0.6;
export function preserveUserVerification(oldClaims: GroundedClaim[], newClaims: GroundedClaim[]): GroundedClaim[] {
  const vouched = oldClaims.filter((c) => c.user_status !== "unconfirmed");
  if (!vouched.length) return newClaims;
  return newClaims.map((nc) => {
    if (nc.user_status !== "unconfirmed") return nc; // already set on the new claim — leave it
    let best: GroundedClaim | null = null;
    let bestScore = 0;
    for (const oc of vouched) {
      // A corrected claim's authoritative text is the correction; match against that.
      const oldText = oc.user_status === "corrected" && oc.user_correction ? oc.user_correction : oc.text;
      const s = jaccard(nc.text, oldText);
      if (s > bestScore) { bestScore = s; best = oc; }
    }
    if (best && bestScore >= PRESERVE_THRESHOLD) {
      return { ...nc, user_status: best.user_status, user_correction: best.user_correction };
    }
    return nc;
  });
}
