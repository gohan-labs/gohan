// The concrete, testable repo-reader policy (brief §15.3).
//
// "A reliable repo reader, not a vague grep": an explicit hard-exclude list,
// priority files for the signpost pass, and per-topic search queries. Keeping
// this as data (not buried in logic) makes it auditable and unit-testable.

/**
 * HARD EXCLUDE — never listed, never read, never sent to a model.
 * Reinforces the privacy invariant: secret *files* never even open. (Secret
 * *values* that sneak into other files are caught separately by redaction.)
 * Matching is by path segment or suffix, case-insensitive where noted.
 */
export const HARD_EXCLUDE = {
  // Directory names (matched as a path segment anywhere in the relative path).
  dirs: [
    ".git",
    ".venv",
    "venv",
    "env",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "_scratch",
    "tmp",
    ".tmp-upload",
    "dist",
    "build",
    ".next",
    "coverage",
    "evidence", // local QA artifacts (gitignored in some repos)
    ".claude",
    ".idea",
    ".vscode",
  ],
  // Exact basenames to drop.
  files: [".DS_Store"],
  // Basename prefixes that mark env/secret files. Anything starting with ".env"
  // is excluded (covers .env, .env.dev, .env.qa, .env.production.example, ...).
  basenamePrefixes: [".env"],
  // File extensions to drop (binaries, lockfiles, archives, media).
  exts: [
    ".pyc", ".pyo", ".pyd", ".so", ".dylib", ".dll", ".o", ".a",
    ".log", ".lock", ".bin", ".dat",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".svg", ".pdf",
    ".zip", ".gz", ".tar", ".tgz", ".whl", ".egg",
    ".woff", ".woff2", ".ttf", ".eot", ".mp3", ".mp4", ".mov", ".wav",
  ],
  // Specific lockfile basenames (no leading dot / odd extensions).
  lockfiles: ["poetry.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Pipfile.lock"],
  // Skip files larger than this (bytes) — likely generated/data, not source.
  maxFileBytes: 400_000,
};

/**
 * PRIORITY files for the signpost pass — high-signal, read first, not every source file.
 * Ordered: more important first. Matched against the relative path (basename or prefix).
 */
export const SIGNPOST_PRIORITY = {
  // Exact basenames anywhere in the tree.
  basenames: [
    "README.md", "README", "CLAUDE.md", "CONTRACT.md", "ARCHITECTURE.md",
    "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile",
    "package.json", "go.mod", "Cargo.toml",
    "Dockerfile", "Makefile",
  ],
  // Path prefixes / glob-ish hints for entrypoints and routes.
  pathHints: [
    "docker-compose", // any docker-compose*.yml at root
    "app/main", "app/api", "main.py", "app.py", "manage.py", "wsgi.py", "asgi.py",
    "src/index", "src/main", "src/app",
    "app/__init__", "app/routes", "app/router", "app/server",
  ],
  // Directories whose top-level files are high-signal for structure.
  docsDirs: ["docs"],
};

/**
 * TOPIC QUERIES — map a speaking topic to keyword search terms for the
 * search-then-read retriever. The first topic for a fresh repo defaults to
 * "product-overview" (brief §13: "what the product does", then core data/flow).
 */
export const TOPIC_QUERIES: Record<string, string[]> = {
  "product-overview": [
    "FastAPI", "create_app", "include_router", "APIRouter", "app =",
    "def main", "title=", "description=", "version",
  ],
  "data-flow": [
    "SQLAlchemy", "sessionmaker", "create_engine", "Base.metadata",
    "Session", "select(", "insert(", "commit()", "Model", "Table",
  ],
  auth: [
    "jwt", "JWT", "token", "Authorization", "Bearer", "verify",
    "firebase", "auth", "login", "Depends(", "current_user",
  ],
  "api-routes": [
    "@router", "@app.get", "@app.post", "@app.put", "@app.delete",
    "APIRouter", "include_router", "endpoint",
  ],
  deployment: [
    "Dockerfile", "docker-compose", "celery", "worker", "nginx",
    "gunicorn", "uvicorn", "deploy", "ENV", "EXPOSE",
  ],
  "voice-pipeline": [
    "audio", "voice", "transcrib", "speech", "stt", "tts",
    "whisper", "openai", "gemini", "anthropic", "stream",
  ],
};

export const DEFAULT_FIRST_TOPIC = "product-overview";

// FIX 3 — altitude for the product-overview topic. Ranking by raw ripgrep hit
// count surfaces implementation internals (individual route modules, services).
// For an OVERVIEW meant to help you SPEAK about the product, bias selection toward
// narrative-defining / high-signal sources (app factory, main router, README,
// docs, config) and demote leaf implementation files. Deeper mechanics belong to
// specific topics (story-pipeline, feed, ...), not "overview".
export const OVERVIEW_ANCHORS =
  /(^|\/)(main|app|asgi|wsgi|server|__init__)\.py$|create_app|app[_/]factory|(^|\/)(README|CLAUDE|CONTRACT|ARCHITECTURE)[^/]*$|pyproject\.toml$|docker-compose|(^|\/)docs\//i;

