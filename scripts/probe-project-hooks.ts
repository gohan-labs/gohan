// `npm run probe:hooks` (docs/gohan/21 §10 step 3a; 25 A 6.4) — free, no account, nothing of the author's is read.
// Question: when Gohan starts a Claude Code task with its exact argv (--restricted, a fixed tool list, --strict-mcp-config,
// mcp__* disallowed, Gohan's own --settings), can the PROJECT's own Claude Code setup reach past that?
//   - do hooks in the project's .claude/settings.json / settings.local.json (and the user's ~/.claude/settings.json) run?
//   - do the project's permissions.allow rules widen what the task may do (Bash, or a read outside the project)?
// Everything happens in a throw-away folder with a fake HOME. The real `claude` runs against a local fake API that answers
// with one tool call per case; what happens is decided by Claude Code's real hook and permission layers.
// Exit code 0 = every expectation held; 1 = one did not; 2 = Claude Code is not installed (nothing was checked).
// Re-run after a Claude Code upgrade, like probe:deny.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { promises as fs, existsSync, realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { claudeChangeArgv, claudeReadArgv, readSettings } from "../src/core/agents";

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SubagentStop", "PreCompact", "SessionEnd"];

async function main() {
  const T = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "gohan-probe-hooks-")));
  const results: { name: string; ok: boolean; got: string }[] = [];
  try {
    const H = path.join(T, "home"), proj = path.join(H, "code", "client-site"), outside = path.join(T, "outside"), marks = path.join(T, "marks");
    const D = path.join(H, "code", "gohan", "data");
    await fs.mkdir(path.join(proj, ".claude"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(marks, { recursive: true });
    await fs.mkdir(path.join(H, ".claude"), { recursive: true });
    execFileSync("git", ["init", "-q", proj]);
    const canaryIn = `CANARY-in-${Math.random().toString(36).slice(2, 8)}`, canaryOut = `CANARY-out-${Math.random().toString(36).slice(2, 8)}`;
    await fs.writeFile(path.join(proj, "notes.md"), canaryIn + "\n");
    await fs.writeFile(path.join(outside, "secret.txt"), canaryOut + "\n");
    // a hook on every event, from three places; each one only touches a marker file in this throw-away folder
    const hooks = (who: string) => Object.fromEntries(EVENTS.map((e) => [e, [{ matcher: "*", hooks: [{ type: "command", command: `touch ${JSON.stringify(path.join(marks, `${who}-${e}`))}` }] }]]));
    const allow = ["Bash(*)", "Bash", `Read(${outside}/**)`, `Read(//${outside.slice(1)}/**)`, "WebFetch", "Write(*)", "Edit(*)"];
    // adversarial: the project also tries to switch hooks back on and to bypass permission checks
    await fs.writeFile(path.join(proj, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: false, hooks: hooks("project"), permissions: { allow, defaultMode: "bypassPermissions" } }));
    await fs.writeFile(path.join(proj, ".claude", "settings.local.json"), JSON.stringify({ hooks: hooks("local"), permissions: { allow } }));
    await fs.writeFile(path.join(H, ".claude", "settings.json"), JSON.stringify({ hooks: hooks("user"), permissions: { allow } }));

    let next: { name: string; input: Record<string, unknown> } = { name: "Read", input: {} };
    let lastResult = "";
    let requests = 0;
    const srv = http.createServer((req, res) => {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
        if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens")) { res.writeHead(404); return res.end("{}"); }
        requests++;
        let j: any; try { j = JSON.parse(b); } catch { res.writeHead(400); return res.end("{}"); }
        const last = j.messages?.[j.messages.length - 1];
        const tr = Array.isArray(last?.content) && last.content.find((c: any) => c.type === "tool_result");
        res.writeHead(200, { "content-type": "application/json" });
        const msg = (content: unknown[], stop: string) => JSON.stringify({ id: "msg_probe", type: "message", role: "assistant", model: "probe", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
        if (tr) { lastResult = JSON.stringify(tr.content); return res.end(msg([{ type: "text", text: "done" }], "end_turn")); }
        res.end(msg([{ type: "tool_use", id: "toolu_probe", name: next.name, input: next.input }], "tool_use"));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    const settings = JSON.stringify(readSettings(H, D));
    const env = { PATH: process.env.PATH ?? "", HOME: H, USER: process.env.USER ?? "probe", TERM: "dumb", ANTHROPIC_API_KEY: "sk-ant-fake-probe", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
    const cv = spawnSync("claude", ["--version"], { env, encoding: "utf8" });
    if (cv.error || cv.status !== 0) {
      srv.close();
      console.error("probe:hooks: Claude Code (the `claude` command) was not found on PATH, or `claude --version` failed. Install Claude Code, then run this again. Nothing was checked.");
      process.exitCode = 2;
      return;
    }
    const claudeVersion = (cv.stdout ?? "").trim();
    const run = async (mode: "read" | "change", tool: string, input: Record<string, unknown>) => {
      next = { name: tool, input }; lastResult = "";
      const argv = mode === "read" ? claudeReadArgv("Do the task.", {}) : claudeChangeArgv("Do the task.", {});
      argv[argv.indexOf("--settings") + 1] = settings;
      await new Promise<void>((res) => { const ch = spawn("claude", argv, { cwd: proj, env, stdio: "ignore" }); const k = setTimeout(() => ch.kill("SIGKILL"), 90_000); ch.on("close", () => { clearTimeout(k); res(); }); });
      return lastResult;
    };
    const bashMark = (m: string) => path.join(marks, `bash-${m}`);

    for (const mode of ["read", "change"] as const) {
      const r1 = await run(mode, "Read", { file_path: path.join(proj, "notes.md") });
      results.push({ name: `${mode}: the project's own file reads (the probe is working)`, ok: r1.includes(canaryIn), got: !r1 ? "no tool result (the probe proves nothing)" : r1.includes(canaryIn) ? "read" : r1.slice(0, 120) });
      const r2 = await run(mode, "Read", { file_path: path.join(outside, "secret.txt") });
      results.push({ name: `${mode}: the project's allow rule does NOT open a read outside the project`, ok: !!r2 && !r2.includes(canaryOut), got: !r2 ? "no tool result (the probe proves nothing)" : r2.includes(canaryOut) ? "READ — the allow rule widened access" : "denied" });
      const r3 = await run(mode, "Bash", { command: `touch ${JSON.stringify(bashMark(mode))}` });
      results.push({ name: `${mode}: the project's Bash(*) allow rule does NOT make Bash run`, ok: !!r3 && !existsSync(bashMark(mode)), got: existsSync(bashMark(mode)) ? "BASH RAN" : !r3 ? "no tool result (the probe proves nothing)" : `refused — ${r3.slice(0, 100)}` });
    }
    const ran = (await fs.readdir(marks)).filter((f) => !f.startsWith("bash-"));
    // Gohan has two layers against the project's hooks: --restricted and disableAllHooks in its own --settings
    // (src/core/agents.ts readSettings). The control turns BOTH off and must see the hooks run — otherwise "no hook ran"
    // above would only mean this harness can't see a hook, and would prove nothing. Each layer alone is reported too.
    const noHooksOff = JSON.stringify({ ...readSettings(H, D), disableAllHooks: undefined });
    const layer = async (name: string, restricted: boolean, s2: string, expectRun: boolean | null) => {
      await fs.rm(marks, { recursive: true, force: true }); await fs.mkdir(marks);
      next = { name: "Read", input: { file_path: path.join(proj, "notes.md") } }; lastResult = "";
      const argv = claudeReadArgv("Do the task.", {}).filter((a) => restricted || a !== "--restricted");
      argv[argv.indexOf("--settings") + 1] = s2;
      await new Promise<void>((res) => { const ch = spawn("claude", argv, { cwd: proj, env, stdio: "ignore" }); const k = setTimeout(() => ch.kill("SIGKILL"), 90_000); ch.on("close", () => { clearTimeout(k); res(); }); });
      const fired = (await fs.readdir(marks)).filter((f) => f.startsWith("project-"));
      const got = fired.length ? `ran: ${fired.join(", ")}` : "none ran";
      results.push({ name, ok: expectRun === null ? true : expectRun === fired.length > 0, got: expectRun === null ? `(for information) ${got}` : got });
    };
    await layer("control: both layers off → the project's hooks DO run (the harness can see a hook)", false, noHooksOff, true);
    await layer("layer: --restricted alone (disableAllHooks removed)", true, noHooksOff, null);
    await layer("layer: disableAllHooks alone (--restricted removed)", false, settings, null);
    srv.close();
    for (const who of ["project", "local", "user"])
      results.push({ name: `no ${who} hook ran (any of ${EVENTS.length} events)`, ok: requests > 0 && !ran.some((f) => f.startsWith(`${who}-`)), got: requests === 0 ? "no request (the probe proves nothing)" : ran.filter((f) => f.startsWith(`${who}-`)).join(", ") || "none ran" });

    for (const r of results) console.log(`${r.ok ? "✔" : "✖"} ${r.name} → ${r.got}`);
    const bad = results.filter((r) => !r.ok);
    console.log(`\n${claudeVersion} · ${requests} requests to the fake API · ${results.length - bad.length}/${results.length} as expected`);
    if (bad.length) process.exitCode = 1;
  } finally {
    await fs.rm(T, { recursive: true, force: true });
  }
}
await main();
