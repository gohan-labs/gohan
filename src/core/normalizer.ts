import type { ProjectGlossary, TranscriptCorrection } from "./types";

// Transcript normalization (M1 voice). CONSERVATIVE by construction: it only
// rewrites a known alias → its canonical term (project glossary + a small common-
// tech map). It touches nothing else, so vague phrases ("the vector thing", "I
// don't know the async part") are PRESERVED — those are stall signals, not errors.
// Fixes TERMS, never MEANING. Only the normalized text drives agent reasoning;
// raw is kept for attribution.

// Common STT misrecognitions of mainstream tech terms (project-independent).
const COMMON_TECH: Record<string, string> = {
  "fast api": "FastAPI",
  "fast-api": "FastAPI",
  "pg vector": "pgvector",
  "pg-vector": "pgvector",
  "post gres": "Postgres",
  "postgres ql": "PostgreSQL",
  "sequel alchemy": "SQLAlchemy",
  reddis: "Redis",
  "rest api": "REST API",
};

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface NormalizeResult {
  normalized: string;
  corrections: TranscriptCorrection[];
}

export function normalizeTranscript(raw: string, glossary: ProjectGlossary): NormalizeResult {
  let text = raw;
  const corrections: TranscriptCorrection[] = [];

  const apply = (alias: string, canonical: string, reason: TranscriptCorrection["reason"], confidence: number) => {
    if (alias.toLowerCase() === canonical.toLowerCase()) return;
    const re = new RegExp(`(?<![\\w])${escapeRe(alias)}(?![\\w])`, "gi");
    if (!re.test(text)) return;
    text = text.replace(re, canonical);
    corrections.push({ raw: alias, normalized: canonical, reason, confidence });
  };

  // 1. Project glossary aliases → canonical (high confidence — grounded in the repo).
  for (const term of glossary.terms) {
    for (const alias of term.aliases) apply(alias, term.canonical, "project_glossary", 0.9);
  }
  // 2. Common mainstream tech misrecognitions.
  for (const [alias, canonical] of Object.entries(COMMON_TECH)) {
    apply(alias, canonical, "common_tech_term", 0.8);
  }

  return { normalized: text, corrections };
}
