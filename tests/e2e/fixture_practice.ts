// Speaking-practice fixture for ui_selftest.py: an invented project «Tidewell» (a meal-planning service) with one topic
// already grounded, so /practice lists a topic and 开始 opens a session from the cached unit + plan — no ingest, no model
// call. The "repo" is a plain folder (not git), so /api/freshness and /api/refresh see no commit and never re-ground.
// target_explanation is left empty on purpose: the combine step then shows the engine's own fallback starter.
// No real data. Usage: npx tsx tests/e2e/fixture_practice.ts <root>   → <root>/repo and <root>/data; prints REPO_PATH=…
import fs from "node:fs/promises";
import path from "node:path";
import { JsonStore } from "../../src/core/store";
import { LocalPathSource } from "../../src/core/localPathSource";
import type { GroundedClaim, ProjectGlossary, SessionPlan, SignpostMap, SpeakingUnit, TopicGrounding } from "../../src/core/types";

const root = process.argv[2];
if (!root) throw new Error("usage: fixture_practice.ts <root>");
const repo = path.resolve(root, "repo"), data = path.resolve(root, "data");
await fs.mkdir(repo, { recursive: true });
await fs.writeFile(path.join(repo, "README.md"), "# Tidewell\n\nTurns saved recipes into weekly meal plans and shopping lists.\n");
const pid = new LocalPathSource(repo).id();
const store = new JsonStore(data);
const at = "2026-11-02T10:00:00Z", topic = "product-overview";

const claims: GroundedClaim[] = [
  ["c1", "Tidewell is a Node.js service that turns saved recipes into weekly meal plans."],
  ["c2", "A small job queue builds the shopping list for each plan in the background."],
].map(([id, text]) => ({ id: id!, project_id: pid, topic_id: "t1", text: text!, kind: "structural" as const, confidence: "observed", model_confidence: "observed",
  citations: [{ file: "README.md", line: 3, lines: null, resolves: true, resolveNote: "ok", excerpt: "Turns saved recipes into weekly meal plans and shopping lists.", support: null }], user_status: "unconfirmed", user_correction: null, created_at: at }));
for (const c of claims) await store.saveClaim(c);
const signpost: SignpostMap = { id: "s1", project_id: pid, repo_commit: null, system_map: "README.md — what Tidewell does",
  high_signal_files: [{ path: "README.md", summary: "overview" }], candidate_topics: [topic], product_summary: "Weekly meal plans from saved recipes.",
  target_users: ["home cooks"], core_workflows: ["save a recipe", "plan a week"], built_at: at, manifest_id: "m1" };
await store.saveSignpost(signpost);
const grounding: TopicGrounding = { id: "t1", project_id: pid, topic, claim_ids: claims.map((c) => c.id), manifest_id: "m1", built_at: at };
await store.saveTopic(grounding);
const glossary: ProjectGlossary = { project_id: pid, built_at: at, terms: [] };
await store.saveGlossary(glossary);
const unit: SpeakingUnit = { id: "u1", project_id: pid, topic, learning_goal: "explain what Tidewell does", grounded_claims: claims.map((c) => c.id),
  spoken_versions: { simple: "", natural: "", pm: "", engineer: "" }, vocabulary: ["meal plan", "shopping list"], built_at: at };
await store.saveUnit(unit);
const plan: SessionPlan = { id: "pl1", project_id: pid, unit_id: "u1", focus_claim_ids: claims.map((c) => c.id), est_minutes: 10, built_at: at,
  target_explanation: "",
  materials: [
    { claim_id: "c1", concept_explanation: "It turns the recipes you saved into a plan for the week.", source_refs: ["README.md:3"],
      shadow_phrase: "Tidewell turns saved recipes into weekly meal plans.", vocabulary: ["saved recipes", "meal plans"],
      language_frames: ["It's a ___ that ___"], frame: "What → How → Value", anticipated_adversarial: [{ question: "Isn't that just a list of recipes?", answer_hint: "plans a week", cite: "README.md:3" }] },
    { claim_id: "c2", concept_explanation: "A background job writes the shopping list for each plan.", source_refs: ["README.md:3"],
      shadow_phrase: "A job queue builds the shopping list in the background.", vocabulary: ["job queue", "shopping list"],
      language_frames: ["When ___, it ___"], frame: "What → How → Value", anticipated_adversarial: [] },
  ] };
await store.saveSessionPlan(plan);
console.log(`REPO_PATH=${repo}`);
console.log(`SP_DATA_DIR=${data}`);
