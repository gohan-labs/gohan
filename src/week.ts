import { loadEnv, sourceRepo } from "./core/env";
import { dataDir } from "./core/ingest";
import { formatWeek, weekStats } from "./core/week";

// `npm run week [-- YYYY-MM-DD]` — PLAN_IMPROVE §5 / §11 0.7: the weekly report (counts only) for the 7 days ending on
// the given day (default today). Replaces the baseline week's manual tally; no app-activity section.
loadEnv();
const end = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2]) ? process.argv[2] : new Date().toLocaleDateString("sv-SE");
console.log(formatWeek(await weekStats(dataDir(), end, { repoRoot: sourceRepo() })));