// Leaf implementation modules — demoted for the overview topic only.
export const OVERVIEW_DEMOTE = /(^|\/)app\/(api|core|services|stores|jobs|validators|cards|links|onboarding)\//i;

// Files that are routers/entrypoints even though they live under a demoted dir.
const OVERVIEW_KEEP = /(router|routes|__init__|main|app)\.py$/i;

/**
 * Topic-aware ranking score. Higher = read sooner. For product-overview we use
 * explicit TIERS so the result is a balanced, speakable, *citable* set — the app
 * factory / main router (real code that defines what the system is) first, then
 * root narrative docs + project config, then deploy config, then nested docs.
 * Leaf implementation modules are demoted. Raw hit count is only a tiebreak, so
 * in-the-weeds high-hit files (app/api/cards.py, ...) no longer dominate.
 */
export function topicRankScore(topic: string, file: string, hits: number): number {
  if (topic !== "product-overview") return hits;
  const norm = file.replace(/\\/g, "/");
  const base = norm.split("/").pop() ?? norm;
  const depth = norm.split("/").length;
  let s: number;

  if (/(^|\/)(main|app|asgi|wsgi|server)\.py$/i.test(norm) || /create_app/i.test(norm)) {
    s = 1000; // app factory / main entrypoint + router wiring — most citable
  } else if (/(^|\/)app\/__init__\.py$/i.test(norm) || /^(routes?|router)\.py$/i.test(base)) {
    s = 850; // router aggregator / package init
  } else if (depth === 1 && /^(README|CLAUDE|CONTRACT|ARCHITECTURE)/i.test(base)) {
    s = 800; // ROOT narrative docs (not scattered sub-dir READMEs)
  } else if (base === "pyproject.toml" || base === "package.json") {
    s = 780; // project identity / deps
  } else if (/^docker-compose/i.test(base)) {
    s = 600;
  } else if (base === "Dockerfile" || base === "Makefile") {
    s = 520;
  } else if (/\.md$/i.test(base) || norm.startsWith("docs/")) {
    s = 300; // nested docs — useful but lower altitude
  } else {
    s = signpostScore(norm); // any other priority file
  }

  if (OVERVIEW_DEMOTE.test(norm) && !OVERVIEW_KEEP.test(base)) s -= 400; // leaf impl
  s += Math.min(hits, 5); // tiebreak only
  return s;
}

export function isOverviewTopic(topic: string): boolean {
  return topic === "product-overview";
}

/** Does this relative path hit the hard-exclude denylist? Returns a reason if so. */
export function excludeReason(relPath: string, sizeBytes?: number): string | null {
  const norm = relPath.replace(/\\/g, "/");
  const segments = norm.split("/");
  const base = segments[segments.length - 1] ?? norm;
  const lower = base.toLowerCase();

  for (const seg of segments) {
    if (HARD_EXCLUDE.dirs.includes(seg)) return `excluded dir: ${seg}/`;
  }
  if (HARD_EXCLUDE.files.includes(base)) return `excluded file: ${base}`;
  if (HARD_EXCLUDE.lockfiles.includes(base)) return `lockfile: ${base}`;
  for (const prefix of HARD_EXCLUDE.basenamePrefixes) {
    if (lower.startsWith(prefix)) return `secret/env file: ${base}`;
  }
  for (const ext of HARD_EXCLUDE.exts) {
    if (lower.endsWith(ext)) return `binary/non-source ext: ${ext}`;
  }
  if (sizeBytes !== undefined && sizeBytes > HARD_EXCLUDE.maxFileBytes) {
    return `too large: ${sizeBytes} bytes > ${HARD_EXCLUDE.maxFileBytes}`;
  }
  return null;
}

/** Signpost priority score: higher = read sooner. 0 = not a priority file. */
export function signpostScore(relPath: string): number {
  const norm = relPath.replace(/\\/g, "/");
  const base = norm.split("/").pop() ?? norm;
  let score = 0;
  const idx = SIGNPOST_PRIORITY.basenames.indexOf(base);
  if (idx >= 0) score += 100 - idx;
  for (const hint of SIGNPOST_PRIORITY.pathHints) {
    if (norm.includes(hint)) score += 30;
  }
  if (base.startsWith("docker-compose")) score += 40;
  for (const dir of SIGNPOST_PRIORITY.docsDirs) {
    // Top-level docs files only (docs/foo.md), not deep nesting.
    if (norm.startsWith(dir + "/") && norm.split("/").length === 2) score += 15;
  }
  return score;
}

export function queriesForTopic(topic: string): string[] {
  return TOPIC_QUERIES[topic] ?? topic.split(/[\s\-_/]+/).filter((t) => t.length > 2);
}
