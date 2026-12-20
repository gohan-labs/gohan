import { z } from "zod/v4";
import type { ModelClient } from "./modelClient";
import type {
  GroundedClaim,
  PracticeStepMaterial,
  ProjectGlossary,
  SessionPlan,
  SpeakingUnit,
} from "./types";
import { newId, stableId } from "./ids";
import { search, windowsForHits } from "./retriever";
import { redact } from "./redaction";
import type { RepoSource } from "./repoSource";
import { assertSpokenVersionsGrounded, buildEvidenceCorpus, filterAdversarials, type DroppedAdversarial } from "./groundingGuard";
import { claimSpeakingText } from "./confirmClaim";

// SpeakingUnitBuilder (M1 step 1). DETERMINISTIC selection + TWO cached LLM passes
// (unit generation, session-plan generation). Live coaching reuses these; delivery
// of LISTEN/SHADOW/etc. is template-based (coachTemplates), not LLM.
//
// Grounded by default: both passes see ONLY the focus claims + their already-stored
// cited excerpts (no re-ingest). A TIGHT, capped lazy refresh is available if the
// engineer register / adversarial genuinely needs code the claims don't carry.

const CONF_RANK: Record<string, number> = { observed: 2, inferred: 1, uncertain: 0 };

/** Pick a small, coherent spine for a ~10-minute first session (point 4): ~3 claims. */
export function selectFocusClaims(claims: GroundedClaim[], glossaryTerms: string[], max = 3): GroundedClaim[] {
  // Prefer claims the builder has VOUCHED for, and steer away from the riskiest
  // unverified ones (unconfirmed + uncertain) — a soft nudge, never a filter, so the
  // count is unaffected when nothing has been confirmed yet (M2 W3 confirm/correct).
  const verifyBonus = (c: GroundedClaim) =>
    c.user_status === "confirmed" || c.user_status === "corrected" ? 3 : c.user_status === "unconfirmed" && c.confidence === "uncertain" ? -2 : 0;
  const quality = (c: GroundedClaim) =>
    (CONF_RANK[c.confidence] ?? 0) * 2 +
    (c.citations.some((x) => x.resolves && x.support?.supports === "yes") ? 1 : 0) +
    verifyBonus(c);
  const byQuality = [...claims].sort((a, b) => quality(b) - quality(a));
  const picked: GroundedClaim[] = [];
  const take = (c?: GroundedClaim) => {
    if (c && !picked.includes(c)) picked.push(c);
  };
  take(byQuality.find((c) => c.kind === "product")); // what it is
  take(byQuality.find((c) => c.kind === "structural")); // how it's organized
  // one more, preferring a claim that carries glossary terms (good engineer detail)
  const termRe = new RegExp(glossaryTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
  take(byQuality.find((c) => !picked.includes(c) && glossaryTerms.length > 0 && termRe.test(c.text)));
  for (const c of byQuality) {
    if (picked.length >= max) break;
    take(c);
  }
  return picked.slice(0, max).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function claimEvidence(claims: GroundedClaim[]): string {
  return claims
    .map((c) => {
      const cites = c.citations
        .filter((x) => x.resolves)
        .map((x) => `${x.file}:${x.line ?? ""}${x.lines ? `-${x.lines[1]}` : ""}`)
        .join(", ");
      const ex = c.citations
        .filter((x) => x.resolves && x.excerpt)
        .map((x) => `    [${x.file}:${x.line}]\n${(x.excerpt ?? "").split("\n").map((l) => "      " + l).join("\n")}`)
        .join("\n");
      return `CLAIM ${c.id} [${c.confidence}/${c.kind}] (cites: ${cites})\n  ${claimSpeakingText(c)}\n  evidence:\n${ex}`;
    })
    .join("\n\n");
}

// ---- Pass 1: SpeakingUnit (the whole-overview target in four registers) ----

const UnitSchema = z.object({
  learning_goal: z.string(),
  spoken_versions: z.object({
    simple: z.string(),
    natural: z.string(),
    pm: z.string(),
    engineer: z.string(),
  }),
  vocabulary: z.array(z.string()),
});

export async function buildSpeakingUnit(
  model: ModelClient,
  projectId: string,
  topic: string,
  focus: GroundedClaim[],
  glossary: ProjectGlossary,
  builtAt: string,
): Promise<SpeakingUnit> {
  const system =
    "You write what a founder should be able to SAY OUT LOUD about their own system, " +
    "in 30-60 seconds. Ground EVERYTHING strictly in the provided claims and code " +
    "excerpts — introduce NO new facts. Produce four registers of the SAME overview:\n" +
    "- simple: plain, non-technical, no jargon.\n" +
    "- natural: how you'd say it to a technical peer, conversational.\n" +
    "- pm: lead with the problem and the user value, not the stack.\n" +
    "- engineer: same idea plus ONE concrete technical detail you can defend from the excerpts.\n" +
    "learning_goal: one sentence naming what the user will be able to explain. " +
    "vocabulary: the handful of real technical terms that appear. Keep each register tight and speakable.";
  const user = `TOPIC: ${topic}\n\nGROUNDED CLAIMS (use ONLY these):\n\n${claimEvidence(focus)}`;
  const out = await model.extract("coach", { system, user, schema: UnitSchema, label: "speaking_unit", maxTokens: 4000 });
  const unit: SpeakingUnit = {
    // STABLE per (project, topic): a rebuild (confirm/correct, live re-ground) keeps the
    // same id so past sessions stay linked and the topic's history/journal survives.
    id: stableId("unit", `${projectId}:${topic}`),
    project_id: projectId,
    topic,
    learning_goal: out.learning_goal,
    grounded_claims: focus.map((c) => c.id),
    spoken_versions: out.spoken_versions,
    vocabulary: out.vocabulary,
    built_at: builtAt,
  };
  // Build-time grounding guard: a spoken_version with an ungrounded technical term
  // FAILS the build (does not ship). Evidence = exactly what was fed to the model.
  assertSpokenVersionsGrounded(unit, buildEvidenceCorpus(focus), glossary);
  return unit;
}

// ---- Pass 2: SessionPlan (per-claim teaching material, concept-first) ----

const PlanSchema = z.object({
  target_explanation: z.string(),
  materials: z.array(
    z.object({
      claim_id: z.string(),
      concept_explanation: z.string(),
      shadow_phrase: z.string(),
      vocabulary: z.array(z.string()),
      language_frames: z.array(z.string()),
      frame: z.string(),
      anticipated_adversarial: z.array(
        z.object({ question: z.string(), answer_hint: z.string(), cite: z.string() }),
      ),
    }),
  ),
});

export async function buildSessionPlan(
  model: ModelClient,
  unit: SpeakingUnit,
  focus: GroundedClaim[],
  glossary: ProjectGlossary,
  estMinutes: number,
  builtAt: string,
): Promise<{ plan: SessionPlan; droppedAdversarials: DroppedAdversarial[] }> {
  const system =
    "You prepare a coach's per-claim teaching material for a short speaking session. " +
    "CONCEPT-FIRST: concept_explanation must explain the idea in plain spoken English " +
    "(2-4 sentences), as a coach would say it — NOT a file walkthrough; the source is " +
    "expandable evidence, not the lead. shadow_phrase: one crisp sentence the user can " +
    "echo. frame: a short structure scaffold (e.g. 'Problem → System → User value'). " +
    "anticipated_adversarial: 1-2 skeptical-engineer questions ANSWERABLE from the cited " +
    "code, each with a short answer_hint and the file:line cite. A question must not assert " +
    "a technical term or fact that isn't in the provided evidence. language_frames: 1-2 " +
    "fill-in sentence frames (e.g. 'It's a ___ that ___') for when the user knows the idea " +
    "but not the English words. Ground everything in the provided claims/excerpts; introduce " +
    "no new facts. Use the exact claim_id values given. " +
    "target_explanation: the 30-60s overview the user is working toward (natural register).";
  const user =
    `UNIT GOAL: ${unit.learning_goal}\nNATURAL TARGET: ${unit.spoken_versions.natural}\n\n` +
    `FOCUS CLAIMS (produce one materials entry per claim_id, in this order):\n\n${claimEvidence(focus)}`;
  const out = await model.extract("coach", { system, user, schema: PlanSchema, label: "session_plan", maxTokens: 6000 });

  const byId = new Map(focus.map((c) => [c.id, c]));
  const materials: PracticeStepMaterial[] = out.materials.map((m) => {
    const claim = byId.get(m.claim_id);
    const sourceRefs =
      claim?.citations.filter((x) => x.resolves && x.line != null).map((x) => `${x.file}:${x.line}`) ?? [];
    return {
      claim_id: m.claim_id,
      concept_explanation: m.concept_explanation,
      source_refs: sourceRefs,
      shadow_phrase: m.shadow_phrase,
      vocabulary: m.vocabulary,
      language_frames: m.language_frames,
      frame: m.frame,
      anticipated_adversarial: m.anticipated_adversarial,
    };
  });

  // Grounding guard for adversarials: drop any question asserting an ungrounded term.
  const { materials: cleanMaterials, dropped } = filterAdversarials(materials, buildEvidenceCorpus(focus), glossary);

  const plan: SessionPlan = {
    id: newId("plan"),
    project_id: unit.project_id,
    unit_id: unit.id,
    focus_claim_ids: focus.map((c) => c.id),
    est_minutes: estMinutes,
    materials: cleanMaterials,
    target_explanation: out.target_explanation || unit.spoken_versions.natural,
    built_at: builtAt,
  };
  return { plan, droppedAdversarials: dropped };
}

// ---- TIGHT, capped lazy refresh (point 5) ----
// Only call this if a needed engineer detail / adversarial genuinely can't be
// supported by the existing claims. Bounded: a few files, small char budget, one
// search-then-read pass. Returns redacted, line-numbered excerpts to add as evidence.
export async function lazyEvidence(
  source: RepoSource,
  root: string,
  queries: string[],
  opts: { maxFiles?: number; charBudget?: number } = {},
): Promise<string> {
  const maxFiles = opts.maxFiles ?? 3;
  const charBudget = opts.charBudget ?? 6000;
  const ranked = await search(root, queries);
  let budget = charBudget;
  const parts: string[] = [];
  for (const rf of ranked.slice(0, maxFiles)) {
    const [start, end] = windowsForHits(rf.lines)[0] ?? [1, 20];
    const slice = redact(await source.readLines(rf.file, start, Math.min(end, start + 24)));
    const block = `=== ${rf.file}:${start} ===\n${slice}\n`;
    if (block.length > budget) break;
    parts.push(block);
    budget -= block.length;
  }
  return parts.join("\n");
}
