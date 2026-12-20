import { loadEnv, requireRepoPath } from "./core/env";
import { LocalPathSource } from "./core/localPathSource";
import { JsonStore } from "./core/store";
import { dataDir } from "./core/ingest";
import { AnthropicClient } from "./core/anthropicClient";
import { AuditLog } from "./core/audit";
import { coach } from "./core/coachTemplates";
import { prepareTopic } from "./core/topicPrep";

// Build (or load cached) the ProjectGlossary + SpeakingUnit + bounded SessionPlan for a
// topic, then DUMP the lesson plan and sample coach utterances for review. Grounds the
// topic on demand (lazy, cached) via the same prepareTopic pipeline the server uses — so
// this also exercises the M2 W0 "start a session for ANY topic" path offline.
//   npm run unit -- [repoPath] [--topic <name>] [--rebuild]

loadEnv();
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

async function main() {
  const repoPath =
    process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : requireRepoPath();
  const rebuild = process.argv.includes("--rebuild");
  const ti = process.argv.indexOf("--topic");
  const topicArg = ti >= 0 ? process.argv[ti + 1] : undefined;
  const topic = topicArg && !topicArg.startsWith("--") ? topicArg : "product-overview";

  const projectId = new LocalPathSource(repoPath).id();
  const store = new JsonStore(dataDir());
  const audit = new AuditLog(store.dir(projectId), "unit-" + new Date().toISOString().replace(/[:.]/g, "-"));

  console.log(bold(`\nSpeakingUnit build — ${topic}\n`));
  const { unit, plan, focus, glossary } = await prepareTopic(
    store,
    () => new AnthropicClient(audit),
    projectId,
    topic,
    repoPath,
    { rebuild },
  );

  console.log(bold("PROJECT GLOSSARY") + dim("  (STT-correction dictionary, from grounded data)"));
  for (const t of glossary.terms)
    console.log(`  ${t.canonical} [${t.category}] aliases: ${t.aliases.join(", ")}${t.sourceRefs.length ? dim("  ← " + t.sourceRefs.join(", ")) : ""}`);
  console.log("");

  console.log(bold(`FOCUS CLAIMS (bounded ~${plan.est_minutes} min, ${focus.length} claims)`));
  for (const c of focus) console.log(`  • [${c.confidence}/${c.kind}] ${c.text}`);
  console.log("");

  console.log(bold("UNIT — learning goal"));
  console.log("  " + unit.learning_goal + "\n");
  console.log(bold("UNIT — spoken_versions") + dim("  (hidden lesson plan; revealed step-by-step at runtime)"));
  for (const r of ["simple", "natural", "pm", "engineer"] as const)
    console.log(`  ${r}: ${unit.spoken_versions[r]}`);
  console.log("\n" + bold("UNIT — vocabulary") + "  " + unit.vocabulary.join(", ") + "\n");

  console.log(bold("SESSION PLAN") + dim(`  (${plan.est_minutes} min · target: the 'natural' overview)`));
  for (const m of plan.materials) {
    console.log(dim(`  — claim ${m.claim_id}`));
    console.log(`    concept: ${m.concept_explanation}`);
    console.log(`    shadow:  “${m.shadow_phrase}”`);
    console.log(`    frame:   ${m.frame}`);
    console.log(`    lang frames: ${m.language_frames.join(" | ")}`);
    console.log(`    vocab:   ${m.vocabulary.join(", ")}`);
    for (const a of m.anticipated_adversarial) console.log(`    adversarial: “${a.question}”  ${dim("(" + a.cite + ")")}`);
  }
  console.log("");

  // SAMPLE COACH UTTERANCES — deterministic delivery of the generated material.
  const m0 = plan.materials[0];
  console.log(bold("SAMPLE COACH UTTERANCES") + dim("  (deterministic delivery; reactive steps use the model live)"));
  console.log(dim("\n[LISTEN — piece 1 of 3, one shadowable chunk]"));
  console.log("  " + coach.listenChunk(m0?.shadow_phrase ?? "", 1, plan.materials.length).replace(/\n/g, "\n  "));
  console.log(dim("\n[SHADOW — same chunk]"));
  console.log("  " + coach.shadow(m0?.shadow_phrase ?? "").replace(/\n/g, "\n  "));
  console.log(dim("\n[COMPREHENSION STALL → concept-first]"));
  if (m0) console.log("  " + coach.comprehension(m0).replace(/\n/g, "\n  "));
  console.log(dim("\n[ADVERSARIAL]"));
  const adv = m0?.anticipated_adversarial[0]?.question ?? "";
  console.log("  " + coach.adversarial(adv).replace(/\n/g, "\n  "));
  console.log("");

  await audit.flush();
}

main().catch((e) => {
  console.error("unit build failed:", e?.message ?? e);
  process.exit(1);
});
