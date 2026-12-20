// SAFETY-CRITICAL: redaction. The privacy invariant (brief §13, Appendix) is
// "a .env/secret value never enters a prompt." Two layers protect this:
//   1. The hard-exclude denylist (repoPolicy) means secret FILES never open.
//   2. This redactor is the net for secret VALUES that appear INSIDE source files
//      we do read (hardcoded keys, connection strings, inline tokens).
//
// Design bias: OVER-redact. A masked non-secret costs nothing; a leaked secret
// breaks the whole premise. Every excerpt passes through redactText() before it
// can reach a model prompt or the audit log.

export interface Redaction {
  reason: string;
  count: number;
}

export interface RedactionResult {
  redacted: string;
  redactions: Redaction[];
  /** True if anything was masked. */
  changed: boolean;
}

const MASK = (reason: string) => `«REDACTED:${reason}»`;

// Key names that signal a secret value follows. Broad on purpose.
const SECRET_KEY =
  /(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|signing|encryption|bearer|auth[_-]?token|session[_-]?key|refresh[_-]?token|dsn|sentry|webhook[_-]?secret)/i;

// Value SHAPES that are secrets regardless of the key name.
const VALUE_SHAPES: { reason: string; re: RegExp }[] = [
  // PEM private key blocks (multi-line).
  { reason: "pem-private-key", re: /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g },
  // AWS access key id.
  { reason: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // OpenAI-style keys.
  { reason: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  // Slack tokens.
  { reason: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  // GitHub tokens.
  { reason: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  // Google API keys.
  { reason: "google-key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  // Google OAuth access and refresh tokens, and client secrets.
  { reason: "google-oauth", re: /\bya29\.[A-Za-z0-9_-]{20,}|\b1\/\/[A-Za-z0-9_-]{30,}|\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  // Notion integration tokens.
  { reason: "notion-token", re: /\b(?:ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{30,})\b/g },
  // An Authorization header's value.
  { reason: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}=*/g },
  // JWT (three base64url segments).
  { reason: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Credentials embedded in a URL: scheme://user:password@host
  { reason: "url-credentials", re: /\b([a-z][a-z0-9+.-]*):\/\/([^\s:/@]+):([^\s:/@]+)@/gi },
];

/**
 * Mask the VALUE in an assignment whose KEY looks secret. Handles:
 *   ENV:    KEY=value            KEY = value
 *   shell:  export KEY=value
 *   python: KEY = "value"        KEY: str = "value"
 *   json:   "key": "value"
 *   yaml:   key: value
 * We match a key token, an assignment operator (= or :), then the value to EOL,
 * and replace the value if the key matched SECRET_KEY.
 */
function maskAssignments(text: string, redactions: Map<string, number>): string {
  // key <op> value-to-end-of-line. When the key is secret we mask the ENTIRE
  // remainder (value + any trailing comment), so nothing leaks past the operator.
  //
  // The leading group also consumes a YAML/compose list-item bullet ("- ", "* "),
  // so `environment:` lists like `- POSTGRES_PASSWORD=hunter2` are masked too — not
  // just plain `KEY=VALUE`. A secret-keyed literal is masked regardless of the
  // value's length/entropy or the delimiter (`=` vs `:`).
  const lineRe = /^(\s*(?:[-*]\s+)?(?:export\s+)?["']?)([A-Za-z_][A-Za-z0-9_.\-]*)(["']?\s*[:=]\s*)(.+)$/;
  return text
    .split("\n")
    .map((line) => {
      const m = line.match(lineRe);
      if (!m) return line;
      const key = m[2] ?? "";
      const value = m[4] ?? "";
      if (!SECRET_KEY.test(key)) return line;
      const trimmed = value.replace(/^["'`]|["'`,;]+$/g, "").trim();
      // Don't mask an empty value.
      if (trimmed.length === 0) return line;
      // POLICY (documented decision): a `${VAR}` / `${VAR:-default}` value is a
      // VARIABLE REFERENCE, not a live secret. The committed default (e.g.
      // `${JWT_SECRET:-dev_secret_change_me}`, `${S3_SECRET_ACCESS_KEY:-minioadmin}`)
      // is a developer-supplied dev placeholder, already in the repo, so we leave
      // it intact rather than masking. Likewise os.environ/os.getenv lookups.
      if (/^\$\{?[A-Za-z_]/.test(trimmed) || /^os\.(?:environ|getenv)/.test(trimmed)) return line;
      // Everything else under a secret key is masked — including short literals
      // like `hunter2` and numbers (entropy/length is NOT a reason to let it through).
      bump(redactions, "secret-keyed-value");
      return `${m[1]}${key}${m[3]}${MASK("secret-keyed-value")}`;
    })
    .join("\n");
}

function bump(map: Map<string, number>, reason: string, n = 1) {
  map.set(reason, (map.get(reason) ?? 0) + n);
}

/** For tool results on their way to the model: masks only what is shaped like a secret. The key-name rules in redactText
 * would also hit ordinary fields such as `nextPageToken`, which tools hand back on purpose. */
export function redactSecretShapes(input: string): string {
  let text = input;
  for (const { reason, re } of VALUE_SHAPES) {
    text = text.replace(re, (_match, ...groups) => (reason === "url-credentials" ? `${groups[0]}://${MASK(reason)}@` : MASK(reason)));
  }
  return text;
}

export function redactText(input: string): RedactionResult {
  const redactions = new Map<string, number>();
  let text = input;

  // 1. Value-shape masking (catches secrets even without a telltale key name).
  for (const { reason, re } of VALUE_SHAPES) {
    text = text.replace(re, (match, ...groups) => {
      // url-credentials keeps scheme+host, masks only user:pass.
      if (reason === "url-credentials") {
        const scheme = groups[0];
        bump(redactions, reason);
        return `${scheme}://${MASK(reason)}@`;
      }
      bump(redactions, reason);
      return MASK(reason);
    });
  }

  // 2. Secret-keyed assignment masking.
  text = maskAssignments(text, redactions);

  const list: Redaction[] = [...redactions.entries()].map(([reason, count]) => ({ reason, count }));
  return { redacted: text, redactions: list, changed: list.length > 0 };
}

/** Convenience: redact and return just the text. */
export function redact(input: string): string {
  return redactText(input).redacted;
}
