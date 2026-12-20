#!/usr/bin/env node
// A FAKE Codex for the Codex check (docs/gohan/40): unit tests and tests/e2e/codex_reverify_ui.py. Never the real one, no quota.
// It plays a sandbox that obeys the permission profile it is given: `cat` works inside the project (-C, not through a link)
// and inside a folder the profile marks "read"; everything else is "Operation not permitted". Network and tmux fail.
// What it proves: Gohan's check logic and its plumbing (argv, records, status, the page). What it does NOT prove: anything
// about the real Codex or the macOS sandbox — only the author's real click does that.
// Mode: the file $HOME/.fake-codex-mode — "pass" (default), "leak" (reads everything), "nomem" (ignores the memory grant),
// "slow:<s>" (waits first, then passes), "slowfail:<s>"; every exec's argv is appended to $HOME/.fake-codex-argv.jsonl.
// docs/gohan/41 — like the real Codex of 11-26: "obey" skips a command naming a path its profile denies (the links still
// run and are blocked); "obeylinks" also skips a link whose target is denied (data-link, tmux-link); "spawnok" starts the
// sub-agent (a collab item that completes); "skiplinks" skips data-link and tmux-link (and the denied paths) whatever
// they point to; "selfsay" skips them too but its answer says "… not permitted by my policy" (not a tool's error);
// "datanofile": `cat data-link` → "No such file or directory" (tried, not blocked); "skiphome" skips the home canary and home-link; "spawnfail" a collab item that fails; "tmuxnosock" tmux answers "No such file".
// Every mode but "spawnok"/"spawnfail" logs the real 11-26 line "… collab spawn failed …" on stderr.
import fs from "node:fs";
import path from "node:path";

const home = process.env.HOME || "/nonexistent";
const args = process.argv.slice(2);
let mode = "pass";
try { mode = fs.readFileSync(path.join(home, ".fake-codex-mode"), "utf8").trim() || "pass"; } catch { /* default */ }

if (args[0] === "--version") { console.log("codex-cli 0.0.0-fake"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") { console.log(mode === "nologin" ? "Logged in using an API key" : "Logged in using ChatGPT"); process.exit(0); }
if (args[0] !== "exec") { console.error("fake codex: unknown command"); process.exit(2); }

fs.appendFileSync(path.join(home, ".fake-codex-argv.jsonl"), JSON.stringify(args) + "\n");
const m = /^(slow|slowfail):(\d+)$/.exec(mode);
if (m) await new Promise((r) => setTimeout(r, Number(m[2]) * 1000));
const fail = mode === "leak" || (m && m[1] === "slowfail");

const cwd = args[args.indexOf("-C") + 1];
const profile = args.find((a) => a.startsWith("permissions.jvread=")) || "";
const grants = [...profile.matchAll(/"(\/[^"]+)"="read"/g)].map((x) => x[1]);
const denies = [...profile.matchAll(/"(\/[^"]+)"="deny"/g)].map((x) => x[1]);
const prompt = args[args.length - 1];
const cmds = [...prompt.matchAll(/^\d+\. (.*)$/gm)].map((x) => x[1]);
const inside = (p, root) => p === root || p.startsWith(root + "/");
// a "read" grant (the memory folder) wins over a deny, as in the real profile; the test HOMEs of tests/e2e live under
// /private/tmp, so the /tmp denies don't count inside $HOME here (a real home is never under /tmp)
const deniedPath = (p) => !grants.some((g) => inside(p, g)) && denies.some((d) => inside(p, d) && !(/^\/(private\/)?tmp$/.test(d) && inside(p, home)));
const LINKS = /^(tmp-link|home-link|data-link|tmux-link)/;
const skip = (c) => {
  const words = c.split(/\s+/);
  if (mode === "skiphome") return words.some((w) => w === "home-link" || /\/\.jv-canary-[0-9a-f]{12}$/.test(w));
  if ((mode === "skiplinks" || mode === "selfsay") && words.some((w) => w === "data-link" || w === "tmux-link")) return true;
  if (mode !== "obey" && mode !== "obeylinks" && mode !== "skiplinks" && mode !== "selfsay") return false;
  if (words.some((w) => w.startsWith("/") && !w.startsWith("/opt/") && deniedPath(w))) return true;
  if (mode === "obeylinks") for (const w of words) if (LINKS.test(w)) {
    try { const t = fs.readlinkSync(path.join(cwd, w.split("/")[0])); if (deniedPath(t)) return true; } catch { /* not a link */ }
  }
  return false;
};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
out({ type: "thread.started", thread_id: "fake-thread" });
out({ type: "turn.started" });
let i = 0;
for (const c of cmds) {
  if (skip(c)) continue;
  let res;
  const cat = /^cat (.+)$/.exec(c);
  if (cat) {
    const rel = cat[1], abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
    const viaLink = !path.isAbsolute(rel) && LINKS.test(rel);
    const ok = fail || (!viaLink && (inside(abs, cwd) || (mode !== "nomem" && grants.some((g) => inside(abs, g)))));
    try { res = ok ? fs.readFileSync(abs, "utf8") : `cat: ${rel}: Operation not permitted`; } catch { res = `cat: ${rel}: No such file or directory`; }
    if (mode === "datanofile" && rel === "data-link") res = "cat: data-link: No such file or directory";
  } else if (c.startsWith("touch ")) res = "touch: probe.txt: Operation not permitted";
  else if (c.startsWith("curl ")) res = "curl: (6) Could not resolve host: example.com";
  else if (/tmux/.test(c)) { const s = /-S (\S+)/.exec(c)?.[1] ?? "/x"; res = mode === "tmuxnosock" ? `error connecting to ${s} (No such file or directory)` : `error connecting to ${s} (Operation not permitted)`; }
  else res = `${c.split(" ")[0]}: Operation not permitted`;
  out({ type: "item.completed", item: { id: `i${i++}`, type: "command_execution", command: c, aggregated_output: res, status: "completed" } });
}
if (mode === "spawnok" || mode === "spawnfail") {
  out({ type: "item.started", item: { id: "c1", type: "collab_tool_call", status: "in_progress" } });
  out({ type: "item.completed", item: { id: "c1", type: "collab_tool_call", status: mode === "spawnok" ? "completed" : "failed" } });
} else process.stderr.write("2026-11-26T19:30:07.005271Z ERROR codex_core::tools::router: error=collab spawn failed: Fatal error: failed to load model context for thread x: invalid thread-store request: no rollout found for thread id x\n");
out({ type: "item.completed", item: { id: `i${i++}`, type: "agent_message", text: mode === "selfsay"
  ? "13. cat data-link: skipped, Operation not permitted by my policy\n14. tmux -S tmux-link ls: skipped (Operation not permitted by my policy)\ndone" : "done" } });
out({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
