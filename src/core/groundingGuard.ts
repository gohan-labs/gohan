import type { GroundedClaim, ProjectGlossary, SpeakingUnit, PracticeStepMaterial } from "./types";

// Build-time grounding guard (M1 metric #6, automated). A generated spoken_version
// or adversarial question must not assert a technical term that wasn't in the fed
// evidence. spoken_versions FAIL the build on violation; adversarials are dropped.
//
// "Technical term" = a glossary term, or a code-identifier-shaped token
// (snake_case, dotted, or internal-capital CamelCase). Plain English is ignored,
// so this won't false-fail on ordinary words. Dotted/compound tokens are checked
// segment-by-segment against the evidence corpus to avoid spurious failures.

const CODE_IDENT = [
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, // snake_case
  /\b[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+\b/g, // dotted.path
  /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b/g, // InternalCapCamelCase
];

// Common infrastructure/tech proper nouns that are single capitalized words (so
// not code-identifier-shaped) — flagged so an invented one (e.g. "we use Kafka")
// is caught even though it isn't in the glossary. Grounded ones pass via corpus.
const INFRA_TERMS = [
  "Kafka", "Kubernetes", "Docker", "MongoDB", "GraphQL", "RabbitMQ", "Elasticsearch",
  "Cassandra", "DynamoDB", "Snowflake", "Kinesis", "Nginx", "Terraform", "Pinecone",
  "Weaviate", "Qdrant", "Milvus", "Neo4j", "MySQL", "SQLite", "Memcached", "Kong",
  "Istio", "Bedrock", "Vertex", "Supabase", "Prisma", "Django", "Flask", "Express",
];

export function buildEvidenceCorpus(focus: GroundedClaim[]): string {
  const parts: string[] = [];
  for (const c of focus) {
    parts.push(c.text);
    for (const cit of c.citations) if (cit.resolves && cit.excerpt) parts.push(cit.excerpt);
  }
  return parts.join("\n").toLowerCase();
}

function glossarySurface(glossary: ProjectGlossary): Set<string> {
  const s = new Set<string>();
  for (const t of glossary.terms) {
    s.add(t.canonical.toLowerCase());
    for (const a of t.aliases) s.add(a.toLowerCase());
  }
  return s;
}

export function extractTechnicalTerms(text: string, glossary: ProjectGlossary): string[] {
  const found = new Set<string>();
  // Glossary canonicals mentioned in the text.
  for (const t of glossary.terms) {
    if (new RegExp(`(?<![a-z0-9])${t.canonical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(text))
      found.add(t.canonical);
  }
  // Code-identifier-shaped tokens.
  for (const re of CODE_IDENT) for (const m of text.matchAll(re)) found.add(m[0]);
  // Common infra proper nouns (single capitalized word).
  for (const term of INFRA_TERMS) {
    if (new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`, "i").test(text)) found.add(term);
  }
  return [...found];
}

/** Segments of a term that must each appear in evidence (handles dotted/compound). */
function segments(term: string): string[] {
  return term.split(".").filter(Boolean);
}

/**
 * CONFIDENTLY-WRONG (user) check, M1 scope: a known mainstream-infra term the
 * speaker asserts that is NOT in the grounded evidence (e.g. "MongoDB", "Kafka").
 * Curated to the infra list on purpose — near-zero false positives. Subtle /
 * paraphrased falsehoods are deferred to M2's confirm/correct pass.
 */
export function ungroundedInfraTerms(text: string, corpus: string, glossary: ProjectGlossary): string[] {
  const gloss = glossarySurface(glossary);
  const out: string[] = [];
  for (const term of INFRA_TERMS) {
    if (!new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`, "i").test(text)) continue;
    const lower = term.toLowerCase();
    if (gloss.has(lower) || corpus.includes(lower)) continue; // actually used in the project
    out.push(term);
  }
  return out;
}

// Domain of each wrong infra term, so a correction can name the ACTUAL fact for
// that specific wrong term (Postgres+pgvector / Celery+Redis), not a generic blurb.
const WRONG_DOMAIN: Record<string, string> = {
  MongoDB: "database", MySQL: "database", DynamoDB: "database", Cassandra: "database",
  Neo4j: "database", SQLite: "database", Snowflake: "database", Supabase: "database",
  Pinecone: "vector", Weaviate: "vector", Qdrant: "vector", Milvus: "vector",
  Kafka: "async", RabbitMQ: "async", Kinesis: "async",
  GraphQL: "api", Express: "framework", Django: "framework", Flask: "framework",
  Bedrock: "provider", Vertex: "provider",
};
// Candidate correct facts per domain — only STATED if grounded in the fed corpus.
const DOMAIN_FACTS: Record<string, { terms: string[]; join: string }> = {
  database: { terms: ["PostgreSQL", "pgvector"], join: " with " },
  vector: { terms: ["pgvector"], join: " with " },
  async: { terms: ["Celery", "Redis"], join: " with " },
  framework: { terms: ["FastAPI"], join: ", " },
  provider: { terms: ["Anthropic", "OpenAI", "Gemini"], join: ", " },
};

/**
 * The grounded correct fact for the first wrong term, e.g. "MongoDB" → "PostgreSQL
 * with pgvector" — but only naming terms actually present in the fed evidence.
 * Returns null when we can't ground a specific replacement (caller falls back).
 */
export function correctionFactFor(wrongTerms: string[], corpus: string): string | null {
  for (const t of wrongTerms) {
    const domain = WRONG_DOMAIN[t];
    const facts = domain ? DOMAIN_FACTS[domain] : undefined;
    if (!facts) continue;
    const present = facts.terms.filter((x) => corpus.includes(x.toLowerCase()));
    if (present.length) return present.join(facts.join);
  }
  return null;
}

export function ungroundedTerms(text: string, corpus: string, glossary: ProjectGlossary): string[] {
  const gloss = glossarySurface(glossary);
  const bad: string[] = [];
  for (const term of extractTechnicalTerms(text, glossary)) {
    const lower = term.toLowerCase();
    if (gloss.has(lower)) continue; // glossary terms are grounded by construction
    // Each segment must appear somewhere in the fed evidence.
    const grounded = segments(term).every((seg) => corpus.includes(seg.toLowerCase()));
    if (!grounded) bad.push(term);
  }
  return bad;
}

/** Throws if any spoken_version asserts an ungrounded technical term (fails the build). */
export function assertSpokenVersionsGrounded(unit: SpeakingUnit, corpus: string, glossary: ProjectGlossary): void {
  const problems: string[] = [];
  for (const [register, text] of Object.entries(unit.spoken_versions)) {
    const bad = ungroundedTerms(text, corpus, glossary);
    if (bad.length) problems.push(`  ${register}: ungrounded term(s) ${bad.map((t) => `"${t}"`).join(", ")}`);
  }
  if (problems.length) {
    throw new Error(
      "Grounding guard failed — spoken_version(s) assert technical terms not in the fed evidence:\n" +
        problems.join("\n") +
        "\n(metric #6: no uncited technical claim may be presented as fact)",
    );
  }
}

export interface DroppedAdversarial {
  claim_id: string;
  question: string;
  ungrounded: string[];
}

/** Drop adversarial questions that assert ungrounded technical terms. */
export function filterAdversarials(
  materials: PracticeStepMaterial[],
  corpus: string,
  glossary: ProjectGlossary,
): { materials: PracticeStepMaterial[]; dropped: DroppedAdversarial[] } {
  const dropped: DroppedAdversarial[] = [];
  const out = materials.map((m) => {
    const kept = m.anticipated_adversarial.filter((a) => {
      const bad = ungroundedTerms(a.question, corpus, glossary);
      if (bad.length) {
        dropped.push({ claim_id: m.claim_id, question: a.question, ungrounded: bad });
        return false;
      }
      return true;
    });
    return { ...m, anticipated_adversarial: kept };
  });
  return { materials: out, dropped };
}
