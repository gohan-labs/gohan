import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { realRun } from "./schedule";
import { OPENER_SCRIPT } from "./autostart";

// docs/gohan/47 §3 (gohan-dd 11-27): where the LaunchAgents live and what runs launchctl / plutil / osacompile.
//   real — no SP_DATA_DIR: the user's own ~/Library/LaunchAgents and the real commands (unchanged: agentsDir and
//          desktopDir undefined, run = realRun, exactly what the callers used before)
//   copy — SP_DATA_DIR without GOHAN_FAKE_LAUNCHD: a data copy installs nothing (as `npm run autostart` already says)
//   fake — TEST-ONLY ENTRY POINT. SP_DATA_DIR plus GOHAN_FAKE_LAUNCHD=<an absolute temp folder outside HOME>: the
//          LaunchAgents and Desktop folders live inside it, and every external command goes through fakeRun, which only
//          appends a line to <dir>/calls.jsonl — it never starts a process.
// GOHAN_FAKE_LAUNCHD without SP_DATA_DIR, or pointing anywhere but a temp folder outside HOME, throws: the server and the
// CLIs exit at startup, so a typo can never reach the real LaunchAgents folder.

export type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;
export type LaunchdHost =
  | { mode: "real"; agentsDir?: undefined; desktopDir?: undefined; run: Run }
  | { mode: "copy" }
  | { mode: "fake"; dir: string; agentsDir: string; desktopDir: string; tmpDir: string; run: Run };

const inside = (child: string, parent: string) => { const r = path.relative(parent, child); return r === "" || (!!r && !r.startsWith("..") && !path.isAbsolute(r)); };
const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };

/** The fake commands: one JSON line per call; `launchctl print` answers from loaded.json, which bootstrap / bootout keep. */
export function fakeRun(dir: string): Run {
  const loadedFile = path.join(dir, "loaded.json");
  const loaded = (): string[] => { try { return JSON.parse(readFileSync(loadedFile, "utf8")); } catch { return []; } };
  return async (cmd, args) => {
    appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ cmd, args }) + "\n");
    const name = path.basename(cmd);
    if (name === "launchctl") {
      const target = args[args.length - 1] ?? "";
      const label = args[0] === "bootstrap" ? path.basename(target, ".plist") : target.split("/").pop()!;
      if (args[0] === "print") return loaded().includes(label) ? { code: 0, out: `state = waiting\nruns = 0\nlast exit code = (never exited)\n` } : { code: 113, out: "Could not find service" };
      if (args[0] === "bootstrap") { writeFileSync(loadedFile, JSON.stringify([...new Set([...loaded(), label])])); return { code: 0, out: "" }; }
      if (args[0] === "bootout") { writeFileSync(loadedFile, JSON.stringify(loaded().filter((l) => l !== label))); return { code: 0, out: "" }; }
      return { code: 0, out: "" };
    }
    // like the real one: the script's text, UTF-16BE, in Contents/Resources/Scripts/main.scpt (70 A8 tells its own icon by it)
    if (name === "osacompile") { const o = args[args.indexOf("-o") + 1]; if (o) { const f = path.join(o, OPENER_SCRIPT); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, Buffer.from(args.filter((_, i) => args[i - 1] === "-e").join("\n"), "utf16le").swap16()); } return { code: 0, out: "" }; }
    if (name === "plutil") return { code: 0, out: `${args[args.length - 1]}: OK` };
    return { code: 1, out: `fake launchd: ${name} is not a known command` };
  };
}

export function launchdHost(env: NodeJS.ProcessEnv = process.env): LaunchdHost {
  const fake = env.GOHAN_FAKE_LAUNCHD;
  if (fake === undefined) return env.SP_DATA_DIR ? { mode: "copy" } : { mode: "real", run: realRun };
  // gate 1: test-only, so only together with a data copy
  if (!env.SP_DATA_DIR) throw new Error("GOHAN_FAKE_LAUNCHD 只能和 SP_DATA_DIR 一起用（测试专用）。");
  // gate 2: an absolute, existing temp folder outside HOME — never ~/Library or anything else under HOME
  if (!path.isAbsolute(fake)) throw new Error("GOHAN_FAKE_LAUNCHD 必须是绝对路径。");
  const dir = real(fake);
  if (!dir || !statSync(dir).isDirectory()) throw new Error("GOHAN_FAKE_LAUNCHD 必须是一个已经存在的文件夹。");
  // both HOME and the account's real home folder (review S3-7: HOME can be pointed elsewhere)
  const homes = [os.homedir(), os.userInfo().homedir].map((h) => real(h) ?? h);
  if (homes.some((h) => inside(dir, h))) throw new Error("GOHAN_FAKE_LAUNCHD 不能在用户目录下面。");
  const temps = [os.tmpdir(), "/tmp"].map(real).filter((p): p is string => !!p);
  if (!temps.some((t) => inside(dir, t) && dir !== t)) throw new Error("GOHAN_FAKE_LAUNCHD 必须在临时目录里面。");
  // review S3-6: the plists' TMPDIR is a folder in here too, so `getconf` (userTempDir) is never started in fake mode
  return { mode: "fake", dir, agentsDir: path.join(dir, "LaunchAgents"), desktopDir: path.join(dir, "Desktop"), tmpDir: path.join(dir, "tmp"), run: fakeRun(dir) };
}

/** Whether a job's plist is there — what both the page's switch and the terminal's --status read. */
export function plistExists(host: LaunchdHost, file: (agentsDir?: string) => string): boolean {
  return host.mode !== "copy" && existsSync(file(host.agentsDir));
}

/** docs/gohan/46 §8, 47 §1.2: the switches' request body is exactly {"on": true} or {"on": false} — nothing else is
 * accepted (no path, command or plist text; no extra keys). null = refuse. */
export function parseSwitchBody(raw: string): boolean | null {
  let b: unknown;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const keys = Object.keys(b);
  if (keys.length !== 1 || keys[0] !== "on") return null;
  const on = (b as { on: unknown }).on;
  return typeof on === "boolean" ? on : null;
}
