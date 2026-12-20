import type { Store } from "./store";
import type { ModelClient } from "./modelClient";
import type { GroundedClaim, ProjectGlossary, SessionPlan, SpeakingUnit } from "./types";
import { ingest } from "./ingest";
import { buildGlossary } from "./glossary";
import { selectFocusClaims, buildSpeakingUnit, buildSessionPlan } from "./unitBuilder";

// M2 W0 — the on-demand topic pipeline. Turns ANY candidate_topic into a ready-to-run
// session (unit + plan + focus claims + glossary), grounding it lazily on first use and
// reading the cache forever after. This is the single seam the Speaking Map needs to
// start a session for a topic other than the one M1 hardcoded (product-overview).
//
// Reuses the existing, proven pieces end to end:
//   ingest({topic})              — lazy, cached per-topic grounding (saves the claims)
//   buildGlossary                — deterministic STT-correction dictionary (no key)
//   selectFocusClaims            — deterministic bounded focus (~3 claims, ~10 min)
//   buildSpeakingUnit / Plan     — the coach model (needs ANTHROPIC_API_KEY), then cached

export interface PreparedTopic {
  unit: SpeakingUnit;
  plan: SessionPlan;
  focus: GroundedClaim[];
  glossary: ProjectGlossary;
}

export async function prepareTopic(
  store: Store,
  makeModel: () => ModelClient,
  projectId: string,
  topic: string,
  repoPath: string,
  opts: { rebuild?: boolean } = {},
): Promise<PreparedTopic> {
  const now = new Date().toISOString();

  let unit = opts.rebuild ? null : await store.getUnitByTopic(projectId, topic);
  let plan = unit ? (await store.listSessionPlans(projectId)).find((p) => p.unit_id === unit!.id) ?? null : null;
  const grounded = await store.findTopicByName(projectId, topic);

  // Ground the topic on first use (lazy + cached). Only when we actually need to build —
  // a cached unit+plan means the topic was already grounded; don't re-ground.
  if (!unit || !plan || !grounded) {
    await ingest({ repoPath, topic });
  }

  let glossary = await store.getGlossary(projectId);
  if (!glossary) {
    glossary = buildGlossary(projectId, await store.listClaims(projectId), now);
    await store.saveGlossary(glossary);
  }

  if (!unit || !plan) {
    const tg = await store.findTopicByName(projectId, topic);
    const all = await store.listClaims(projectId);
    // Focus on THIS topic's grounded claims (fall back to all if the topic_id link is
    // missing) so the unit is about the picked topic, not whatever was grounded first.
    const topicClaims = tg ? all.filter((c) => c.topic_id === tg.id) : all;
    const focusForBuild = selectFocusClaims(topicClaims.length ? topicClaims : all, glossary.terms.map((t) => t.canonical));
    const model = makeModel();
    unit = unit ?? (await buildSpeakingUnit(model, projectId, topic, focusForBuild, glossary, now));
    await store.saveUnit(unit);
    if (!plan) {
      const built = await buildSessionPlan(model, unit, focusForBuild, glossary, 10, now);
      plan = built.plan;
      await store.saveSessionPlan(plan);
    }
  }

  // Resolve the plan's focus claims to full GroundedClaim objects for the engine.
  const all = await store.listClaims(projectId);
  const focus = plan.focus_claim_ids
    .map((id) => all.find((c) => c.id === id))
    .filter(Boolean) as GroundedClaim[];

  return { unit, plan, focus, glossary };
}
