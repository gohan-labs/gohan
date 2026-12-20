import { loadEnv, requireRepoPath } from "./core/env";
import { ingest } from "./core/ingest";
import type { Citation, GroundedClaim } from "./core/types";

// M0 CLI: point at a repo, print a cited, confidence-labeled brief.
//   npm run ingest -- [repoPath] [--topic <name>] [--reingest] [--no-support]

loadEnv();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(name);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

function confBadge(c: string): string {
  if (c === "observed") return green("[observed]");
  if (c === "inferred") return yellow("[inferred]");
  return red("[uncertain]");
}

function citeLine(c: Citation): string {
  const loc = c.line != null ? `${c.file}:${c.line}${c.lines ? `-${c.lines[1]}` : ""}` : c.file;
  const resolve = c.resolves ? green("✓ citation resolves") : red("✗ does NOT resolve");
  let support = "";
  if (c.support) {
    const tag = c.support.supports === "yes" ? green("support:yes") : yellow(`support:${c.support.supports}`);
    support = ` · ${tag}`;
    if (c.support.unsupported_span) support += yellow(` · unsupported: “${c.support.unsupported_span}”`);
  }
  return `      ${loc}  ${resolve}${support}  ${dim(c.resolveNote)}`;
}

function printClaim(c: GroundedClaim, i: number): void {
  let downgrade = "";
  if (c.model_confidence && c.model_confidence !== c.confidence)
    downgrade = dim(`  (model said ${c.model_confidence} → downgraded: badge never out-runs evidence)`);
  console.log(`  ${i}. ${confBadge(c.confidence)} ${c.text}${downgrade}`);
  for (const cit of c.citations) console.log(citeLine(cit));
  if (c.citations.length === 0) console.log(red("      (no citations — flagged)"));
}

async function main() {
  const repoPath = process.argv[2] && !process.argv[2].startsWith("--")
    ? process.argv[2]
    : requireRepoPath();

  console.log(bold(`\nGrounding ${repoPath}`));
  console.log(dim("(signpost-first, search-then-read, no embeddings; ingest once and cache)\n"));

  const result = await ingest({
    repoPath,
    topic: arg("--topic"),
    forceReingest: flag("--reingest"),
    runSupport: flag("--no-support") ? false : undefined,
  });

  const { brief, signpost, cacheHits, auditPath } = result;

  console.log(bold("PRODUCT SUMMARY") + dim("  (from signpost — high-signal files)"));
  console.log("  " + brief.product_summary + "\n");

  console.log(bold("TARGET USERS"));
  for (const u of brief.target_users) console.log("  • " + u);
  console.log("");

  console.log(bold("CORE WORKFLOWS"));
  for (const w of brief.core_workflows) console.log("  • " + w);
  console.log("");

  if (brief.least_certain.length > 0) {
    console.log(bold("WHAT I'M LEAST SURE ABOUT") + dim("  (verify these first)"));
    brief.least_certain.forEach((c, i) => printClaim(c, i + 1));
    console.log("");
  }

  console.log(bold("GROUNDED CLAIMS") + dim("  (cited to file:line)"));
  console.log(
    dim('  Note: "citation resolves" means the file:line exists — NOT that the code') +
      "\n" +
      dim("  confirms the claim. Semantic confirmation is the M2 confirm/correct pass.\n"),
  );
  brief.claims.forEach((c, i) => printClaim(c, i + 1));
  console.log("");

  console.log(bold("TRIAGE"));
  console.log(`  files read: ${brief.triage.files_read} · files skipped: ${brief.triage.files_skipped}`);
  if (brief.triage.no_evidence_topics.length)
    console.log(`  no evidence for: ${brief.triage.no_evidence_topics.join(", ")}`);
  console.log(`  candidate topics: ${signpost.candidate_topics.join(", ")}`);
  console.log(
    dim(`  cache: signpost=${cacheHits.signpost ? "hit" : "built"} topic=${cacheHits.topic ? "hit" : "built"}`),
  );
  console.log(dim(`  audit log (exactly what was sent): ${auditPath}\n`));

  if (brief.withheld.length === 0) {
    console.log(bold("INTEGRITY GUARD") + dim("  (badge must never out-run evidence)"));
    console.log(green("  ✅ no claims withheld; no badge out-runs its evidence\n"));
  } else {
    console.log(red(bold(`WITHHELD — FAILED INTEGRITY (${brief.withheld.length})`)) + dim("  (not shown above; regression to investigate)"));
    for (const w of brief.withheld) {
      console.log(red(`  ✗ ${w.claim.id} [${w.claim.confidence}] ${w.claim.text}`));
      for (const r of w.reasons) console.log(red(`      ${r}`));
    }
    console.log("");
  }
}

main().catch((err) => {
  console.error("\n" + red("Ingest failed: ") + (err?.message ?? err));
  process.exit(1);
});
