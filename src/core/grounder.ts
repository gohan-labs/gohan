import { z } from "zod/v4";
import type { RepoSource } from "./repoSource";
import type { ModelClient } from "./modelClient";
import type { Store } from "./store";
import type { AuditLog } from "./audit";
import type {
  Citation,
  Confidence,
  GroundedClaim,
  GroundingManifest,
  SignpostMap,
  SkippedFile,
  TopicGrounding,
} from "./types";
import { newId } from "./ids";
import { redact } from "./redaction";
import {
  excludeReason,
  queriesForTopic,
  signpostScore,
  topicRankScore,
  isOverviewTopic,
  OVERVIEW_ANCHORS,
} from "./repoPolicy";
import { search, windowsForHits } from "./retriever";
import { resolveCitation } from "./citation";
import { reconcileConfidence, suppressRedundantSpans } from "./confidence";
import { dedupeClaims } from "./dedupe";

// The grounding engine. Two cached passes (brief §15):
//   1. buildSignpost  — ONE-TIME, high-signal files only -> system map + product claims.
//   2. groundTopic    — LAZY, search-then-read per topic -> cited GroundedClaims.
// Both emit a GroundingManifest. Neither loads the whole repo into context.

// ---- Budgets (chars, not tokens — cheap upper bound to keep prompts bounded) ----
const SIGNPOST_FILE_CAP_LINES = 220;
const SIGNPOST_MAX_FILES = 24;
const SIGNPOST_CHAR_BUDGET = 60_000;
const TOPIC_MAX_FILES = 7;
const TOPIC_CHAR_BUDGET = 26_000;
const TOPIC_ANCHOR_HEAD_LINES = 80; // head read for high-signal files with no hit lines
const TOPIC_CLAIM_CAP = 12; // FIX C — ~8-12 distinct speakable claims per topic

