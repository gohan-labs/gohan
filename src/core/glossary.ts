import type { GlossaryCategory, GlossaryTerm, GroundedClaim, ProjectGlossary } from "./types";

// ProjectGlossary — the STT-correction dictionary, built from ALREADY-GROUNDED
// data (no re-ingest). Deterministic: scan the grounded claim text for known tech
// terms, attach their likely STT misrecognitions (aliases) and the file:line where
// the term was grounded. Used later to fix mis-HEARD terms (never meaning, never
// the user's own gaps).
//
// Two sources of terms:
//   - PROJECT terms detected in the grounded claims (carry real sourceRefs).
//   - COMMON tech terms from a small static dictionary (alias coverage), included
//     only when the canonical term actually appears in the grounded claims.

interface DictEntry {
  canonical: string;
  category: GlossaryCategory;
  /** Likely STT misrecognitions / spacing / casing variants. */
  aliases: string[];
  /** Extra surface forms that COUNT as "the term appears" when scanning claims. */
  surface?: string[];
  /** The product/app name — emphasized in the STT bias prompt. */
  product?: boolean;
}

// Curated tech dictionary. Aliases are real STT failure modes (the brief's
// examples included). Kept small and high-precision on purpose.
export const TECH_DICTIONARY: DictEntry[] = [
  { canonical: "FastAPI", category: "framework", aliases: ["fast api", "fast-api", "fast ap i", "fastapi framework"] },
  { canonical: "Celery", category: "library", aliases: ["salary", "sellery", "celery worker", "celeri"] },
  { canonical: "Redis", category: "service", aliases: ["red is", "readies", "reddis"] },
  { canonical: "PostgreSQL", category: "database", aliases: ["postgres", "postgre sql", "post gres", "post grid", "postgress"], surface: ["postgresql", "postgres"] },
  // "big victory" is a real (if surprising) STT mishear of "pgvector" — it has
  // surfaced repeatedly. Curated, high-precision (DECISIONS #23).
  { canonical: "pgvector", category: "library", aliases: ["pg vector", "pg-vector", "peegee vector", "p g vector", "big victory"], surface: ["pgvector"] },
  { canonical: "SQLAlchemy", category: "library", aliases: ["sequel alchemy", "sql alchemy", "sqlalchemy orm"], surface: ["sqlalchemy"] },
  { canonical: "Server-Sent Events", category: "concept", aliases: ["sse", "server sent events", "server-sent event"], surface: ["server-sent events", "sse"] },
  { canonical: "Anthropic", category: "service", aliases: ["anthropic", "anthropik"] },
  { canonical: "OpenAI", category: "service", aliases: ["open ai", "open-ai"], surface: ["openai"] },
  { canonical: "Gemini", category: "service", aliases: ["gemeni", "gemine"] },
  { canonical: "Open Graph", category: "concept", aliases: ["og image", "open-graph"], surface: ["open graph"] },
  { canonical: "Universal Link", category: "concept", aliases: ["universal links", "deep link"], surface: ["universal link"] },
  { canonical: "uvicorn", category: "library", aliases: ["you vicorn", "uvi corn"] },
  { canonical: "Pydantic", category: "library", aliases: ["pie dantic", "pedantic"], surface: ["pydantic"] },
  { canonical: "Firebase", category: "service", aliases: ["fire base"] },
];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Does `term` (canonical or a surface form) appear as a word in the text? */
function mentioned(text: string, entry: DictEntry): boolean {
  const forms = [entry.canonical.toLowerCase(), ...(entry.surface ?? [])];
  const lower = text.toLowerCase();
  return forms.some((f) => new RegExp(`(?<![a-z0-9])${escapeRe(f)}(?![a-z0-9])`, "i").test(lower));
}

export function buildGlossary(projectId: string, claims: GroundedClaim[], builtAt: string): ProjectGlossary {
  const terms: GlossaryTerm[] = [];
  for (const entry of TECH_DICTIONARY) {
    const refs = new Set<string>();
    let seen = false;
    for (const c of claims) {
      if (!mentioned(c.text, entry)) continue;
      seen = true;
      for (const cit of c.citations) {
        if (cit.resolves && cit.line != null) refs.add(`${cit.file}:${cit.line}`);
      }
    }
    if (!seen) continue; // only include terms actually grounded in this project
    terms.push({
      canonical: entry.canonical,
      aliases: entry.aliases,
      category: entry.category,
      sourceRefs: [...refs],
      ...(entry.product ? { product: true } : {}),
    });
  }
  terms.sort((a, b) => a.canonical.localeCompare(b.canonical));
  return { project_id: projectId, terms, built_at: builtAt };
}
