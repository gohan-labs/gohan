import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// docs/gohan/19 S7 §疑点1 + F2 (coordinator 2026-11-10): a relay's review step runs in Gohan's own folder OUTSIDE the
// code checkout and the data folder — under the user's private temp dir (/var/folders/…/T on macOS), so no
// CLAUDE.md / AGENTS.md of Gohan's checkout sits above it and F1's data-folder deny never covers the material.
// Re-review S3-b: the private temp dir comes from `getconf DARWIN_USER_TEMP_DIR`, not $TMPDIR (launchd may not set it, and
// the fallback /tmp is shared by every user); and the folders are checked before use (ensurePrivateDir).
// SP_REVIEW_ROOT is for tests only (an isolated temp folder).
let cachedTemp: string | null = null;
/** This user's own temp folder: macOS's per-user one when the system says it, else os.tmpdir() (other systems). */
export function userTempDir(run?: () => string): string {
  if (!run && cachedTemp) return cachedTemp;
  let out = "";
  try { out = (run ?? (() => execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })))().trim().replace(/\/+$/, ""); } catch { /* not macOS */ }
  const dir = out && path.isAbsolute(out) ? out : os.tmpdir();
  if (!run) cachedTemp = dir;
  return dir;
}
export function reviewRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SP_REVIEW_ROOT ? path.resolve(env.SP_REVIEW_ROOT) : path.join(userTempDir(), "gohan-review");
}

export const REVIEW_ROOT_REFUSAL = "审查用的临时文件夹不是你自己的（可能被别的用户占用了）——没有开始";
export class ReviewRootError extends Error { constructor() { super(REVIEW_ROOT_REFUSAL); } }
/** Is `dir` a real folder (not a symlink) owned by this user? (lstat — a link is never followed) */
async function own(dir: string, uid: number | undefined) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (uid != null && st.uid !== uid)) throw new ReviewRootError();
  return st;
}
/**
 * Re-review S3-b: make `dir` (its parent must exist) a folder only this user can use — created 0700 when missing; when it is
 * there already it must be a real folder owned by this user (never a symlink, never someone else's: refused with a fixed
 * sentence, nothing removed or taken over); owned but looser than 0700 → chmod 0700, then checked again.
 */
export async function ensurePrivateDir(dir: string, uid: number | undefined = process.getuid?.()): Promise<void> {
  await fs.mkdir(dir, { mode: 0o700 }).catch((e: any) => { if (e?.code !== "EEXIST") throw e; });
  let st = await own(dir, uid);
  if ((st.mode & 0o777) !== 0o700) {
    await fs.chmod(dir, 0o700);
    st = await own(dir, uid);
    if ((st.mode & 0o777) !== 0o700) throw new ReviewRootError();
  }
}
/** The same check without creating or changing anything (the restart sweep removes nothing in a folder that fails it). */
export async function isPrivateDir(dir: string, uid: number | undefined = process.getuid?.()): Promise<boolean> {
  try { const st = await own(dir, uid); return (st.mode & 0o777) === 0o700; } catch { return false; }
}
