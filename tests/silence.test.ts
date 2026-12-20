import { test } from "node:test";
import assert from "node:assert/strict";

// Human-like silence handling (author 2026-10-30): 30s on-screen nudge → 90s soft spoken check-in →
// 2 min closing line + mic off. Each step happens once per silence; speech resets the phase.

test("silence steps: remind at 30s, check in at 90s, close at 2 min — in order, once each", async () => {
  const { silenceStep, pickLine }: any = await import("../src/web/" + "silence.js");
  assert.equal(silenceStep(10_000, 0), null);
  assert.equal(silenceStep(30_000, 0), "remind");
  assert.equal(silenceStep(60_000, 1), null, "reminded already");
  assert.equal(silenceStep(90_000, 1), "checkin");
  assert.equal(silenceStep(100_000, 2), null, "checked in already");
  assert.equal(silenceStep(120_000, 2), "close");
  assert.equal(silenceStep(130_000, 1), "checkin", "never close without checking in first");
  assert.equal(silenceStep(95_000, 0), "checkin", "a missed remind doesn't block the check-in");
  const lines = { checkin: [{ file: "a.mp3", text: "a" }, { file: "b.mp3", text: "b" }] };
  assert.equal(pickLine(lines, "checkin", () => 0.99).file, "b.mp3");
  assert.equal(pickLine(lines, "nope"), null);
});
