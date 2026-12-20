import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { projectRoot } from "./env";

// RFC-007 (PLAN_APP_ACTIVITY.md) — the APP-ACTIVITY helper: a tiny Swift menu-bar app
// (tools/app-activity) that records which app is in front, started at login by a LaunchAgent.
// Built like the calendar helper (swiftc, ad-hoc signed). It asks macOS for no permission, so a
// rebuild never makes macOS ask again.

const run = promisify(execFile);
export const ACTIVITY_LABEL = "com.speakingpractice.activity";

export function activityAppPath(binDir: string) {
  return path.join(binDir, "AppActivity.app");
}
export function activityBinary(binDir: string) {
  return path.join(activityAppPath(binDir), "Contents", "MacOS", "app-activity");
}

export async function helperSourceHash(): Promise<string> {
  const src = path.join(projectRoot(), "tools", "app-activity");
  return createHash("sha1")
    .update(await fs.readFile(path.join(src, "main.swift")))
    .update(await fs.readFile(path.join(src, "Info.plist")))
    .digest("hex");
}

/** Build the app into `binDir` when it's missing or its source changed. */
export async function ensureActivityBuilt(binDir: string): Promise<string> {
  const src = path.join(projectRoot(), "tools", "app-activity");
  const hash = await helperSourceHash();
  const app = activityAppPath(binDir);
  const stamp = path.join(app, "Contents", "Resources", "source.sha1");
  if (existsSync(stamp) && (await fs.readFile(stamp, "utf8")) === hash) return app;
  await fs.rm(app, { recursive: true, force: true });
  await fs.mkdir(path.join(app, "Contents", "MacOS"), { recursive: true });
  await fs.mkdir(path.dirname(stamp), { recursive: true });
  await run("swiftc", ["-O", "-o", activityBinary(binDir), path.join(src, "main.swift")], { timeout: 300_000 });
  await fs.copyFile(path.join(src, "Info.plist"), path.join(app, "Contents", "Info.plist"));
  await run("codesign", ["--force", "--sign", "-", app]);
  await fs.writeFile(stamp, hash);
  return app;
}
