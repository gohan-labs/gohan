import path from "node:path";
import type { ModelClient } from "./modelClient";
import type { Store } from "./store";
import { AuditLog } from "./audit";
import { JsonStore } from "./store";
import { AnthropicClient } from "./anthropicClient";
import { LocalPathSource } from "./localPathSource";
import { buildSignpost, groundTopic } from "./grounder";
import { DEFAULT_FIRST_TOPIC } from "./repoPolicy";
import { projectRoot } from "./env";
import type { IntegrityViolation } from "./confidence";
import type { Project, ProjectBriefView, SignpostMap } from "./types";

// Top-level M0 orchestration: point at a repo -> signpost (cached) ->
// ground the first topic (lazy, cached) -> assemble the cited brief VIEW.
// Re-running reads the cache instead of the repo (ingest-once, amortize).

export interface IngestOptions {
  repoPath: string;
  topic?: string;
  forceReingest?: boolean;
  runSupport?: boolean;
}

export interface IngestResult {
  project: Project;
  signpost: SignpostMap;
  brief: ProjectBriefView;
  cacheHits: { signpost: boolean; topic: boolean };
  auditPath: string;
  /** Post-ingest integrity guard: must be empty on a healthy reconciled store. */
  integrityViolations: IntegrityViolation[];
}

export function dataDir(): string {
  // SP_DATA_DIR points a run at a COPY of the data (e.g. the conversation simulation),
  // so simulated sessions never land in the author's real Journal/Map.
  return process.env.SP_DATA_DIR ? path.resolve(process.env.SP_DATA_DIR) : path.join(projectRoot(), "data");
}

export async function ingest(opts: IngestOptions): Promise<IngestResult> {
  const source = new LocalPathSource(opts.repoPath);
  const root = source.rootPath();
  const projectId = source.id();
  const store: Store = new JsonStore(dataDir());
  const audit = new AuditLog(store.dir(projectId), new Date().toISOString().replace(/[:.]/g, "-"));
  // Lazy: only construct the model client (which requires ANTHROPIC_API_KEY) when
  // grounding will actually run. A full cache-hit re-render needs no key.
  let _model: ModelClient | null = null;
  const model = (): ModelClient => (_model ??= new AnthropicClient(audit));

  const repoCommit = await source.commit();
  const topic = opts.topic ?? DEFAULT_FIRST_TOPIC;

  // Project record (staleness via repo_commit).
  const project: Project = {
    id: projectId,
    source: source.describe(),
    indexed_at: new Date().toISOString(),
    repo_commit: repoCommit,
  };
  await store.saveProject(project);

  // --- Signpost (one-time, rebuild if missing or stale) ---
  let signpost = await store.getSignpost(projectId);
  let signpostHit = true;
  if (!signpost || opts.forceReingest || signpost.repo_commit !== repoCommit) {
    signpostHit = false;
    signpost = await buildSignpost(source, model(), store, audit, repoCommit);
  }

  // --- Topic grounding (lazy, cached per topic) ---
  const existingTopic = await store.findTopicByName(projectId, topic);
  let topicHit = true;
  if (!existingTopic || opts.forceReingest || existingTopic.manifest_id === "") {
    topicHit = false;
  } else {
    // Stale if its manifest's commit differs from current.
    const m = await store.getManifest(projectId, existingTopic.manifest_id);
    if (!m || m.repo_commit !== repoCommit) topicHit = false;
  }
  if (!topicHit) {
    await groundTopic(source, root, model(), store, audit, topic, repoCommit, {
      runSupport: opts.runSupport ?? process.env.SEMANTIC_SUPPORT_CHECK !== "0",
    });
  }

  await audit.flush();
  const brief = await store.assembleBrief(projectId);
  if (!brief) throw new Error("failed to assemble brief after ingest");

  // Belt-and-suspenders premise guard. Violating claims are QUARANTINED from the
  // displayed brief (brief.withheld) — we render the good claims and surface the
  // withheld ones loudly. After FIX A+B this should be empty; if not, it's a
  // regression to notice, not a claim to trust.
  const integrityViolations = brief.withheld.flatMap((w) =>
    w.reasons.map((reason) => ({ claim_id: w.claim.id, text: w.claim.text, reason })),
  );
  if (integrityViolations.length > 0) {
    audit.note(`INTEGRITY: ${brief.withheld.length} claim(s) withheld from the brief (failed integrity)`);
    console.error(`\n‼️  WITHHELD ${brief.withheld.length} claim(s) — failed integrity (badge would out-run evidence):`);
    for (const v of integrityViolations) console.error(`   - ${v.claim_id}: ${v.reason}\n     “${v.text}”`);
    await audit.flush();
  }

  return {
    project,
    signpost: signpost!,
    brief,
    cacheHits: { signpost: signpostHit, topic: topicHit },
    auditPath: audit.filePath(),
    integrityViolations,
  };
}
