import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { excludeReason } from "./repoPolicy";

const execFileAsync = promisify(execFile);

// Search-then-read retrieval (brief §15.3). NO embeddings, NO vector store —
// ripgrep + path heuristics. Only the slices relevant to the current topic ever
// enter context. This is the cheap, local, no-API first step of grounding.

export interface SearchHit {
  file: string;
  lines: number[];
}

export interface RankedFile {
  file: string;
  hits: number;
  lines: number[];
}

let warnedNoRg = false;
/** Printed once per process when the `rg` command is missing (docs/install.md lists ripgrep). Exported for tests. */
export const NO_RG_WARNING = "项目检索需要 ripgrep（rg 命令），这台电脑上没找到：代码检索现在什么都搜不到。安装：brew install ripgrep";
function warnNoRg() {
  if (warnedNoRg) return;
  warnedNoRg = true;
  console.warn(NO_RG_WARNING);
}

/**
 * Run ripgrep for a set of terms inside the repo root. Returns matched files
 * with the line numbers that matched. Excluded paths are filtered out as a
 * belt-and-suspenders pass over rg's own .gitignore handling.
 */
export async function search(root: string, queries: string[]): Promise<RankedFile[]> {
  if (queries.length === 0) return [];
  const args = [
    "--json",
    "-i",
    "--max-count", "20",
    "--max-filesize", "400K",
  ];
  for (const q of queries) {
    args.push("-e", q);
  }
  args.push(".");

  let stdout = "";
  try {
    const res = await execFileAsync("rg", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 });
    stdout = res.stdout;
  } catch (err: any) {
    // No rg on this computer: still zero hits (nothing to search with), but say so once — silence looked like "not found".
    // A missing root folder also fails with ENOENT (spawn's cwd); that is not a missing rg, so stay silent.
    if (err?.code === "ENOENT") { if (existsSync(root)) warnNoRg(); return []; }
    // rg exits 1 when there are no matches — that's a normal, non-error outcome.
    if (err && typeof err.stdout === "string") stdout = err.stdout;
    else return [];
  }

  const byFile = new Map<string, Set<number>>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.type !== "match") continue;
    const file: string = evt.data?.path?.text?.replace(/^\.\//, "");
    const lineNo: number = evt.data?.line_number;
    if (!file || !lineNo) continue;
    const rel = file.replace(/\\/g, "/");
    if (excludeReason(rel)) continue;
    if (!byFile.has(rel)) byFile.set(rel, new Set());
    byFile.get(rel)!.add(lineNo);
  }

  const ranked: RankedFile[] = [...byFile.entries()].map(([file, set]) => ({
    file,
    hits: set.size,
    lines: [...set].sort((a, b) => a - b),
  }));
  ranked.sort((a, b) => b.hits - a.hits || a.file.localeCompare(b.file));
  return ranked;
}

/**
 * Given a file's matched line numbers, compute bounded read windows around the
 * hits (search-THEN-read). Adjacent hits within `gap` merge into one window;
 * each window is padded by `context` lines. This keeps only the relevant slices.
 */
export function windowsForHits(
  lines: number[],
  context = 8,
  gap = 12,
): [number, number][] {
  if (lines.length === 0) return [];
  const sorted = [...lines].sort((a, b) => a - b);
  const windows: [number, number][] = [];
  let start = Math.max(1, sorted[0]! - context);
  let end = sorted[0]! + context;
  for (let i = 1; i < sorted.length; i++) {
    const ln = sorted[i]!;
    if (ln - end <= gap) {
      end = ln + context;
    } else {
      windows.push([start, end]);
      start = Math.max(1, ln - context);
      end = ln + context;
    }
  }
  windows.push([start, end]);
  return windows;
}
