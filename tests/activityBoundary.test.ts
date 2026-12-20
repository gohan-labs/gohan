import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";

// RFC-007 R7: app-usage data never reaches a model or an assistant tool. Every module that imports the
// activity code — directly or through other modules — must be on this allowlist.

const SRC = path.join(import.meta.dirname, "..", "src");
const ALLOWED = new Set([
  "core/activity.ts", "core/activityMap.ts", "core/activityHelper.ts", "core/activityInstall.ts", "core/activityPresence.ts",
  "activity.ts", // the CLI
  "baseline.ts", // the weekly report CLI
  "server/index.ts", // P3 routes (the server is an entry point nothing imports)
]);

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (/\.(ts|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

test("only allowlisted modules import the activity code, directly or transitively", async () => {
  const files = await walk(SRC);
  const deps = new Map<string, string[]>();
  for (const f of files) {
    const src = await fs.readFile(f, "utf8");
    const specs = [...src.matchAll(/(?:import|export)[^"'`]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]!);
    deps.set(f, specs.filter((s) => s.startsWith(".")).map((s) => {
      const base = path.resolve(path.dirname(f), s);
      return [base, base + ".ts", base + ".js", path.join(base, "index.ts")].find((c) => deps.has(c) || files.includes(c)) ?? base;
    }));
  }
  const isActivity = (f: string) => /core[\\/]activity[^\\/]*\.ts$/.test(f);
  const memo = new Map<string, boolean>();
  const reaches = (f: string, seen = new Set<string>()): boolean => {
    if (memo.has(f)) return memo.get(f)!;
    if (seen.has(f)) return false;
    seen.add(f);
    const r = (deps.get(f) ?? []).some((d) => isActivity(d) || reaches(d, seen));
    memo.set(f, r);
    return r;
  };
  const offenders = files.filter((f) => reaches(f) && !ALLOWED.has(path.relative(SRC, f).split(path.sep).join("/")));
  assert.deepEqual(offenders.map((f) => path.relative(SRC, f)), []);
  // and nothing that calls a model sits on the allowlist
  for (const rel of ALLOWED) {
    const src = await fs.readFile(path.join(SRC, rel), "utf8").catch(() => "");
    if (rel !== "server/index.ts") assert.ok(!/@anthropic-ai\/sdk|from ["'].*(assistant|nightly|dailyReview|llm|model)["']/.test(src), rel);
  }
});
