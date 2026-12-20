import type { GroundedClaim } from "./types";

// FIX C — dedup + cap claims for SPEAKABILITY. The overview tends to emit
// near-duplicate claims (the same fact restated, overlapping citations). For a
// spoken overview we want ~8-12 DISTINCT high-altitude claims. Deterministic,
// no embeddings (consistent with the no-vector-store rule): content-word Jaccard
// + citation overlap.

const STOP = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "that", "this",
  "is", "are", "be", "by", "as", "at", "it", "its", "from", "into", "via", "which",
  "system", "product", "code", "uses", "use", "used", "using", "via", "each", "can",
  "app", "application", "user", "users", "data", "via",
]);

const CONFIDENCE_RANK: Record<string, number> = { uncertain: 0, inferred: 1, observed: 2 };

function contentTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !STOP.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function citeKeys(c: GroundedClaim): Set<string> {
  return new Set(c.citations.filter((x) => x.resolves).map((x) => `${x.file}:${x.line ?? ""}`));
}

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

/** Keep the stronger representative: higher confidence, then more resolving citations, then longer text. */
function quality(c: GroundedClaim): number {
  const conf = CONFIDENCE_RANK[c.confidence] ?? 0;
  const resolved = c.citations.filter((x) => x.resolves).length;
  return conf * 1000 + resolved * 50 + Math.min(c.text.length, 400) / 10;
}

function nearDuplicate(a: GroundedClaim, b: GroundedClaim): boolean {
  const tj = jaccard(contentTokens(a.text), contentTokens(b.text));
  if (tj >= 0.55) return true; // strong text overlap
  if (tj >= 0.35 && overlaps(citeKeys(a), citeKeys(b))) return true; // same fact, same source
  return false;
}

/**
 * Collapse near-duplicate claims (keeping the strongest representative) and cap
 * the set. Output preserves chronological order for stable rendering.
 */
export function dedupeClaims(claims: GroundedClaim[], cap: number): GroundedClaim[] {
  const byQuality = [...claims].sort((a, b) => quality(b) - quality(a));
  const kept: GroundedClaim[] = [];
  for (const c of byQuality) {
    if (kept.length >= cap) break;
    if (kept.some((k) => nearDuplicate(c, k))) continue;
    kept.push(c);
  }
  return kept.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
