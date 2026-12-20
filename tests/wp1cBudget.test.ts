import { test } from "node:test";
import assert from "node:assert/strict";
import { ExperimentBudget } from "../src/core/wp1cBudget";

test("reserves full possible output, settles all cache categories and refuses over-cap requests before sending", () => {
  const b = new ExperimentBudget(1);
  const r = b.reserve("claude-opus-5-5", 1000, 16000);
  assert.ok(r.reserveUsd > 0.32);
  assert.throws(() => b.reserve("claude-opus-5-5", 100000, 16000), /cap reached/);
  assert.equal(b.requests, 1);
  assert.equal(r.settle({ input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 }), 0.00226);
  assert.equal(b.uncertainUsd, 0);
  assert.throws(() => r.settle({ input_tokens: 0, output_tokens: 0 }), /already settled/);
});
test("unknown charges retain reservations; invalid or underestimated usage stops further requests", () => {
  const b = new ExperimentBudget(0.5);
  const r = b.reserve("claude-opus-5-5", 1, 16000);
  assert.throws(() => b.reserve("claude-opus-5-5", 1, 16000), /cap reached/);
  assert.equal(b.uncertainUsd, r.reserveUsd);
  const other = new ExperimentBudget(1);
  const reservation = other.reserve("claude-sonnet-5-5", 1, 1);
  assert.throws(() => reservation.settle({ input_tokens: 1, output_tokens: 10000 }), /exceeded/);
  assert.equal(other.halted, true);
  assert.throws(() => other.reserve("claude-sonnet-5-5", 1, 1), /halted/);
  const invalid = new ExperimentBudget(1);
  const hold = invalid.reserve("claude-opus-5-5", 100, 100);
  assert.throws(() => hold.settle({ input_tokens: NaN, output_tokens: 0 }), /invalid provider usage/);
  assert.equal(invalid.uncertainUsd, hold.reserveUsd);
  assert.equal(invalid.halted, true);
  assert.throws(() => new ExperimentBudget(4), /cap/);
  assert.throws(() => new ExperimentBudget(NaN), /cap/);
});

test("followup experiments inherit settled spend instead of resetting their budget", () => {
  const b = new ExperimentBudget(1, 0.9);
  assert.equal(b.committedUsd, 0.9);
  assert.throws(() => b.reserve("claude-opus-5-5", 1000, 16000), /cap reached/);
  assert.equal(b.requests, 0);
  assert.throws(() => new ExperimentBudget(1, NaN), /prior spend/);
  assert.throws(() => new ExperimentBudget(1, 1.01), /prior spend/);
  assert.throws(() => new ExperimentBudget(1, -0.01), /prior spend/);
});
