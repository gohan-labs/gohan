import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmClaim, claimSpeakingText } from "../src/core/confirmClaim";
import { selectFocusClaims } from "../src/core/unitBuilder";
import type { Store } from "../src/core/store";
import type { GroundedClaim, SessionPlan, SpeakingUnit } from "../src/core/types";

function claim(id: string, over: Partial<GroundedClaim> = {}): GroundedClaim {
  return {
    id, project_id: "p", topic_id: "t", text: `claim ${id}`, kind: "structural",
    confidence: "observed", model_confidence: "observed", citations: [],
    user_status: "unconfirmed", user_correction: null, created_at: "2026-01-01",
    ...over,
  };
}
function unit(id: string, topic: string, grounded: string[]): SpeakingUnit {
  return { id, project_id: "p", topic, learning_goal: "", grounded_claims: grounded, spoken_versions: { simple: "", natural: "", pm: "", engineer: "" }, vocabulary: [], built_at: "" };
}
function plan(id: string, unitId: string): SessionPlan {
  return { id, project_id: "p", unit_id: unitId, focus_claim_ids: [], est_minutes: 10, materials: [], target_explanation: "", built_at: "" };
}

function fakeStore(claims: GroundedClaim[], units: SpeakingUnit[] = [], plans: SessionPlan[] = []): Store {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const us = [...units];
  const ps = [...plans];
  return {
    getClaim: async (_p: string, id: string) => byId.get(id) ?? null,
    saveClaim: async (c: GroundedClaim) => { byId.set(c.id, c); },
    listUnits: async () => us.slice(),
    listSessionPlans: async () => ps.slice(),
    deleteUnit: async (_p: string, topic: string) => { const i = us.findIndex((u) => u.topic === topic); if (i >= 0) us.splice(i, 1); },
    deleteSessionPlan: async (_p: string, id: string) => { const i = ps.findIndex((x) => x.id === id); if (i >= 0) ps.splice(i, 1); },
  } as unknown as Store;
}

test("confirm sets status confirmed and clears any correction", async () => {
  const store = fakeStore([claim("c1", { user_correction: "stale" })]);
  const out = await confirmClaim(store, "p", "c1", "confirmed");
  assert.equal(out.claim.user_status, "confirmed");
  assert.equal(out.claim.user_correction, null);
});

test("correct stores the builder's text and the coach TEACHES it", async () => {
  const store = fakeStore([claim("c1", { text: "uses MongoDB" })]);
  const out = await confirmClaim(store, "p", "c1", "corrected", "it uses PostgreSQL with pgvector");
  assert.equal(out.claim.user_status, "corrected");
  assert.equal(out.claim.user_correction, "it uses PostgreSQL with pgvector");
  assert.equal(claimSpeakingText(out.claim), "it uses PostgreSQL with pgvector", "corrected fact is taught, not the wrong original");
});

test("correcting a claim INVALIDATES the unit+plan built from it (so the fix gets re-taught)", async () => {
  const store = fakeStore(
    [claim("c1", { text: "uses MongoDB" })],
    [unit("u1", "product-overview", ["c1", "c2"]), unit("u2", "story-pipeline", ["c9"])],
    [plan("pl1", "u1"), plan("pl2", "u2")],
  );
  const res = await confirmClaim(store, "p", "c1", "corrected", "uses PostgreSQL with pgvector");
  assert.deepEqual(res.rebuiltTopics, ["product-overview"], "only the topic built from c1 is invalidated");
  const units = await store.listUnits("p");
  assert.deepEqual(units.map((u) => u.topic), ["story-pipeline"], "the stale unit is dropped, the unrelated one kept");
  const plans = await store.listSessionPlans("p");
  assert.deepEqual(plans.map((p) => p.id), ["pl2"], "the stale unit's plan is dropped too");
});

test("confirming (text unchanged) does NOT invalidate the unit", async () => {
  const store = fakeStore([claim("c1")], [unit("u1", "product-overview", ["c1"])], [plan("pl1", "u1")]);
  const res = await confirmClaim(store, "p", "c1", "confirmed");
  assert.deepEqual(res.rebuiltTopics, []);
  assert.equal((await store.listUnits("p")).length, 1, "confirm keeps the unit — nothing to re-teach");
});

test("a correction with no text is rejected; an unknown claim throws", async () => {
  const store = fakeStore([claim("c1")]);
  await assert.rejects(() => confirmClaim(store, "p", "c1", "corrected", "   "), /corrected text/);
  await assert.rejects(() => confirmClaim(store, "p", "nope", "confirmed"), /unknown claim/);
});

test("claimSpeakingText: confirmed keeps the original text, only corrected substitutes", () => {
  assert.equal(claimSpeakingText(claim("c1", { user_status: "confirmed", text: "orig" })), "orig");
  assert.equal(claimSpeakingText(claim("c1", { user_status: "corrected", user_correction: "fixed", text: "orig" })), "fixed");
});

test("focus selection PREFERS a vouched-for claim over an unconfirmed-uncertain one", () => {
  const confirmed = claim("good", { kind: "product", user_status: "confirmed", confidence: "inferred" });
  const risky = claim("risky", { kind: "product", user_status: "unconfirmed", confidence: "uncertain" });
  const filler = claim("filler", { kind: "structural" });
  const picked = selectFocusClaims([risky, confirmed, filler], [], 2);
  assert.ok(picked.some((c) => c.id === "good"), "the confirmed claim is selected");
  // The risky unconfirmed-uncertain product claim loses its slot to the confirmed one.
  assert.ok(!(picked.some((c) => c.id === "risky") && !picked.some((c) => c.id === "good")));
});

test("with NOTHING confirmed, focus selection is unchanged (still returns the count)", () => {
  const cs = [claim("a", { kind: "product" }), claim("b", { kind: "structural" }), claim("c")];
  assert.equal(selectFocusClaims(cs, [], 3).length, 3, "soft preference never drops claims");
});
