import { test } from "node:test";
import assert from "node:assert/strict";
import { auditClaimIntegrity } from "../src/core/confidence";
import type { Citation, Confidence, GroundedClaim } from "../src/core/types";

// The belt-and-suspenders guard. It must catch BOTH defect classes the live run
// exposed: stale claims (no model_confidence, FIX A) and an 'observed' badge with
// no fully-supporting citation (FIX B). A clean reconciled store has zero.

function cit(supports: "yes" | "no" | "unclear" | null, resolves = true): Citation {
  return {
    file: "app/main.py",
    line: 10,
    lines: null,
    resolves,
    resolveNote: "",
    excerpt: resolves ? "x" : null,
    support: supports ? { supports, reason: "", unsupported_span: null, model: "m" } : null,
  };
}

function claim(p: Partial<GroundedClaim>): GroundedClaim {
  return {
    id: "clm_x",
    project_id: "p",
    topic_id: "t",
    text: "a claim",
    kind: "structural",
    confidence: "observed",
    model_confidence: "observed",
    citations: [cit("yes")],
    user_status: "unconfirmed",
    user_correction: null,
    created_at: "2026-06-08T00:00:00Z",
    ...p,
  };
}

test("flags a STALE claim with no model_confidence (FIX A)", () => {
  const stale = claim({ id: "clm_stale" });
  delete (stale as Partial<GroundedClaim>).model_confidence;
  const v = auditClaimIntegrity([stale]);
  assert.ok(v.some((x) => x.claim_id === "clm_stale" && /model_confidence/.test(x.reason)));
});

test("flags 'observed' with no fully-supporting citation (FIX B / claim-7)", () => {
  const bad = claim({ id: "clm_7", confidence: "observed", model_confidence: "observed", citations: [cit("unclear")] });
  const v = auditClaimIntegrity([bad]);
  assert.ok(v.length >= 1, "expected a violation");
  assert.ok(v.some((x) => x.claim_id === "clm_7"));
});

test("passes a claim that is 'observed' AND fully supported", () => {
  const ok = claim({ confidence: "observed", model_confidence: "observed", citations: [cit("yes"), cit("unclear")] });
  assert.deepEqual(auditClaimIntegrity([ok]), []);
});

test("passes a correctly downgraded claim (model observed, support unclear -> inferred)", () => {
  const ok = claim({ confidence: "inferred", model_confidence: "observed", citations: [cit("unclear")] });
  assert.deepEqual(auditClaimIntegrity([ok]), []);
});

test("a fully clean reconciled set yields zero violations", () => {
  const claims: GroundedClaim[] = [
    claim({ id: "a", confidence: "observed", citations: [cit("yes")] }),
    claim({ id: "b", confidence: "inferred", model_confidence: "inferred", citations: [cit("yes")] }),
    claim({ id: "c", confidence: "uncertain", model_confidence: "observed", citations: [cit("no")] }),
  ];
  assert.deepEqual(auditClaimIntegrity(claims), []);
});
