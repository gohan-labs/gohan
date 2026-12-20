import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildEvidenceCorpus,
  ungroundedTerms,
  assertSpokenVersionsGrounded,
  filterAdversarials,
} from "../src/core/groundingGuard";
import type { Citation, GroundedClaim, PracticeStepMaterial, ProjectGlossary, SpeakingUnit } from "../src/core/types";

// Build-time grounding guard (metric #6). A spoken_version / adversarial may not
// assert a technical term that wasn't in the fed evidence.

const glossary: ProjectGlossary = {
  project_id: "p",
  built_at: "",
  terms: [
    { canonical: "pgvector", aliases: ["pg vector"], category: "library", sourceRefs: [] },
    { canonical: "Celery", aliases: ["salary"], category: "library", sourceRefs: [] },
    { canonical: "PostgreSQL", aliases: ["postgres"], category: "database", sourceRefs: [] },
  ],
};

function claim(text: string, excerpt: string): GroundedClaim {
  const cit: Citation = { file: "CLAUDE.md", line: 45, lines: null, resolves: true, resolveNote: "", excerpt, support: null };
  return {
    id: "c1", project_id: "p", topic_id: "t", text, kind: "structural",
    confidence: "observed", model_confidence: "observed", citations: [cit],
    user_status: "unconfirmed", user_correction: null, created_at: "2026-06-08T00:00:00Z",
  };
}

const focus = [
  claim(
    "Storage is PostgreSQL with pgvector; async work runs on Celery and Redis.",
    "ThemeStoryState.member_thread_ids ... blocks_json.moments[] ... Redis broker ... frozen chapters",
  ),
];
const corpus = buildEvidenceCorpus(focus);

test("flags an invented infra term not in the evidence", () => {
  const bad = ungroundedTerms("We also stream everything through Kafka and Kubernetes.", corpus, glossary);
  assert.ok(bad.includes("Kafka"));
  assert.ok(bad.includes("Kubernetes"));
});

test("passes grounded glossary + excerpt terms", () => {
  const bad = ungroundedTerms(
    "Storage is Postgres with pgvector; Celery runs async; ThemeStoryState.member_thread_ids tracks cards.",
    corpus,
    glossary,
  );
  assert.deepEqual(bad, []);
});

test("assertSpokenVersionsGrounded throws on an ungrounded term", () => {
  const unit: SpeakingUnit = {
    id: "u", project_id: "p", topic: "product-overview", learning_goal: "g", grounded_claims: ["c1"],
    spoken_versions: { simple: "It stores data.", natural: "Postgres with pgvector.", pm: "Saves your stuff.", engineer: "We shard writes through Kafka." },
    vocabulary: [], built_at: "",
  };
  assert.throws(() => assertSpokenVersionsGrounded(unit, corpus, glossary), /Kafka/);
});

test("assertSpokenVersionsGrounded passes a fully grounded unit", () => {
  const unit: SpeakingUnit = {
    id: "u", project_id: "p", topic: "product-overview", learning_goal: "g", grounded_claims: ["c1"],
    spoken_versions: { simple: "It stores your data.", natural: "Storage is Postgres with pgvector.", pm: "Keeps your memories.", engineer: "Celery runs the async jobs." },
    vocabulary: [], built_at: "",
  };
  assert.doesNotThrow(() => assertSpokenVersionsGrounded(unit, corpus, glossary));
});

test("filterAdversarials drops a question asserting an ungrounded term", () => {
  const materials: PracticeStepMaterial[] = [
    {
      claim_id: "c1", concept_explanation: "", source_refs: [], shadow_phrase: "", vocabulary: [],
      language_frames: [], frame: "",
      anticipated_adversarial: [
        { question: "Why pgvector instead of a separate vector database?", answer_hint: "", cite: "CLAUDE.md:45" },
        { question: "Why did you choose Kafka for the event bus?", answer_hint: "", cite: "x" },
      ],
    },
  ];
  const { materials: kept, dropped } = filterAdversarials(materials, corpus, glossary);
  assert.equal(kept[0]!.anticipated_adversarial.length, 1);
  assert.equal(kept[0]!.anticipated_adversarial[0]!.question, "Why pgvector instead of a separate vector database?");
  assert.equal(dropped.length, 1);
  assert.ok(dropped[0]!.ungrounded.includes("Kafka"));
});
