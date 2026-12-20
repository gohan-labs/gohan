import { loadEnv, requireRepoPath } from "./core/env";
import { LocalPathSource } from "./core/localPathSource";
import {
  signpostScore,
  queriesForTopic,
  excludeReason,
  DEFAULT_FIRST_TOPIC,
  topicRankScore,
  isOverviewTopic,
  OVERVIEW_ANCHORS,
} from "./core/repoPolicy";
import { search, windowsForHits } from "./core/retriever";
import { redact } from "./core/redaction";

// Dry run: exercise the WHOLE search-then-read pipeline on a real repo WITHOUT
// calling any model. Shows exactly what would be sent (already redacted), so you
// can validate grounding plumbing and privacy before spending a single token.
//   npm run dryrun -- [repoPath] [--topic <name>]

loadEnv();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const repoPath =
    process.argv[2] && !process.argv[2].startsWith("--")
      ? process.argv[2]
      : requireRepoPath();
  const topic = arg("--topic") ?? DEFAULT_FIRST_TOPIC;

  const source = new LocalPathSource(repoPath);
  console.log(`\nDRY RUN on ${repoPath} (no API calls)\n`);

  const files = await source.listFiles();
  console.log(`Candidate files after hard-exclude: ${files.length}`);

  // Privacy assertion: no .env / secret files survive listing.
  const leaks = files.filter((f) => /(^|\/)\.env/.test(f.path) || excludeReason(f.path));
  console.log(`Excluded-file leaks in candidate list: ${leaks.length} ${leaks.length ? "❌ " + leaks.map((l) => l.path).join(", ") : "✅"}`);

  const signpost = [...files]
    .map((f) => ({ p: f.path, s: signpostScore(f.path) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 12);
  console.log(`\nTop signpost files (high-signal, read first):`);
  for (const x of signpost) console.log(`  [${x.s}] ${x.p}`);

  const queries = queriesForTopic(topic);
  console.log(`\nTopic "${topic}" queries: ${queries.join(", ")}`);
  const ranked = (await search(source.rootPath(), queries)).filter((r) => !excludeReason(r.file));
  console.log(`ripgrep matched ${ranked.length} files.`);
  console.log(`  Raw hit-count order (what M0 used BEFORE FIX 3):`);
  for (const r of ranked.slice(0, 5)) console.log(`    ${r.hits} hits  ${r.file}`);

  // Mirror grounder's topic-aware altitude selection (FIX 3).
  const cand = new Map<string, number[]>();
  for (const r of ranked) cand.set(r.file, r.lines);
  if (isOverviewTopic(topic)) {
    for (const f of files) {
      if (excludeReason(f.path)) continue;
      if ((signpostScore(f.path) > 0 || OVERVIEW_ANCHORS.test(f.path)) && !cand.has(f.path)) cand.set(f.path, []);
    }
  }
  const hitsOf = (file: string) => ranked.find((r) => r.file === file)?.hits ?? 0;
  const candidates = [...cand.entries()]
    .map(([file, lines]) => ({ file, lines, score: topicRankScore(topic, file, hitsOf(file)) }))
    .filter((c) => (isOverviewTopic(topic) ? c.score > 0 : true))
    .sort((a, b) => b.score - a.score);
  console.log(`  Altitude-ranked order (what the engine sends NOW), top 7:`);
  for (const c of candidates.slice(0, 7))
    console.log(`    [score ${c.score}] ${c.file}${c.lines.length ? "" : "  (head)"}`);

  // Build + show the redacted evidence for the top candidate (what the model WOULD see).
  const top = candidates[0];
  if (top) {
    const windows: [number, number][] = top.lines.length ? windowsForHits(top.lines) : [[1, 14]];
    console.log(`\nExample redacted evidence — ${top.file} (windows: ${windows.map((w) => w.join("-")).join(", ")}):`);
    const [start, end] = windows[0]!;
    const slice = redact(await source.readLines(top.file, start, Math.min(end, start + 14)));
    console.log(
      slice
        .split("\n")
        .map((l, i) => `  ${start + i}| ${l}`)
        .join("\n"),
    );
  }
  // REDACTION AUDIT — scan real config files (compose/yaml/toml/conf) for any
  // secret-keyed literal that survives redaction. Proves FIX 2 on real data.
  const SECRET =
    /(secret|token|password|passwd|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|credential|access[_-]?key|signing|encryption|auth)/i;
  function survivingLeaks(content: string): string[] {
    const out: string[] = [];
    for (const line of content.split("\n")) {
      const m = line.match(/^\s*(?:[-*]\s+)?(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.\-]*)["']?\s*[:=]\s*(.+)$/);
      if (!m) continue;
      const key = m[1]!;
      const val = (m[2] ?? "").trim().replace(/^["']|["']$/g, "");
      if (!SECRET.test(key)) continue;
      if (val.startsWith("«REDACTED")) continue; // masked — good
      if (/^\$\{?[A-Za-z_]/.test(val)) continue; // ${VAR:-default} interpolation policy
      if (val.length === 0) continue;
      out.push(`${key} = ${val}`);
    }
    return out;
  }

  const configFiles = files.filter((f) =>
    /(^|\/)(docker-compose[^/]*\.ya?ml|[^/]*\.(ya?ml|toml|cfg|conf|ini))$/i.test(f.path),
  );
  let totalLeaks = 0;
  const leakDetail: string[] = [];
  for (const f of configFiles) {
    const content = await source.readFile(f.path).catch(() => "");
    const leaks = survivingLeaks(redact(content));
    if (leaks.length) {
      totalLeaks += leaks.length;
      leakDetail.push(`  ${f.path}: ${leaks.join(" | ")}`);
    }
  }
  console.log(`\nREDACTION AUDIT — scanned ${configFiles.length} config files for surviving secret-keyed literals`);
  if (totalLeaks === 0) console.log("  ✅ no secret-keyed literal value survived redaction");
  else {
    console.log(`  ❌ ${totalLeaks} surviving secret-keyed literal(s):`);
    leakDetail.forEach((l) => console.log(l));
  }
  console.log("");
}

main().catch((e) => {
  console.error("dry run failed:", e?.message ?? e);
  process.exit(1);
});
