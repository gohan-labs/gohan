import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { planMigration } from "../src/core/memoryMigration";
import type { WikiPage } from "../src/core/wikiStore";

// 30 §6 — the migration's planning rule on a synthetic page. Runs on wikis from earlier paid experiments (fictional
// users) are checked outside this repository.
// Also proves (public, 64 review r1 S2-1): the command refuses a folder outside the system temp folder, and dry-runs a
// fictional wiki built inside it without writing anything.

const run = promisify(execFile);
const ROOT = path.join(import.meta.dirname, "..");

const TODAY = "2026-06-30";

test("an entry whose day has two items with its sources gets no pointer (no guessing)", () => {
  const pg: WikiPage = { slug: "a", title: "a", type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
    timeline: [{ id: "e1", date: "2026-03-02", text: "x", provenance: "inferred", sources: ["s1"], origin: "nightly:2026-03-02" }] };
  const day = { date: "2026-03-02", summary: "", questions: [], answers: [], created_at: "", items: [{ id: "i1", text: "a", kind: "did" as const, sources: ["s1"] }, { id: "i2", text: "b", kind: "decided" as const, sources: ["s1"] }] };
  const r = planMigration([pg], [day], TODAY, "migrate:x");
  assert.deepEqual([r.changes.length, r.stats.entriesAmbiguous], [0, 1]);
});


test("the command refuses a folder outside the temp folder and dry-runs a fictional wiki inside it", async () => {
  const cli = path.join(ROOT, "src", "migrateMemory.ts");
  // the file-system root is never under the temp folder (the repository itself may be, e.g. a copy in /tmp); it has no
  // pages/, so without the check the dry run would succeed
  const outside = path.parse(ROOT).root;
  await assert.rejects(run(process.execPath, ["--import", "tsx", cli, "--wiki", outside], { cwd: ROOT }), (e: any) => /refused: .* is not under/.test(String(e.stderr)));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-migrate-"));
  try {
    const pg: WikiPage = { slug: "kite-shop", title: "Kite shop", type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
      timeline: [{ id: "e1", date: "2026-03-02", text: "ordered fabric", provenance: "inferred", sources: ["s1"], origin: "nightly:2026-03-02" }] };
    await fs.mkdir(path.join(dir, "pages"), { recursive: true });
    await fs.writeFile(path.join(dir, "pages", "kite-shop.json"), JSON.stringify(pg));
    const { stdout } = await run(process.execPath, ["--import", "tsx", cli, "--wiki", dir], { cwd: ROOT });
    assert.match(stdout, /^dry run · pages \d+ · entries pointed 0 \(ambiguous 0, no match 1\)/); // it read the fictional entry
    assert.ok(!(await fs.readdir(dir)).includes("migrations"), "a dry run writes nothing");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
