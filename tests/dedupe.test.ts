import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeClaims } from "../src/core/dedupe";
import type { Citation, Confidence, GroundedClaim } from "../src/core/types";

// FIX C — collapse near-duplicate claims, keep the strongest, cap the set.

let n = 0;
function cite(file: string, line: number): Citation {
  return { file, line, lines: null, resolves: true, resolveNote: "", excerpt: "x", support: null };
}
function claim(text: string, opts: { conf?: Confidence; cites?: Citation[] } = {}): GroundedClaim {
  return {
    id: `clm_${n++}`,
    project_id: "p",
    topic_id: "t",
    text,
    kind: "product",
    confidence: opts.conf ?? "observed",
    model_confidence: opts.conf ?? "observed",
    citations: opts.cites ?? [cite("app/main.py", 1)],
    user_status: "unconfirmed",
    user_correction: null,
    created_at: `2026-06-08T00:00:0${n}Z`,
  };
}

test("collapses near-identical claims (high text overlap)", () => {
  const kept = dedupeClaims(
    [
      claim("Fernwick is vendor-agnostic and supports multiple valve controllers like Rainbird and Hunter"),
      claim("Fernwick is vendor agnostic, supporting multiple valve controllers such as Rainbird and Hunter"),
    ],
    12,
  );
  assert.equal(kept.length, 1);
});

test("keeps distinct claims about different facts", () => {
  const kept = dedupeClaims(
    [
      claim("The backend is a Phoenix application exposing REST endpoints under /api"),
      claim("Persistence uses SQLite via Ecto schemas"),
      claim("Background work runs through Oban workers backed by MQTT"),
    ],
    12,
  );
  assert.equal(kept.length, 3);
});

test("collapses same-fact claims that share a citation and overlap moderately", () => {
  const c = [cite("app/main.py", 49)];
  const kept = dedupeClaims(
    [
      claim("The Phoenix app is created with a title and version in the main module", { cites: c }),
      claim("The main module builds the Phoenix app instance with version metadata", { cites: c }),
    ],
    12,
  );
  assert.equal(kept.length, 1);
});

test("keeps the higher-confidence representative when collapsing", () => {
  const kept = dedupeClaims(
    [
      claim("Fernwick shares watering plans with neighbouring gardeners and supports sharing links", { conf: "uncertain" }),
      claim("Fernwick shares watering plans with neighbouring gardeners, with shareable links", { conf: "observed" }),
    ],
    12,
  );
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.confidence, "observed");
});

test("caps the set to the requested maximum", () => {
  // Genuinely distinct claims (unique content tokens, no overlap) so none are
  // collapsed — only the cap should reduce the count.
  const many = Array.from({ length: 20 }, (_, i) =>
    claim(`alpha${i} bravo${i} charlie${i} delta${i} echo${i}`, { cites: [cite(`app/f${i}.py`, i + 1)] }),
  );
  const kept = dedupeClaims(many, 12);
  assert.equal(kept.length, 12);
});
