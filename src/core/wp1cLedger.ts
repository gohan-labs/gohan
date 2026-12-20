import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Where the spending ledger is: always given explicitly, in WP1C_BUDGET_LEDGER (an absolute path to a JSON file
 * `{ "groups": { "<group>": { "capUsd": n, "usedUsd": n } } }`). There is no default file, so a paid run without it
 * stops here, before any key is read or anything is sent.
 */
export function budgetLedger(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.WP1C_BUDGET_LEDGER?.trim();
  if (!file) throw new Error("paid run needs WP1C_BUDGET_LEDGER (the absolute path of a spending ledger JSON file)");
  if (!path.isAbsolute(file)) throw new Error("WP1C_BUDGET_LEDGER must be an absolute path");
  return file;
}

/**
 * Spend carried across paid WP1c runs. A per-run budget alone resets when a run starts in a new directory, so every
 * paid mode must name its group, inherits what the group already used, and can't go below that. Runs in one group are
 * expected one at a time: two concurrent runs would each see the same starting amount.
 */
export async function openBudgetGroup(group: string | undefined, capUsd: number, file = budgetLedger()) {
  if (!group) throw new Error("paid run needs WP1C_BUDGET_GROUP (a group in the spending ledger)");
  const read = async () => {
    const groups = JSON.parse(await fs.readFile(file, "utf8")).groups ?? {};
    const entry = groups[group];
    if (!Object.hasOwn(groups, group)) throw new Error(`unknown budget group ${group}: add it to the ledger before a paid run`);
    if (!Number.isFinite(entry?.usedUsd) || entry.usedUsd < 0 || !Number.isFinite(entry?.capUsd)) throw new Error(`invalid ledger entry for ${group}`);
    return entry as { capUsd: number; usedUsd: number };
  };
  const opened = await read();
  if (opened.capUsd !== capUsd) throw new Error(`budget group ${group} has cap $${opened.capUsd}, this run declares $${capUsd}`);
  if (opened.usedUsd >= capUsd) throw new Error(`budget group ${group} is exhausted`);
  return {
    usedUsd: opened.usedUsd,
    /** What the run starts from: never less than the ledger, whatever a predecessor report claims. */
    inherit: (claimedUsd: number) => {
      if (!Number.isFinite(claimedUsd) || claimedUsd < 0) throw new Error("invalid predecessor spend");
      return Math.max(claimedUsd, opened.usedUsd);
    },
    /** Call on every save, with committed + retained allocations, so a crash keeps an in-flight reservation on record.
     * A reservation settling for less lowers the figure again, but never below what this run inherited. */
    record: async (usedUsd: number) => {
      if (!Number.isFinite(usedUsd) || usedUsd < 0) throw new Error("invalid spend");
      const ledger = JSON.parse(await fs.readFile(file, "utf8"));
      const next = Math.max(usedUsd, opened.usedUsd);
      if (next === ledger.groups[group].usedUsd) return;
      ledger.groups[group].usedUsd = next;
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(ledger, null, 2) + "\n");
      await fs.rename(tmp, file);
    },
  };
}
