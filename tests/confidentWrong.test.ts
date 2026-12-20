import { test } from "node:test";
import assert from "node:assert/strict";
import { isHedged } from "../src/core/stall";
import { correctionFactFor, buildEvidenceCorpus } from "../src/core/groundingGuard";
import { SessionEngine } from "../src/core/sessionEngine";
import type { ModelClient } from "../src/core/modelClient";
import type { Citation, GroundedClaim, ProjectGlossary, SessionPlan, SpeakingUnit } from "../src/core/types";

test("isHedged distinguishes honest uncertainty from confident assertion", () => {
  assert.equal(isHedged("I think maybe it uses MongoDB?"), true);
  assert.equal(isHedged("not totally sure but probably Postgres"), true);
  assert.equal(isHedged("it stores everything in MongoDB"), false);
});

const corpus = buildEvidenceCorpus([
  { id: "c", project_id: "p", topic_id: "t", text: "Storage is PostgreSQL with pgvector; async via Celery and Redis.", kind: "structural", confidence: "observed", model_confidence: "observed", citations: [], user_status: "unconfirmed", user_correction: null, created_at: "" } as GroundedClaim,
]);

test("correctionFactFor names the ACTUAL fact for the specific wrong term", () => {
  assert.equal(correctionFactFor(["MongoDB"], corpus), "PostgreSQL with pgvector");
  assert.equal(correctionFactFor(["Kafka"], corpus), "Celery with Redis");
});

// ---- Engine routing: confident vs hedged, LLM-free ----
const stub: ModelClient = {
  async extract() {
    throw new Error("LLM must NOT be called on the wrong-fact path");
  },
  modelFor: () => "stub",
};

function fixtures() {
  const cit: Citation = { file: "CLAUDE.md", line: 45, lines: null, resolves: true, resolveNote: "", excerpt: "PostgreSQL pgvector Celery Redis", support: null };
  const focus: GroundedClaim[] = [
    { id: "c1", project_id: "p", topic_id: "t", text: "Storage is PostgreSQL with pgvector; async via Celery and Redis.", kind: "structural", confidence: "observed", model_confidence: "observed", citations: [cit], user_status: "unconfirmed", user_correction: null, created_at: "" },
  ];
  const glossary: ProjectGlossary = { project_id: "p", built_at: "", terms: [{ canonical: "Celery", aliases: [], category: "library", sourceRefs: [] }] };
  const unit: SpeakingUnit = { id: "u", project_id: "p", topic: "product-overview", learning_goal: "g", grounded_claims: ["c1"], spoken_versions: { simple: "", natural: "", pm: "", engineer: "Postgres + Celery." }, vocabulary: [], built_at: "" };
  const plan: SessionPlan = {
    id: "pl", project_id: "p", unit_id: "u", focus_claim_ids: ["c1"], est_minutes: 10,
    materials: [{ claim_id: "c1", concept_explanation: "It stores data and runs async jobs.", source_refs: [], shadow_phrase: "It uses Postgres and Celery.", vocabulary: [], language_frames: [], frame: "", anticipated_adversarial: [] }],
    target_explanation: "", built_at: "",
  };
  return { focus, glossary, unit, plan };
}

test("CONFIDENT wrong fact → firm correction with the real terms (no LLM)", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back here now"); // listen_shadow -> advance to own_words
  const r = await engine.respond("it stores everything in MongoDB");
  const text = r.agent.join(" ");
  assert.match(text, /didn't find MongoDB/);
  assert.match(text, /let's not claim that/);
  assert.match(text, /PostgreSQL with pgvector/);
});

test("HEDGED wrong guess → gentle teach, no scolding (no LLM)", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back here now");
  const r = await engine.respond("um, I think maybe it uses MongoDB?");
  const text = r.agent.join(" ");
  assert.match(text, /Good instinct/);
  assert.match(text, /PostgreSQL with pgvector/);
  assert.doesNotMatch(text, /let's not claim that/);
});