function numbered(slice: string, startLine: number): string {
  return slice
    .split("\n")
    .map((l, i) => `${String(startLine + i).padStart(5)}| ${l}`)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Signpost pass
// ---------------------------------------------------------------------------

export const SignpostSchema = z.object({
  product_summary: z.string(),
  target_users: z.array(z.string()),
  core_workflows: z.array(z.string()),
  candidate_topics: z.array(z.string()),
  system_map: z.string(),
  file_summaries: z.array(z.object({ path: z.string(), summary: z.string() })),
});

export async function buildSignpost(
  source: RepoSource,
  model: ModelClient,
  store: Store,
  audit: AuditLog,
  repoCommit: string | null,
): Promise<SignpostMap> {
  const projectId = source.id();
  const all = await source.listFiles();

  const candidates = all
    .map((f) => ({ ...f, score: signpostScore(f.path) }))
    .filter((f) => f.score > 0)
    .sort((a, b) => b.score - a.score);

  const filesRead: string[] = [];
  const parts: string[] = [];
  let budget = SIGNPOST_CHAR_BUDGET;

  for (const f of candidates) {
    if (filesRead.length >= SIGNPOST_MAX_FILES || budget <= 0) break;
    const raw = await source.readLines(f.path, 1, SIGNPOST_FILE_CAP_LINES);
    const text = redact(raw);
    if (!text.trim()) continue;
    const block = `=== FILE: ${f.path} ===\n${text}\n`;
    if (block.length > budget) continue;
    parts.push(block);
    filesRead.push(f.path);
    budget -= block.length;
  }

  audit.note(
    `signpost: ${all.length} candidate files after hard-exclude; reading ${filesRead.length} high-signal files`,
  );

  const system =
    "You are mapping a software system from a small set of HIGH-SIGNAL files " +
    "(README, CLAUDE.md, configs, entrypoints). Build a concise structural map. " +
    "Ground everything ONLY in the provided file contents — do not invent. " +
    "If you infer something not directly stated, say so in the system_map. " +
    "product_summary/target_users/core_workflows describe what the product does " +
    "and for whom; candidate_topics are 4-8 short kebab-case topics worth " +
    "explaining out loud (e.g. 'product-overview', 'data-flow', 'auth'). " +
    "file_summaries: one terse line per file you were given.";
  const user =
    `Here are the high-signal files for the repository "${source.describe().path_or_url}":\n\n` +
    parts.join("\n");

  const out = await model.extract("coach", {
    system,
    user,
    schema: SignpostSchema,
    label: "signpost",
    maxTokens: 8000,
  });

  const manifest: GroundingManifest = {
    id: newId("man"),
    project_id: projectId,
    scope: "full-ingest",
    repo_commit: repoCommit,
    topic: null,
    files_read: filesRead,
    files_skipped: [
      {
        path: `(${all.length - filesRead.length} other files)`,
        reason: "signpost reads high-signal files only; not a full-repo scan",
      },
    ],
    claims_produced: [],
    no_evidence_topics: [],
    created_at: new Date().toISOString(),
  };
  // FIX A — replace, don't append: drop prior full-ingest manifests on rebuild.
  await store.purgeFullIngestManifests(projectId);
  await store.saveManifest(manifest);

  const signpost: SignpostMap = {
    id: newId("sgp"),
    project_id: projectId,
    repo_commit: repoCommit,
    system_map: out.system_map,
    high_signal_files: out.file_summaries,
    candidate_topics: out.candidate_topics,
    product_summary: out.product_summary,
    target_users: out.target_users,
    core_workflows: out.core_workflows,
    built_at: new Date().toISOString(),
    manifest_id: manifest.id,
  };
  await store.saveSignpost(signpost);
  return signpost;
}

// ---------------------------------------------------------------------------
// Topic grounding (search-then-read)
// ---------------------------------------------------------------------------

export const ClaimsSchema = z.object({
  claims: z.array(
    z.object({
      text: z.string(),
      kind: z.enum(["product", "structural", "behavioral"]),
      confidence: z.enum(["observed", "inferred", "uncertain"]),
      citations: z.array(
        z.object({
          file: z.string(),
          line: z.number().int().nullable(),
          line_end: z.number().int().nullable(),
        }),
      ),
    }),
  ),
});

export interface GroundTopicResult {
  topic: TopicGrounding | null;
  claims: GroundedClaim[];
  noEvidence: boolean;
}

export async function groundTopic(
  source: RepoSource,
  root: string,
  model: ModelClient,
  store: Store,
  audit: AuditLog,
  topic: string,
  repoCommit: string | null,
  opts: { runSupport?: boolean } = {},
): Promise<GroundTopicResult> {
  const projectId = source.id();
  // FIX A — re-grounding REPLACES: purge all prior records for this topic scope
  // before writing fresh ones, so no stale (un-reconciled) claims survive.
  await store.purgeTopic(projectId, topic);

  const queries = queriesForTopic(topic);
  const ranked = (await search(root, queries)).filter((r) => !excludeReason(r.file));

  // FIX 3 — topic-aware file selection. Build candidates with altitude ranking;
  // for product-overview, also seed high-signal anchor files (app factory, main
  // router, README, docs, config) that raw hit-count would bury, read via head.
  const cand = new Map<string, number[]>(); // file -> matched lines ([] = read head)
  for (const r of ranked) cand.set(r.file, r.lines);
  if (isOverviewTopic(topic)) {
    for (const f of await source.listFiles()) {
      if (excludeReason(f.path)) continue;
      if ((signpostScore(f.path) > 0 || OVERVIEW_ANCHORS.test(f.path)) && !cand.has(f.path)) {
        cand.set(f.path, []);
      }
    }
  }
  const hitsOf = (file: string) => ranked.find((r) => r.file === file)?.hits ?? 0;
  const candidates = [...cand.entries()]
    .map(([file, lines]) => ({ file, lines, score: topicRankScore(topic, file, hitsOf(file)) }))
    .filter((c) => (isOverviewTopic(topic) ? c.score > 0 : true))
    .sort((a, b) => b.score - a.score);

  audit.note(
    `topic "${topic}": queries=[${queries.join(", ")}] -> ${ranked.length} ripgrep files; ` +
      `${candidates.length} candidates after altitude ranking`,
  );

  const filesRead: string[] = [];
  const filesSkipped: SkippedFile[] = [];
  const evidenceParts: string[] = [];
  let budget = TOPIC_CHAR_BUDGET;

  for (const c of candidates) {
    if (filesRead.length >= TOPIC_MAX_FILES) {
      filesSkipped.push({ path: c.file, reason: "beyond top-N files for topic" });
      continue;
    }
    const windows: [number, number][] = c.lines.length
      ? windowsForHits(c.lines)
      : [[1, TOPIC_ANCHOR_HEAD_LINES]];
    let fileBlock = "";
    for (const [start, end] of windows) {
      const raw = await source.readLines(c.file, start, end);
      const red = redact(raw);
      if (!red.trim()) continue;
      fileBlock += `--- ${c.file}:${start}-${end} ---\n${numbered(red, start)}\n`;
    }
    if (!fileBlock.trim()) continue;
    const block = `=== FILE: ${c.file} ===\n${fileBlock}\n`;
    if (block.length > budget) {
      filesSkipped.push({ path: c.file, reason: "char budget exhausted" });
      continue;
    }
    evidenceParts.push(block);
    filesRead.push(c.file);
    budget -= block.length;
  }

  // No evidence found — log it, do not invent (brief §15.3).
  if (evidenceParts.length === 0) {
    const manifest = await writeManifest(store, {
      projectId,
      scope: "topic",
      repoCommit,
      topic,
      filesRead,
      filesSkipped,
      claimsProduced: [],
      noEvidenceTopics: [topic],
    });
    audit.note(`topic "${topic}": NO EVIDENCE found — logged, no claims invented`);
    const tg: TopicGrounding = {
      id: newId("tpc"),
      project_id: projectId,
      topic,
      claim_ids: [],
      manifest_id: manifest.id,
      built_at: new Date().toISOString(),
    };
    await store.saveTopic(tg);
    return { topic: tg, claims: [], noEvidence: true };
  }

  const altitude = isOverviewTopic(topic)
    ? "This is a PRODUCT OVERVIEW to help the user SPEAK about the system to a peer " +
      "or investor. Produce HIGH-ALTITUDE claims: what the product is, who it's for, " +
      "what it does, and how the major pieces fit at a system level. AVOID " +
      "implementation minutiae (specific caps, filters, thresholds, algorithm " +
      "internals) — those belong to deeper, specific topics, not the overview.\n"
    : "";
  const system =
    "You explain a software system grounded STRICTLY in the code excerpts provided. " +
    altitude +
    "Produce 8-12 DISTINCT speakable claims about the topic. RULES:\n" +
    "- Cite file:line ONLY from the provided excerpts (use the line numbers shown).\n" +
    "- confidence='observed' only when the excerpt directly shows it; 'inferred' when " +
    "reasonably deduced; 'uncertain' when you are not sure.\n" +
    "- NEVER invent a file path or a fact not supported by an excerpt. If you cannot " +
    "ground a claim, omit it.\n" +
    "- Do NOT restate the same fact twice or produce near-duplicate claims (e.g. two " +
    "claims about the same feature). Each claim must add something new.\n" +
    "- Prefer claims a founder would actually say out loud when explaining the system.\n" +
    "- line_end is the end of a cited range, or null for a single line.";
  const user = `TOPIC: ${topic}\n\nCODE EXCERPTS (line-numbered):\n\n${evidenceParts.join("\n")}`;

  const out = await model.extract("coach", {
    system,
    user,
    schema: ClaimsSchema,
    label: "topic_claims",
    topic,
    maxTokens: 12000,
  });

  const built: GroundedClaim[] = [];

  for (const c of out.claims) {
    const citations: Citation[] = [];
    for (const raw of c.citations) {
      const lines: [number, number] | null =
        raw.line != null && raw.line_end != null ? [raw.line, raw.line_end] : null;
      const cit = await resolveCitation(
        source,
        { file: raw.file, line: raw.line, lines },
        { model, claimText: c.text, runSupport: opts.runSupport },
      );
      citations.push(cit);
    }
    // FIX 1/B — reconcile displayed confidence to MIN(model self-confidence,
    // structural cap, support cap); never out-run the evidence. If a citation
    // fully supports the claim, suppress the redundant "unsupported span" notes on
    // weaker citations so badge and per-citation notes are never contradictory.
    suppressRedundantSpans(citations);
    const modelConfidence: Confidence = c.confidence;
    const confidence = reconcileConfidence(modelConfidence, citations);

    built.push({
      id: newId("clm"),
      project_id: projectId,
      topic_id: null, // set below once TopicGrounding id exists
      text: c.text,
      kind: c.kind,
      confidence,
      model_confidence: modelConfidence,
      citations,
      user_status: "unconfirmed",
      user_correction: null,
      created_at: new Date().toISOString(),
    });
  }

  // FIX C — collapse near-duplicate claims and cap to a speakable set.
  const claims = dedupeClaims(built, TOPIC_CLAIM_CAP);
  if (built.length !== claims.length)
    audit.note(`topic "${topic}": deduped ${built.length} -> ${claims.length} distinct claims`);

  const claimsProduced = claims.map((c) => ({ claim_id: c.id, confidence: c.confidence }));
  const manifest = await writeManifest(store, {
    projectId,
    scope: "topic",
    repoCommit,
    topic,
    filesRead,
    filesSkipped,
    claimsProduced,
    noEvidenceTopics: claims.length === 0 ? [topic] : [],
  });

  const tg: TopicGrounding = {
    id: newId("tpc"),
    project_id: projectId,
    topic,
    claim_ids: claims.map((c) => c.id),
    manifest_id: manifest.id,
    built_at: new Date().toISOString(),
  };
  await store.saveTopic(tg);

  for (const claim of claims) {
    claim.topic_id = tg.id;
    await store.saveClaim(claim);
  }

  return { topic: tg, claims, noEvidence: claims.length === 0 };
}

async function writeManifest(
  store: Store,
  args: {
    projectId: string;
    scope: "full-ingest" | "topic";
    repoCommit: string | null;
    topic: string | null;
    filesRead: string[];
    filesSkipped: SkippedFile[];
    claimsProduced: { claim_id: string; confidence: Confidence }[];
    noEvidenceTopics: string[];
  },
): Promise<GroundingManifest> {
  const manifest: GroundingManifest = {
    id: newId("man"),
    project_id: args.projectId,
    scope: args.scope,
    repo_commit: args.repoCommit,
    topic: args.topic,
    files_read: args.filesRead,
    files_skipped: args.filesSkipped,
    claims_produced: args.claimsProduced,
    no_evidence_topics: args.noEvidenceTopics,
    created_at: new Date().toISOString(),
  };
  await store.saveManifest(manifest);
  return manifest;
}
