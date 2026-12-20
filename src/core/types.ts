// Data model for the grounding engine (brief §10 + §15 additions).
//
// LANGUAGE-AGNOSTIC CORE: none of these types mention English or speaking.
// They describe read-code -> ground -> cited-claim. The English coaching layer
// and SpeakingUnit/Session types (M1+) sit on top and are intentionally absent here.
//
// The cache is LAYERED, ADDRESSABLE RECORDS, not one growing ProjectBrief.md:
//   Project -> SignpostMap -> TopicGrounding -> GroundedClaim
// and every ingest/topic-grounding emits a GroundingManifest (the audit trail).

export type Confidence = "observed" | "inferred" | "uncertain";
export type ClaimKind = "product" | "structural" | "behavioral";
export type UserStatus = "unconfirmed" | "confirmed" | "corrected";

/** Result of the OPTIONAL cheap semantic second-pass. NOT structural verification. */
export interface SupportCheck {
  supports: "yes" | "no" | "unclear";
  reason: string;
  /** When support != "yes": the phrase in the claim the excerpt does NOT back. */
  unsupported_span: string | null;
  model: string;
}

export interface Citation {
  /** Repo-relative path, e.g. "app/auth/jwt.py". */
  file: string;
  /** 1-based start line, or null if the claim cites a file but not a line. */
  line: number | null;
  /** [start, end] 1-based inclusive range when the claim spans lines. */
  lines: [number, number] | null;
  /**
   * STRUCTURAL verification only: does this file:line actually resolve in the
   * real repo at the indexed commit? This does NOT mean the cited code supports
   * the claim — that is semantic, and only M2's confirm/correct pass settles it.
   */
  resolves: boolean;
  /** Why it does/doesn't resolve (e.g. "file not found", "line 9001 > 412 lines"). */
  resolveNote: string;
  /** The actual source text at the cited lines, cached so the UI can show it. */
  excerpt: string | null;
  /** Optional cheap "does this excerpt support the claim?" pass. null if not run. */
  support: SupportCheck | null;
}

/** A first-class, individually addressable claim (brief §10: GroundedClaim). */
export interface GroundedClaim {
  id: string;
  project_id: string;
  topic_id: string | null;
  text: string;
  kind: ClaimKind;
  /**
   * DISPLAYED confidence — already reconciled to never out-run the evidence:
   * the MINIMUM of the model's self-confidence, the structural-resolution cap,
   * and the semantic support-check cap. This is what the badge shows.
   */
  confidence: Confidence;
  /** The model's raw self-confidence before reconciliation (kept for audit). */
  model_confidence: Confidence;
  citations: Citation[];
  user_status: UserStatus;
  user_correction: string | null;
  created_at: string;
}

/** The signpost pass output: a system map from high-signal files only. Built once, cached. */
export interface SignpostMap {
  id: string;
  project_id: string;
  repo_commit: string | null;
  system_map: string;
  high_signal_files: { path: string; summary: string }[];
  candidate_topics: string[];
  product_summary: string;
  target_users: string[];
  core_workflows: string[];
  built_at: string;
  manifest_id: string;
}

/** The evidence pack for one speaking topic (brief §10: TopicGrounding). */
export interface TopicGrounding {
  id: string;
  project_id: string;
  topic: string;
  claim_ids: string[];
  manifest_id: string;
  built_at: string;
}

export type ManifestScope = "full-ingest" | "topic";

export interface SkippedFile {
  path: string;
  reason: string;
}

/**
 * The audit trail for one ingest / topic grounding (brief §10: GroundingManifest).
 * This is what makes "never confidently wrong" auditable: every taught sentence
 * is traceable to what the agent actually read.
 */
export interface GroundingManifest {
  id: string;
  project_id: string;
  scope: ManifestScope;
  repo_commit: string | null;
  topic: string | null;
  files_read: string[];
  files_skipped: SkippedFile[];
  claims_produced: { claim_id: string; confidence: Confidence }[];
  /** Topics searched that yielded NO supporting code — logged, never faked. */
  no_evidence_topics: string[];
  created_at: string;
}

export interface Project {
  id: string;
  source: { type: "local" | "github"; path_or_url: string };
  indexed_at: string;
  repo_commit: string | null;
}

// ===========================================================================
// M1 — speaking layer. The core stays language-agnostic; the English coaching
// renderings are produced by the coach layer. SpeakingUnit/SessionPlan are the
// agent's lesson plan — STEP-REVEALED to the user, not dumped as a worksheet.
// ===========================================================================

export type SpokenRegister = "simple" | "natural" | "pm" | "engineer";

/** §10 SpeakingUnit. spoken_versions = the whole-overview target in four registers. */
export interface SpeakingUnit {
  id: string;
  project_id: string;
  topic: string;
  learning_goal: string;
  grounded_claims: string[]; // claim_ids this unit draws on
  spoken_versions: Record<SpokenRegister, string>;
  vocabulary: string[];
  built_at: string;
}

/** An anticipated, grounded skeptical follow-up (pre-generated; live escalation is reactive). */
export interface AnticipatedAdversarial {
  question: string;
  /** A short hint for the coach on what a good answer covers — grounded. */
  answer_hint: string;
  /** Citation backing the answer (file:line), so the follow-up stays grounded. */
  cite: string;
}

