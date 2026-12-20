import { loadEnv, requireRepoPath } from "./core/env";
import { LocalPathSource } from "./core/localPathSource";
import { JsonStore } from "./core/store";
import { dataDir } from "./core/ingest";
import { auditClaimIntegrity } from "./core/confidence";

// Standalone integrity scan over the STORED claims of a project — no API calls.
// Fails (exit 1) if any badge out-runs its evidence or any claim is un-reconciled.
//   npm run check -- [repoPath]

loadEnv();

async function main() {
  const repoPath =
    process.argv[2] && !process.argv[2].startsWith("--")
      ? process.argv[2]
      : requireRepoPath();
  const projectId = new LocalPathSource(repoPath).id();
  const store = new JsonStore(dataDir());
  const claims = await store.listClaims(projectId);

  const missingMC = claims.filter((c) => !c.model_confidence).length;
  const violations = auditClaimIntegrity(claims);

  console.log(`\nINTEGRITY CHECK — project ${projectId}`);
  console.log(`  total claims: ${claims.length}`);
  console.log(`  claims missing model_confidence (stale): ${missingMC}`);
  console.log(`  violations: ${violations.length}`);
  for (const v of violations) console.log(`   ✗ ${v.claim_id}: ${v.reason}\n       “${v.text.slice(0, 120)}”`);
  if (violations.length === 0) console.log("  ✅ no claim's badge out-runs its evidence\n");
  else {
    console.log("");
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("check failed:", e?.message ?? e);
  process.exit(1);
});
