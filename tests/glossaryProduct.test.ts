import { test, after } from "node:test";
import assert from "node:assert/strict";
import { buildGlossary, TECH_DICTIONARY } from "../src/core/glossary";
import { normalizeTranscript } from "../src/core/normalizer";
import { sttPromptFromGlossary } from "../src/core/sttProvider";
import type { GroundedClaim } from "../src/core/types";

// A product name that STT mangles ("nimble deck"/"nimbusdeck"). The glossary fixes
// those mis-hearings and the STT prompt emphasizes the product name. The product
// term here is fictional and registered only for this test file.

const FICTIONAL_PRODUCT = {
  canonical: "Nimbus Deck",
  category: "concept" as const,
  product: true,
  aliases: ["nimble deck", "limbus deck", "nimbusdeck", "nimbledeck"],
  surface: ["nimbus deck"],
};
TECH_DICTIONARY.unshift(FICTIONAL_PRODUCT);
after(() => {
  const i = TECH_DICTIONARY.indexOf(FICTIONAL_PRODUCT);
  if (i >= 0) TECH_DICTIONARY.splice(i, 1);
});

function claim(text: string): GroundedClaim {
  return {
    id: "c", project_id: "p", topic_id: "t", text, kind: "product", confidence: "observed",
    model_confidence: "observed",
    citations: [{ file: "CLAUDE.md", line: 45, lines: null, resolves: true, resolveNote: "", excerpt: "", support: null }],
    user_status: "unconfirmed", user_correction: null, created_at: "",
  };
}

const glossary = buildGlossary("p", [claim("Nimbus Deck is a FastAPI backend with Celery and Redis.")], "");

test("glossary includes the product term with misrecognition aliases", () => {
  const t = glossary.terms.find((x) => x.canonical === "Nimbus Deck");
  assert.ok(t, "Nimbus Deck term should be present");
  assert.equal(t!.product, true);
  for (const alias of ["nimble deck", "limbus deck", "nimbusdeck"]) assert.ok(t!.aliases.includes(alias));
});

test("normalizer fixes mis-heard product name to its canonical form", () => {
  const { normalized } = normalizeTranscript("nimble deck is a fast api backend", glossary);
  assert.match(normalized, /Nimbus Deck/);
  assert.doesNotMatch(normalized, /nimble deck/i);
  assert.match(normalized, /FastAPI/);
});

test("W2: glossary cleans real-world STT mangles (glued product name / big victory / post grid)", () => {
  // Mis-hearings of this shape can pollute "Your best take".
  const g = buildGlossary("p", [claim("Nimbus Deck stores data in PostgreSQL with pgvector.")], "");
  const { normalized } = normalizeTranscript(
    "NimbleDeck runs on FastAPI with post grid plus big victory for storage",
    g,
  );
  assert.match(normalized, /Nimbus Deck/);
  assert.match(normalized, /PostgreSQL/);
  assert.match(normalized, /pgvector/);
  assert.doesNotMatch(normalized, /NimbleDeck|big victory|post grid/i);
});

test("STT bias prompt lists the product name first for spelling (no parrot-prone sentences)", () => {
  const p = sttPromptFromGlossary(glossary);
  assert.match(p, /Nimbus Deck/);
  assert.match(p, /Celery/); // still lists the other terms
  // Product term comes before the rest (emphasis without a description to echo).
  assert.ok(p.indexOf("Nimbus Deck") < p.indexOf("Celery"));
  assert.doesNotMatch(p, /product is named|transcribe.*exactly/i);
});