/** Per-focus-claim teaching material — concept-first; source is expandable evidence, not the lead. */
export interface PracticeStepMaterial {
  claim_id: string;
  /** Plain spoken-English explanation of the CONCEPT (point 1). Not a file walkthrough. */
  concept_explanation: string;
  /** Optional source evidence to reveal on demand ("show me where"). */
  source_refs: string[];
  /**
   * ONE short, shadowable chunk (a clause/sentence) — the SAME text used for both
   * LISTEN and SHADOW in this claim's mini-cycle (re-pacing fix).
   */
  shadow_phrase: string;
  vocabulary: string[];
  /** Sentence frames handed only on a LANGUAGE stall (fill-in scaffolds). */
  language_frames: string[];
  /** Structure framing handed only on a STRUCTURE stall (e.g. "Problem → System → User value"). */
  frame: string;
  anticipated_adversarial: AnticipatedAdversarial[];
}

/** §11 SessionPlan — the bounded session script (the agent's step list). */
export interface SessionPlan {
  id: string;
  project_id: string;
  unit_id: string;
  focus_claim_ids: string[]; // 2-3, bounded ~10 min
  est_minutes: number;
  materials: PracticeStepMaterial[];
  /** The end-goal explanation the user is working toward (the natural register). */
  target_explanation: string;
  built_at: string;
}

export type GlossaryCategory = "library" | "framework" | "service" | "database" | "concept";

export interface GlossaryTerm {
  canonical: string;
  aliases: string[];
  category: GlossaryCategory;
  sourceRefs: string[]; // file:line where the term was grounded
  /** The product/app name — emphasized harder in the STT bias prompt. */
  product?: boolean;
}

/** STT-correction dictionary built from grounded data (no re-ingest). */
export interface ProjectGlossary {
  project_id: string;
  terms: GlossaryTerm[];
  built_at: string;
}

// ---- Session (§10) — the live practice run ----

export type StallType = "language" | "comprehension" | "structure";
export type PressureLevel = "scaffold" | "independent" | "adversarial";

export interface SessionTurn {
  role: "agent" | "user";
  modality: "voice" | "text";
  raw_transcript: string;
  /** Term-normalized (STT fixes); agent reasoning/stall diagnosis uses THIS. */
  normalized_transcript: string;
  corrections: TranscriptCorrection[];
  /** The arc state this turn occurred in. */
  state: string;
}

export interface DetectedGap {
  text: string;
  type: StallType;
  turn_idx: number;
}

export interface SessionRecap {
  session_id: string;
  practiced: string;
  /**
   * 2-3 sharpened phrasings, each PAIRED with the user's own phrasing it improves
   * (`said` → `better`), so the recap visibly connects to what they actually said
   * rather than reading like generic model answers. `said` is short, lifted from a
   * real attempt; `better` keeps their meaning and sharpens the words.
   */
  better_expressions: { said: string; better: string }[];
  gap_to_revisit: string;
  /** The user's ACTUAL best attempt (longest real production). "" if no clear run. */
  best_attempt: string;
  /** True when there was no substantive attempt — recap must be honest, not polished. */
  no_clear_run: boolean;
  /**
   * Human-readable milestones the user did NOT complete this session (e.g. "the
   * engineer version", "the tough follow-up question") — because they froze/gave up
   * or the step was eased away. The recap reports these honestly instead of
   * declaring success. Empty when the whole arc was completed.
   */
  not_completed: string[];
  /**
   * Milestones the user practiced WITH a revealed model (shadowed one way to say it)
   * rather than producing unassisted — e.g. a reframe they could only do by reading
   * the model aloud. Honest middle ground between `completed` (said it themselves) and
   * `not_completed` (never reached). The recap says "practiced with a model — try it
   * unassisted next time", never counting it as independent mastery.
   */
  assisted: string[];
  /**
   * Milestones the user produced UNASSISTED (a real attempt, no revealed model). Drives
   * the Speaking Map's "can say unassisted" state. Empty on a no-clear-run session.
   */
  completed: string[];
}

export interface Session {
  id: string;
  project_id: string;
  unit_id: string;
  plan_id: string;
  started_at: string;
  state: string;
  pressure_level: PressureLevel;
  turns: SessionTurn[];
  detected_gaps: DetectedGap[];
  recap: SessionRecap | null;
}

export type CorrectionReason =
  | "project_glossary"
  | "common_tech_term"
  | "user_edit"
  | "agent_clarification";

export interface TranscriptCorrection {
  raw: string;
  normalized: string;
  reason: CorrectionReason;
  confidence: number;
}

/** Assembled VIEW over the cached records — not stored as a monolith. */
export interface ProjectBriefView {
  product_summary: string;
  target_users: string[];
  core_workflows: string[];
  /** Displayed claims — those that PASS the integrity guard. */
  claims: GroundedClaim[];
  /** Lowest-confidence DISPLAYED claims surfaced first ("what I'm least sure about"). */
  least_certain: GroundedClaim[];
  /**
   * QUARANTINED claims — withheld from the brief because a badge would out-run its
   * evidence (stale or un-reconciled). After FIX A+B this should be empty; a
   * non-empty list means a regression to notice, not a claim to trust.
   */
  withheld: { claim: GroundedClaim; reasons: string[] }[];
  triage: { files_read: number; files_skipped: number; no_evidence_topics: string[] };
}
