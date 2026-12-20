import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadEnv, requireRepoPath } from "./core/env";
import { LocalPathSource } from "./core/localPathSource";
import { JsonStore } from "./core/store";
import { dataDir } from "./core/ingest";
import { AnthropicClient } from "./core/anthropicClient";
import { AuditLog } from "./core/audit";
import { SessionEngine } from "./core/sessionEngine";

// M1 text-only session driver (voice comes next). Interactive by default;
// `--demo` runs a scripted run that exercises the full arc incl. a comprehension
// stall + repair, so the loop can be shown without a live mic.
//   npm run session            (interactive — type your answers)
//   npm run session -- --demo  (scripted walkthrough)

loadEnv();
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const you = (s: string) => `\x1b[33m${s}\x1b[0m`;

// Scripted user turns for --demo (order = the arc's prompts).
const DEMO_INPUTS: string[] = [
  "Tidewell is a Node.js service that turns saved recipes into weekly meal plans and shopping lists.", // echo 1
  "It's a service where you save recipes and it quietly plans your week and writes the shopping list for you.", // own words 1
  "Recipes are single dishes, Plans are one week of meals, and Lists are the groceries a plan needs.", // echo 2
  "So the smallest thing is a Recipe, which is one dish; recipes group into a Plan for one week, and each Plan produces a List of groceries.", // own words 2
  "SQLite stores the recipes and plans, and a small job queue builds the shopping lists in the background.", // echo 3
  "uh, it saves stuff in a database and there's like a queue thing... I don't really know how the background part works", // own words 3 — STALL
  "It uses SQLite to store recipes and plans, and a job queue runs the background work like building shopping lists.", // retry
  "Tidewell is a Node.js service for a meal-planning app. You save recipes and it builds weekly plans and shopping lists. It's layered — Recipes are dishes, Plans are weeks of meals, Lists are groceries — and it runs on SQLite plus a background job queue.", // combine
  "It's an app that turns the recipes you already like into a plan for the week, so you stop wondering what to cook.", // reframe PM
  "It's a Node.js service that composes saved recipes into a Recipe-Plan-List hierarchy, with SQLite for storage and a job queue for list building.", // reframe engineer
  "No — the planner is just one piece. We store recipes in SQLite, compose weekly plans, and build shopping lists through a job queue; suggestions are only one step.", // adversarial answer
];

async function main() {
  const demo = process.argv.includes("--demo");
  const repoPath = requireRepoPath();
  const projectId = new LocalPathSource(repoPath).id();
  const store = new JsonStore(dataDir());

  const unit = await store.getUnitByTopic(projectId, "product-overview");
  const plan = unit ? (await store.listSessionPlans(projectId)).find((p) => p.unit_id === unit.id) : null;
  if (!unit || !plan) {
    console.error("No unit/plan found. Run `npm run unit` first.");
    process.exit(1);
  }

  const allClaims = await store.listClaims(projectId);
  const focus = plan.focus_claim_ids.map((id) => allClaims.find((c) => c.id === id)).filter(Boolean) as typeof allClaims;
  const glossary = await store.getGlossary(projectId);
  const model = new AnthropicClient(new AuditLog(store.dir(projectId), "session-" + new Date().toISOString().replace(/[:.]/g, "-")));
  const engine = new SessionEngine(unit, plan, model, { focus, glossary: glossary ?? undefined });

  const printAgent = (lines: string[]) => lines.forEach((l) => console.log(cyan("coach ▸ ") + l.replace(/\n/g, "\n        ")));

  let reply = await engine.start();
  printAgent(reply.agent);

  if (demo) {
    for (const input of DEMO_INPUTS) {
      console.log(you("\nyou   ▸ ") + input);
      reply = await engine.respond(input);
      console.log("");
      printAgent(reply.agent);
      if (reply.done) break;
    }
  } else {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    console.log(dim("\n(type your answer, or 'stuck' if you're stuck, or 'quit')"));
    while (!reply.done) {
      const ans = (await rl.question(you("\nyou   ▸ "))).trim();
      if (ans === "quit") break;
      const selfFlag = /^stuck$|^i'?m stuck$/i.test(ans);
      console.log("");
      reply = await engine.respond(ans, { selfFlag });
      printAgent(reply.agent);
    }
    rl.close();
  }

  await store.saveSession(engine.getSession());
  console.log(dim(`\n(session saved: ${engine.getSession().id})`));
}

main().catch((e) => {
  console.error("session failed:", e?.message ?? e);
  process.exit(1);
});
