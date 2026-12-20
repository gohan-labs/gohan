import { test } from "node:test";
import assert from "node:assert/strict";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { SignpostSchema, ClaimsSchema } from "../src/core/grounder";

// Offline guard for the structured-output path: the real grounding schemas must
// convert to an Anthropic output format without throwing (catches zod-v4 / SDK
// incompatibilities before a live API call, which needs a key we may not have).

test("SignpostSchema converts to a structured-output format", () => {
  const fmt = zodOutputFormat(SignpostSchema) as any;
  assert.ok(fmt && typeof fmt === "object");
  assert.equal(fmt.type, "json_schema");
  assert.doesNotThrow(() => JSON.stringify(fmt));
});

test("ClaimsSchema converts to a structured-output format", () => {
  const fmt = zodOutputFormat(ClaimsSchema) as any;
  assert.ok(fmt && typeof fmt === "object");
  assert.equal(fmt.type, "json_schema");
  const json = JSON.stringify(fmt);
  // The nested claim/citation shape should be present in the emitted schema.
  assert.match(json, /citations/);
  assert.match(json, /confidence/);
});

test("ClaimsSchema validates a well-formed model output", () => {
  const sample = {
    claims: [
      {
        text: "The API is a FastAPI app assembled in app/main.py.",
        kind: "structural",
        confidence: "observed",
        citations: [{ file: "app/main.py", line: 3, line_end: null }],
      },
    ],
  };
  const parsed = ClaimsSchema.parse(sample);
  assert.equal(parsed.claims[0]!.citations[0]!.file, "app/main.py");
});
