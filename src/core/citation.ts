import type { RepoSource } from "./repoSource";
import type { Citation, SupportCheck } from "./types";
import type { ModelClient } from "./modelClient";
import { redact } from "./redaction";
import { z } from "zod/v4";

// SAFETY-CRITICAL: citation verification.
//
// IMPORTANT — this is STRUCTURAL ONLY in M0. `resolves: true` means exactly one
// thing: "the cited file:line exists in the real repo at the indexed commit."
// It does NOT mean the cited code supports the claim. That is a SEMANTIC question,
// and only M2's confirm/correct pass settles it. The UI must word the badge as
// "citation resolves", never "claim confirmed".
//
// The cheap optional second pass (semanticSupportCheck) asks a model "does this
// excerpt support this claim?" — it's an advisory signal stored on the citation,
// not a source of truth.

const MAX_EXCERPT_LINES = 40;

export interface VerifyResult {
  resolves: boolean;
  resolveNote: string;
  excerpt: string | null;
}

/**
 * Structural verification: does file:line resolve? Catches the failure modes
 * the M0 requirement names — a citation to a file that doesn't exist, or to a
 * line beyond the end of the file.
 */
export async function verifyStructural(
  source: RepoSource,
  file: string,
  line: number | null,
  lines: [number, number] | null,
): Promise<VerifyResult> {
  if (!file || file.trim() === "") {
    return { resolves: false, resolveNote: "empty file path", excerpt: null };
  }
  if (!(await source.exists(file))) {
    return { resolves: false, resolveNote: `file not found: ${file}`, excerpt: null };
  }
  const total = await source.lineCount(file);
  if (total === 0) {
    return { resolves: false, resolveNote: `file is empty: ${file}`, excerpt: null };
  }

  // Determine the cited span.
  let start: number | null = null;
  let end: number | null = null;
  if (lines) {
    [start, end] = lines;
  } else if (line != null) {
    start = line;
    end = line;
  }

  // File-only citation (no line): resolves, but show the head as a weak excerpt.
  if (start == null || end == null) {
    const head = await source.readLines(file, 1, Math.min(total, 12));
    return {
      resolves: true,
      resolveNote: `file exists (${total} lines); no specific line cited`,
      excerpt: redact(head),
    };
  }

  if (start < 1 || start > total) {
    return {
      resolves: false,
      resolveNote: `line ${start} out of range (file has ${total} lines)`,
      excerpt: null,
    };
  }
  if (end < start) {
    return { resolves: false, resolveNote: `range end ${end} < start ${start}`, excerpt: null };
  }
  const clampedEnd = Math.min(end, total, start + MAX_EXCERPT_LINES - 1);
  const excerpt = await source.readLines(file, start, clampedEnd);
  const note =
    end > total
      ? `start resolves; range end ${end} clamped to ${total}`
      : `resolves: ${file}:${start}${end > start ? `-${end}` : ""} (file has ${total} lines)`;
  return { resolves: true, resolveNote: note, excerpt: redact(excerpt) };
}

const SupportSchema = z.object({
  supports: z.enum(["yes", "no", "unclear"]),
  reason: z.string(),
  /** When support != "yes", the exact phrase in the claim the excerpt fails to back. "" otherwise. */
  unsupported_span: z.string(),
});

/**
 * OPTIONAL cheap semantic second-pass. Advisory only — does NOT make a claim
 * "confirmed true". Uses the bulk role. Excerpt is already redacted by verify.
 */
export async function semanticSupportCheck(
  model: ModelClient,
  claimText: string,
  excerpt: string,
): Promise<SupportCheck> {
  const system =
    "You check whether a code excerpt supports a stated claim about a system. " +
    "Answer strictly: 'yes' only if the excerpt directly evidences the WHOLE claim, " +
    "'no' if it contradicts or is irrelevant, 'unclear' if it's related but not " +
    "decisive OR if part of the claim is not backed. Be conservative — default to " +
    "'unclear' when unsure. Give one short reason. If support is not 'yes', set " +
    "unsupported_span to the exact phrase from the claim that the excerpt does NOT " +
    "back (e.g. an over-qualifier like 'published'); otherwise set it to \"\".";
  const user = `CLAIM:\n${claimText}\n\nCODE EXCERPT:\n${redact(excerpt)}\n\nDoes the excerpt support the claim?`;
  const out = await model.extract("bulk", {
    system,
    user,
    schema: SupportSchema,
    label: "support_check",
    maxTokens: 1024,
  });
  return {
    supports: out.supports,
    reason: out.reason,
    unsupported_span: out.unsupported_span.trim() ? out.unsupported_span.trim() : null,
    model: model.modelFor("bulk"),
  };
}

/**
 * Apply verification (and optional support check) to a raw citation, producing a
 * fully-populated Citation. Used by the grounder after the model proposes claims.
 */
export async function resolveCitation(
  source: RepoSource,
  raw: { file: string; line: number | null; lines: [number, number] | null },
  opts: { model?: ModelClient; claimText?: string; runSupport?: boolean } = {},
): Promise<Citation> {
  const v = await verifyStructural(source, raw.file, raw.line, raw.lines);
  let support: SupportCheck | null = null;
  if (v.resolves && v.excerpt && opts.runSupport && opts.model && opts.claimText) {
    try {
      support = await semanticSupportCheck(opts.model, opts.claimText, v.excerpt);
    } catch {
      support = null; // advisory only; never block on it
    }
  }
  return {
    file: raw.file,
    line: raw.line,
    lines: raw.lines,
    resolves: v.resolves,
    resolveNote: v.resolveNote,
    excerpt: v.excerpt,
    support,
  };
}
