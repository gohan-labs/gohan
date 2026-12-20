import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileConfidence, isFullySupported, suppressRedundantSpans } from "../src/core/confidence";
import type { Citation, Confidence } from "../src/core/types";

// FIX 1 — the badge must never out-run the evidence. reconcileConfidence is the
// single source of truth both the CLI and the web UI render, so testing it proves
// the guarantee for both rendering paths.

function cit(
  resolves: boolean,
  supports: "yes" | "no" | "unclear" | null,
  unsupported_span: string | null = null,
): Citation {
  return {
    file: "app/x.py",
    line: 1,
    lines: null,
    resolves,
    resolveNote: "",
    excerpt: resolves ? "code" : null,
    support: supports ? { supports, reason: "", unsupported_span, model: "m" } : null,
  };
}

test("support 'unclear' caps an 'observed' claim at 'inferred' (the claim-7 bug)", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, "unclear")]), "inferred");
});

test("support 'no' caps an 'observed' claim at 'uncertain'", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, "no")]), "uncertain");
});

test("support 'yes' allows 'observed'", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, "yes")]), "observed");
});

test("no structurally-resolving citation caps at 'uncertain'", () => {
  assert.equal(reconcileConfidence("observed", [cit(false, "yes")]), "uncertain");
});

test("the model's self-confidence is a ceiling, never raised", () => {
  assert.equal(reconcileConfidence("inferred", [cit(true, "yes")]), "inferred");
  assert.equal(reconcileConfidence("uncertain", [cit(true, "yes")]), "uncertain");
});

test("best support across citations wins (one 'yes' lifts the cap)", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, "unclear"), cit(true, "yes")]), "observed");
});

test("support disabled (null) applies no support cap; structural cap still applies", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, null)]), "observed");
  assert.equal(reconcileConfidence("observed", [cit(false, null)]), "uncertain");
});

test("RENDER GUARANTEE: support unclear/no can NEVER render as 'observed'", () => {
  const models: Confidence[] = ["observed", "inferred", "uncertain"];
  for (const support of ["unclear", "no"] as const) {
    for (const m of models) {
      const r = reconcileConfidence(m, [cit(true, support)]);
      assert.notEqual(r, "observed", `model=${m} support=${support} rendered as observed`);
    }
  }
});

// FIX B — coherent multi-citation semantics.
test("a single fully-supporting citation lets the claim be 'observed' (yes + unclear)", () => {
  assert.equal(isFullySupported([cit(true, "yes"), cit(true, "unclear")]), true);
  assert.equal(reconcileConfidence("observed", [cit(true, "yes"), cit(true, "unclear")]), "observed");
});

test("no fully-supporting citation: any 'unclear' caps at 'inferred' (unclear + unclear)", () => {
  assert.equal(isFullySupported([cit(true, "unclear"), cit(true, "unclear")]), false);
  assert.equal(reconcileConfidence("observed", [cit(true, "unclear"), cit(true, "unclear")]), "inferred");
});

test("'yes' + 'no' is still fully supported (the 'yes' citation backs the whole claim)", () => {
  assert.equal(reconcileConfidence("observed", [cit(true, "yes"), cit(true, "no")]), "observed");
});

test("suppressRedundantSpans clears weak-citation spans only when fully supported", () => {
  const fully = [cit(true, "yes"), cit(true, "unclear", "published")];
  suppressRedundantSpans(fully);
  assert.equal(fully[1]!.support!.unsupported_span, null, "redundant span should be cleared");

  const notFully = [cit(true, "unclear", "published"), cit(true, "unclear", "capped")];
  suppressRedundantSpans(notFully);
  assert.equal(notFully[0]!.support!.unsupported_span, "published", "real gap should be kept");
});
