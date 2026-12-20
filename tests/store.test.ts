import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonStore } from "../src/core/store";
import type { Citation, GroundedClaim, GroundingManifest, SignpostMap, TopicGrounding } from "../src/core/types";

// FIX A — re-grounding must REPLACE, not append. Validate purgeTopic removes the
// prior topic grounding, its claims, and its manifest, leaving only fresh records.

let dir: string;
let store: JsonStore;
const PID = "proj-test";

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-store-"));
  store = new JsonStore(dir);
});
after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function claim(id: string, topicId: string, withMC: boolean): GroundedClaim {
  return {
    id,
    project_id: PID,
    topic_id: topicId,
    text: "t",
    kind: "structural",
    confidence: "observed",
    ...(withMC ? { model_confidence: "observed" as const } : ({} as any)),
    citations: [],
    user_status: "unconfirmed",
    user_correction: null,
    created_at: "2026-06-08T00:00:00Z",
  } as GroundedClaim;
}

test("purgeTopic removes prior topic grounding, its claims, and its manifest", async () => {
  const man: GroundingManifest = {
    id: "man_old",
    project_id: PID,
    scope: "topic",
    repo_commit: "abc",
    topic: "product-overview",
    files_read: [],
    files_skipped: [],
    claims_produced: [],
    no_evidence_topics: [],
    created_at: "2026-06-08T00:00:00Z",
  };
  const tg: TopicGrounding = {
    id: "tpc_old",
    project_id: PID,
    topic: "product-overview",
    claim_ids: ["c1", "c2"],
    manifest_id: "man_old",
    built_at: "2026-06-08T00:00:00Z",
  };
  await store.saveManifest(man);
  await store.saveTopic(tg);
  await store.saveClaim(claim("c1", "tpc_old", false)); // stale (no model_confidence)
  await store.saveClaim(claim("c2", "tpc_old", false));
  await store.saveClaim(claim("keep", "tpc_other", true)); // different topic — must survive

  await store.purgeTopic(PID, "product-overview");

  const claims = await store.listClaims(PID);
  assert.deepEqual(claims.map((c) => c.id).sort(), ["keep"]);
  assert.equal(await store.getTopic(PID, "tpc_old"), null);
  assert.equal(await store.getManifest(PID, "man_old"), null);
});

test("after purge + fresh write, only freshly reconciled claims remain (zero missing model_confidence)", async () => {
  await store.purgeTopic(PID, "product-overview");
  const tg: TopicGrounding = {
    id: "tpc_new",
    project_id: PID,
    topic: "product-overview",
    claim_ids: ["f1"],
    manifest_id: "man_new",
    built_at: "2026-06-08T01:00:00Z",
  };
  await store.saveTopic(tg);
  await store.saveClaim(claim("f1", "tpc_new", true));

  const claims = (await store.listClaims(PID)).filter((c) => c.topic_id === "tpc_new" || c.id === "f1");
  assert.ok(claims.every((c) => c.model_confidence), "no stale claims after reground");
});

test("assembleBrief QUARANTINES violating claims (withheld, not displayed)", async () => {
  const BP = "proj-brief";
  const signpost: SignpostMap = {
    id: "sgp1",
    project_id: BP,
    repo_commit: "abc",
    system_map: "map",
    high_signal_files: [],
    candidate_topics: ["product-overview"],
    product_summary: "Tidewell is a thing",
    target_users: ["builders"],
    core_workflows: ["a"],
    built_at: "2026-06-08T00:00:00Z",
    manifest_id: "m1",
  };
  await store.saveSignpost(signpost);
  const yes: Citation = {
    file: "app/main.py", line: 49, lines: null, resolves: true, resolveNote: "",
    excerpt: "app = FastAPI(...)", support: { supports: "yes", reason: "", unsupported_span: null, model: "m" },
  };
  // Good claim: observed + fully supported.
  await store.saveClaim({ ...claim("good", "tpcB", true), project_id: BP, confidence: "observed", citations: [yes] });
  // Stale claim: missing model_confidence → must be withheld.
  await store.saveClaim({ ...claim("stale", "tpcB", false), project_id: BP, citations: [yes] });

  const brief = await store.assembleBrief(BP);
  assert.ok(brief);
  assert.deepEqual(brief!.claims.map((c) => c.id), ["good"]);
  assert.equal(brief!.withheld.length, 1);
  assert.equal(brief!.withheld[0]!.claim.id, "stale");
  assert.match(brief!.withheld[0]!.reasons.join(" "), /model_confidence/);
});

test("purgeFullIngestManifests drops only full-ingest manifests", async () => {
  await store.saveManifest({
    id: "man_full",
    project_id: PID,
    scope: "full-ingest",
    repo_commit: "abc",
    topic: null,
    files_read: [],
    files_skipped: [],
    claims_produced: [],
    no_evidence_topics: [],
    created_at: "2026-06-08T00:00:00Z",
  });
  await store.purgeFullIngestManifests(PID);
  const manifests = await store.listManifests(PID);
  assert.ok(!manifests.some((m) => m.scope === "full-ingest"));
});
