import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { RepoFile, RepoSource } from "./repoSource";
import { excludeReason } from "./repoPolicy";

const execFileAsync = promisify(execFile);

/**
 * LocalPathSource — reads a repo from a local absolute path. The repo is INPUT DATA:
 * we only read it at its path, never copy or depend on it.
 *
 * The hard-exclude denylist (repoPolicy) is applied during listing, so excluded
 * files (.env, .venv, node_modules, ...) are never even surfaced to the engine.
 */
export class LocalPathSource implements RepoSource {
  private readonly root: string;
  private lineCache = new Map<string, string[]>();

  constructor(absPath: string) {
    if (!path.isAbsolute(absPath)) {
      throw new Error(`RepoSource path must be absolute, got: ${absPath}`);
    }
    this.root = path.resolve(absPath);
  }

  id(): string {
    // Stable, filesystem-safe id derived from the absolute path.
    const hash = createHash("sha256").update(this.root).digest("hex").slice(0, 12);
    const base = path.basename(this.root).replace(/[^a-zA-Z0-9_-]/g, "-");
    return `${base}-${hash}`;
  }

  describe() {
    return { type: "local" as const, path_or_url: this.root };
  }

  rootPath(): string {
    return this.root;
  }

  async commit(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: this.root });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async listFiles(): Promise<RepoFile[]> {
    const out: RepoFile[] = [];
    await this.walk(this.root, out);
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  private async walk(dir: string, out: RepoFile[]): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = this.toRel(abs);
      if (entry.isDirectory()) {
        // Cheap pre-check so we don't descend into excluded dirs at all.
        if (excludeReason(rel + "/x")) continue;
        await this.walk(abs, out);
      } else if (entry.isFile()) {
        let sizeBytes = 0;
        try {
          sizeBytes = (await fs.stat(abs)).size;
        } catch {
          continue;
        }
        if (excludeReason(rel, sizeBytes)) continue;
        out.push({ path: rel, sizeBytes });
      }
    }
  }

  private toRel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join("/");
  }

  /** Resolve a repo-relative path safely (no escaping the root). */
  private resolveSafe(relPath: string): string {
    const abs = path.resolve(this.root, relPath);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`path escapes repo root: ${relPath}`);
    }
    return abs;
  }

  async exists(relPath: string): Promise<boolean> {
    if (excludeReason(relPath)) return false; // the denylist holds for direct reads too (/api/excerpt), not only the walk
    try {
      const st = await fs.stat(this.resolveSafe(relPath));
      return st.isFile();
    } catch {
      return false;
    }
  }

  async readFile(relPath: string): Promise<string> {
    const excluded = excludeReason(relPath);
    if (excluded) throw new Error(`refused: ${excluded}`);
    return fs.readFile(this.resolveSafe(relPath), "utf8");
  }

  private async lines(relPath: string): Promise<string[]> {
    const cached = this.lineCache.get(relPath);
    if (cached) return cached;
    const text = await this.readFile(relPath);
    const arr = text.split("\n");
    this.lineCache.set(relPath, arr);
    return arr;
  }

  async readLines(relPath: string, start: number, end: number): Promise<string> {
    const arr = await this.lines(relPath);
    const s = Math.max(1, Math.floor(start));
    const e = Math.min(arr.length, Math.floor(end));
    if (e < s) return "";
    return arr.slice(s - 1, e).join("\n");
  }

  async lineCount(relPath: string): Promise<number> {
    try {
      const arr = await this.lines(relPath);
      // A trailing newline produces a final empty element; don't count it.
      if (arr.length > 0 && arr[arr.length - 1] === "") return arr.length - 1;
      return arr.length;
    } catch {
      return 0;
    }
  }
}
