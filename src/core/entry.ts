import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether the module at `metaUrl` (its `import.meta.url`) is the script this process was started with (`argv1`).
 * Compares file paths, not URL text: `import.meta.url` is percent-encoded, so `file://${argv[1]}` never matches a
 * checkout whose path has a space or a non-ASCII character, and the command then silently does nothing.
 * Symlinks are resolved on both sides (a checkout reached through a linked folder is the same file).
 */
export function isEntryPoint(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  const real = (p: string) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return real(fileURLToPath(metaUrl)) === real(argv1);
}
