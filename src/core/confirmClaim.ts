import type { Store } from "./store";
import type { GroundedClaim, UserStatus } from "./types";

// M2 W3 — the confirm/correct pass. M0 verified citations STRUCTURALLY only ("the
// file:line resolves"), never that the claim is TRUE (DECISIONS #80). This lets the
// builder — the authority on their own system — mark each claim `confirmed` or
// `corrected`, so the coach trains them on facts they've vouched for, never on an
// unconfirmed-and-wrong statement (the "never confidently wrong" invariant, applied to
// the SYSTEM's own claims). The storage seam already exists on GroundedClaim
// (user_status / user_correction); this populates it.

export interface ConfirmResult {
  claim: GroundedClaim;
  /** Topics whose cached unit+plan were invalidated so the corrected fact gets re-taught. */
  rebuiltTopics: string[];
}

export async function confirmClaim(
  store: Store,
  projectId: string,
  claimId: string,
  status: UserStatus,
  correction?: string | null,
): Promise<ConfirmResult> {
  const claim = await store.getClaim(projectId, claimId);
  if (!claim) throw new Error(`unknown claim ${claimId}`);

  let corrected = false;
  if (status === "corrected") {
    const fix = (correction ?? "").trim();
    if (!fix) throw new Error("a correction needs the corrected text");
    claim.user_status = "corrected";
    claim.user_correction = fix; // the builder's wording is authoritative; teach THIS
    corrected = true;
  } else if (status === "confirmed") {
    claim.user_status = "confirmed";
    claim.user_correction = null;
  } else {
    claim.user_status = "unconfirmed";
    claim.user_correction = null;
  }

  await store.saveClaim(claim);

  // A CORRECTION changes the fact the coach should teach. The spoken_versions / materials
  // were baked from the OLD text into a cached unit+plan — invalidate the ones derived from
  // this claim so the next prepareTopic rebuilds them from the corrected text (claimEvidence
  // → claimSpeakingText). Confirming (text unchanged) needs no rebuild. This closes the loop
  // so "the fact you corrected" actually reaches what the coach teaches.
  let rebuiltTopics: string[] = [];
  if (corrected) rebuiltTopics = await invalidateUnitsForClaim(store, projectId, claimId);

  return { claim, rebuiltTopics };
}

/** Drop the cached unit+plan for every topic whose unit was built from this claim. */
export async function invalidateUnitsForClaim(store: Store, projectId: string, claimId: string): Promise<string[]> {
  const units = await store.listUnits(projectId);
  const plans = await store.listSessionPlans(projectId);
  const affected = units.filter((u) => u.grounded_claims.includes(claimId));
  for (const u of affected) {
    for (const p of plans.filter((p) => p.unit_id === u.id)) await store.deleteSessionPlan(projectId, p.id);
    await store.deleteUnit(projectId, u.topic);
  }
  return affected.map((u) => u.topic);
}

/** What the coach should TEACH for a claim: the builder's correction wins over the raw text. */
export function claimSpeakingText(c: GroundedClaim): string {
  return c.user_status === "corrected" && c.user_correction ? c.user_correction : c.text;
}
