import { test } from "node:test";
import assert from "node:assert/strict";
import { timingByModel, UsageMeter, type TurnUsage } from "../src/core/usage";

function line(model: string | undefined, ms: number, outcome: TurnUsage["outcome"] = "ok"): TurnUsage {
  const l = new UsageMeter().line(1, outcome, new Date("2026-11-04T10:00:00Z"), model);
  l.timing = { routeMs: ms, queueMs: 0, buildMs: 0, attempts: [{ ms, inTotal: 1, out: 1, outcome: "end_turn" }], tools: [], afterMs: 0, remainderMs: 0 };
  return l;
}
test("model comparison keeps legacy records unattributed and separates configured models", () => {
  const groups = timingByModel([line(undefined, 9000), line("baseline", 6000), line("candidate", 3000), line("baseline", 8000)]);
  assert.equal(groups.find((g) => g.model === null)?.turns, 1);
  assert.equal(groups.find((g) => g.model === "baseline")?.turns, 2);
  assert.equal(groups.find((g) => g.model === "candidate")?.timing.route.median, 3000);
});
test("fast failures, timeouts and stops never improve the successful-latency statistics", () => {
  const [g] = timingByModel([line("candidate", 100, "failed"), line("candidate", 200, "timeout"), line("candidate", 300, "stopped"), line("candidate", 10000)]);
  assert.equal(g!.turns, 4); assert.equal(g!.ok, 1); assert.equal(g!.failed, 1); assert.equal(g!.timeout, 1); assert.equal(g!.stopped, 1);
  assert.equal(g!.timing.turns, 1); assert.equal(g!.timing.route.median, 10000);
});
test("successful records without timings remain counted but do not invent latency", () => {
  const l = line("baseline", 9000); delete l.timing;
  const [g] = timingByModel([l]); assert.equal(g!.ok, 1); assert.equal(g!.timing.turns, 0);
  assert.deepEqual(timingByModel([]), []);
});
