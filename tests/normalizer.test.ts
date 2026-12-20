import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTranscript } from "../src/core/normalizer";
import { ungroundedInfraTerms, buildEvidenceCorpus } from "../src/core/groundingGuard";
import type { Citation, GroundedClaim, ProjectGlossary } from "../src/core/types";

const glossary: ProjectGlossary = {
  project_id: "p",
  built_at: "",
  terms: [
    { canonical: "Celery", aliases: ["salary", "sellery"], category: "library", sourceRefs: [] },
    { canonical: "FastAPI", aliases: ["fast api", "fast-api"], category: "framework", sourceRefs: [] },
    { canonical: "pgvector", aliases: ["pg vector"], category: "library", sourceRefs: [] },
    { canonical: "PostgreSQL", aliases: ["postgres"], category: "database", sourceRefs: [] },
  ],
};

test("normalizes high-confidence STT misrecognitions to canonical terms", () => {
  const { normalized, corrections } = normalizeTranscript(
    "it runs on fast api and uses salary for the async jobs and pg vector for embeddings",
    glossary,
  );
  assert.match(normalized, /FastAPI/);
  assert.match(normalized, /Celery/);
  assert.match(normalized, /pgvector/);
  assert.ok(corrections.some((c) => c.raw === "salary" && c.normalized === "Celery"));
  assert.ok(corrections.every((c) => c.reason === "project_glossary"));
});

test("PRESERVES vague phrases — they are stall signals, not errors", () => {
  const input = "it saves stuff in some kind of database thing and I don't know the async part";
  const { normalized, corrections } = normalizeTranscript(input, glossary);
  assert.equal(normalized, input, "vague phrasing must be left untouched");
  assert.equal(corrections.length, 0);
});

test("does not rewrite MEANING — only matched terms change", () => {
  const input = "the API sends events to the client over one connection";
  const { normalized } = normalizeTranscript(input, glossary);
  assert.equal(normalized, input); // must NOT become "SSE" or invent a term
});

// Confidently-wrong (user) detection.
function claim(text: string, excerpt: string): GroundedClaim {
  const cit: Citation = { file: "CLAUDE.md", line: 45, lines: null, resolves: true, resolveNote: "", excerpt, support: null };
  return {
    id: "c", project_id: "p", topic_id: "t", text, kind: "structural", confidence: "observed",
    model_confidence: "observed", citations: [cit], user_status: "unconfirmed", user_correction: null,
    created_at: "2026-06-08T00:00:00Z",
  };
}
const corpus = buildEvidenceCorpus([
  claim("Storage is PostgreSQL with pgvector; async via Celery and Redis.", "Postgres pgvector Celery Redis"),
]);

test("flags a confident falsehood (MongoDB / Kafka) not in the grounded code", () => {
  assert.deepEqual(ungroundedInfraTerms("it stores everything in MongoDB", corpus, glossary), ["MongoDB"]);
  assert.ok(ungroundedInfraTerms("we pipe events through Kafka", corpus, glossary).includes("Kafka"));
});

test("does NOT flag the technologies Tidewell actually uses", () => {
  assert.deepEqual(ungroundedInfraTerms("it uses Postgres and Celery and Redis", corpus, glossary), []);
});
