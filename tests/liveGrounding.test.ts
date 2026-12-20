import { test } from "node:test";
import assert from "node:assert/strict";
import { isStale, compareTopics, preserveUserVerification } from "../src/core/liveGrounding";
import type { GroundedClaim } from "../src/core/types";

function claim(id: string, text: string, over: Partial<GroundedClaim> = {}): GroundedClaim {
  return {
    id, project_id: "p", topic_id: "t", text, kind: "structural", confidence: "observed",
    model_confidence: "observed", citations: [], user_status: "unconfirmed", user_correction: null,
    created_at: "2026-01-01", ...over,
  };
}

test("isStale: only a real, differing commit is stale", () => {
  assert.equal(isStale("abc", "def"), true);
  assert.equal(isStale("abc", "abc"), false);
  assert.equal(isStale("abc", null), false, "unknown current commit ⇒ not stale (don't churn)");
  assert.equal(isStale(null, "def"), true);
});

test("compareTopics: surfaces added and removed practiceable topics", () => {
  const { added, removed } = compareTopics(
    ["product-overview", "story-pipeline"],
    ["product-overview", "story-pipeline", "auth-flow"],
  );
  assert.deepEqual(added, ["auth-flow"]);
  assert.deepEqual(removed, []);
});

test("preserveUserVerification: a re-grounded claim inherits a confirmation from its old twin", () => {
  const oldClaims = [claim("old1", "Storage is Postgres with pgvector for embeddings", { user_status: "confirmed" })];
  const newClaims = [
    claim("new1", "Storage uses Postgres with pgvector for embeddings"), // high overlap → inherit
    claim("new2", "Celery and Redis run async background jobs"),         // unrelated → stays unconfirmed
  ];
  const out = preserveUserVerification(oldClaims, newClaims);
  assert.equal(out[0]!.user_status, "confirmed", "the re-grounded twin keeps the confirmation");
  assert.equal(out[1]!.user_status, "unconfirmed", "an unrelated claim is NOT mis-attributed");
});

test("preserveUserVerification: a correction carries via its corrected text, not the wrong original", () => {
  const oldClaims = [claim("old1", "Storage is MongoDB", { user_status: "corrected", user_correction: "Storage is PostgreSQL with pgvector for embeddings" })];
  const newClaims = [claim("new1", "Storage is PostgreSQL with pgvector for embeddings")];
  const out = preserveUserVerification(oldClaims, newClaims);
  assert.equal(out[0]!.user_status, "corrected");
  assert.equal(out[0]!.user_correction, "Storage is PostgreSQL with pgvector for embeddings");
});

test("preserveUserVerification: nothing vouched ⇒ claims unchanged; an already-set new claim is left alone", () => {
  const newClaims = [claim("n", "anything")];
  assert.equal(preserveUserVerification([claim("o", "x")], newClaims)[0]!.user_status, "unconfirmed");
  const already = [claim("n", "Storage is Postgres", { user_status: "confirmed" })];
  const out = preserveUserVerification([claim("o", "Storage is Postgres", { user_status: "corrected", user_correction: "Storage is Postgres" })], already);
  assert.equal(out[0]!.user_status, "confirmed", "don't overwrite a status already on the new claim");
});
