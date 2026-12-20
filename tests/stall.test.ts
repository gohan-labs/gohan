import { test } from "node:test";
import assert from "node:assert/strict";
import { detectStall, detectGiveUp } from "../src/core/stall";

// Stall DETECTION heuristics (classification is an LLM call, exercised live).

test("self-flag is always a stall", () => {
  assert.equal(detectStall("whatever", true).stalled, true);
});

test("a very short / trailed-off answer is a stall", () => {
  assert.equal(detectStall("um, the database").stalled, true);
});

test("uncertainty / filler markers are a stall", () => {
  assert.equal(detectStall("it saves stuff and there's a queue thing, I don't really know how the async part works").stalled, true);
  assert.equal(detectStall("it's some kind of vector database thing for the embeddings").stalled, true);
});

test("a confident, specific answer is NOT a stall", () => {
  const r = detectStall(
    "It uses Postgres with pgvector for storage and embeddings, and Celery with Redis runs the async jobs like story composition.",
  );
  assert.equal(r.stalled, false);
});

test("detectGiveUp catches typical freeze phrasings", () => {
  // How a learner who freezes mid-answer tends to put it.
  assert.equal(detectGiveUp("It's hard for me, I don't know how to say as an engineer"), true);
  assert.equal(detectGiveUp("I don't know how to say that"), true);
  // Other explicit give-ups.
  for (const t of ["I can't", "I cannot explain it", "no idea", "I have no idea", "I'm stuck", "this is too hard", "I give up", "it's hard for me"]) {
    assert.equal(detectGiveUp(t), true, `should flag give-up: "${t}"`);
  }
});

test("detectGiveUp does NOT fire on a confident answer (no false freeze)", () => {
  assert.equal(detectGiveUp("It uses Postgres with pgvector and Celery for async jobs"), false);
  assert.equal(detectGiveUp("Tidewell Core is a FastAPI backend that turns chats into memories"), false);
  // A genuinely hard problem described confidently is not a give-up.
  assert.equal(detectGiveUp("The hardest part is keeping the embeddings fresh, which we handle with a worker"), false);
});
