import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate, undoMigration } from "./core/memoryMigration";

// `npx tsx src/migrateMemory.ts --wiki <dir> [--apply | --undo <manifest>]` — docs/gohan/30 §6, code only (no model).
// Default is a dry run that prints statistics only (never page text). THIS ROUND it refuses any folder outside the
// system temp folder: it runs on fictional data and temp copies only (author 11-24: real data after the eval passes).

async function main() {
  const argv = process.argv.slice(2);
  const val = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const dir = val("--wiki");
  if (!dir) throw new Error("--wiki <folder> is required (no default: it never guesses a real wiki)");
  const real = await fs.realpath(dir);
  const tmp = await fs.realpath(os.tmpdir());
  if (!real.startsWith(tmp + path.sep)) throw new Error(`refused: ${real} is not under ${tmp} — this round runs on temp copies only`);
  const today = new Date().toLocaleDateString("sv-SE");
  if (val("--undo")) {
    // review S3: the manifest must be one this tool wrote — inside <wiki>/migrations/ (so inside the temp folder too);
    // undo renames it, so a path outside would rename an arbitrary file
    const manifest = await fs.realpath(path.resolve(val("--undo")!));
    const mdir = path.join(real, "migrations");
    if (!manifest.startsWith(mdir + path.sep) || !manifest.endsWith(".json")) throw new Error(`refused: the manifest must be a .json file in ${mdir}`);
    const r = await undoMigration(real, manifest);
    console.log(`undone ${r.undone}; kept ${r.kept} (changed by the author since, or gone)`);
    return;
  }
  const r = await migrate(real, { apply: argv.includes("--apply"), today });
  const s = r.stats;
  console.log(`${argv.includes("--apply") ? "applied" : "dry run"} · pages ${s.pages} · entries pointed ${s.entriesPointed} (ambiguous ${s.entriesAmbiguous}, no match ${s.entriesNoMatch}) · steps folded ${s.stepsFolded} · dormant proposals ${s.dormant}${r.manifest ? ` · manifest ${r.manifest}` : ""}`);
}

main().catch((e) => { console.error(String(e?.message ?? e)); process.exitCode = 1; });
