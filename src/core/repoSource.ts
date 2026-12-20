// RepoSource: the abstraction over "where the code lives" (brief: §6 In scope).
// MVP implements only LocalPathSource. A GitHubSource can be added later without
// touching the grounding engine — everything downstream depends on this interface,
// never on a filesystem path directly.

export interface RepoFile {
  /** Repo-relative path, forward-slashed. */
  path: string;
  sizeBytes: number;
}

export interface RepoSource {
  /** Stable identifier for this source (used as the project id). */
  id(): string;
  describe(): { type: "local" | "github"; path_or_url: string };
  /** Current commit hash if the source is a git repo, else null (staleness check). */
  commit(): Promise<string | null>;
  /** Candidate files AFTER the hard-exclude denylist is applied. */
  listFiles(): Promise<RepoFile[]>;
  exists(relPath: string): Promise<boolean>;
  /** Full file contents (UTF-8). */
  readFile(relPath: string): Promise<string>;
  /**
   * 1-based inclusive line window [start, end]. Out-of-range is clamped; an
   * empty/missing file yields "". Used for search-then-read bounded slices.
   */
  readLines(relPath: string, start: number, end: number): Promise<string>;
  /** Total line count of a file (for structural citation verification). */
  lineCount(relPath: string): Promise<number>;
}
