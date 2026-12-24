import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { AgentService, agentOf, agentConnector, agentEnv } from "../src/core/agents";
import { codexReadArgv, codexProfile, codexParser, codexGate, codexArgvHash, safeMemoryDir, sha256File, verifiedFile } from "../src/core/codex";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";

// PLAN_AGENTS §18 + §18a + §18c (Codex P1b) — against a FAKE codex that records argv/env and prints `codex exec --json`
// events chosen by the question (SCEN:…). No quota is used.

// every service the tests make: stop their tasks at the end, so a failing test can't leave a slow fake running
const services: AgentService[] = [];
after(async () => { for (const s of services) await s.stopAll(); });
const until = async (f: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 30)); } };
async function setup() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cdx-")));
  const proj = path.join(dir, "示例求职");
  await fs.mkdir(proj); execFileSync("git", ["init", "-q", proj]);
  await fs.writeFile(path.join(proj, "job_tracker.csv"), "id,status\n1,Interviewing\n");
  const dump = path.join(dir, "dump.json");
  const bin = path.join(dir, "fake-codex.mjs");
  await fs.writeFile(bin, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2); const prompt = args[args.length - 1];
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ env: process.env, argv: args, cwd: process.cwd() }));
const scen = (/SCEN:(\\w+)/.exec(prompt) || [])[1] || "ok";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "thread.started", thread_id: "019a-thread" }); out({ type: "turn.started" });
out({ type: "item.started", item: { id: "i1", type: "command_execution", command: "/bin/zsh -lc 'cat ${proj}/job_tracker.csv'", status: "in_progress" } });
out({ type: "item.completed", item: { id: "i0", type: "error", message: "a warning, not a failure" } });
out({ type: "error", message: "Reconnecting... 1/5" });
if (scen === "mcp") out({ type: "item.started", item: { id: "i2", type: "mcp_tool_call", server: "gmail", tool: "search" } });
if (scen === "web") out({ type: "item.completed", item: { id: "i2", type: "web_search", query: "x" } });
if (scen === "slow" || scen === "mcp" || scen === "web") { process.on("SIGINT", () => process.exit(130)); setInterval(() => {}, 1000); }
else if (scen === "limit") out({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again at 5pm." } });
else if (scen === "die") process.exit(1);
else setTimeout(() => { out({ type: "item.completed", item: { id: "i3", type: "agent_message", text: "先看看" } }); out({ type: "item.completed", item: { id: "i4", type: "agent_message", text: "**Contoso：Interviewing**（job_tracker.csv）" } }); out({ type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 40 } }); }, 100);
`, { mode: 0o755 });
  let gateCalls = 0;
  const mk = (o: { gate?: () => Promise<{ bin: string; model: string }> } = {}) => { const s = new AgentService({ dataDir: path.join(dir, "data"), managedSettings: path.join(dir, "cc-managed.json"), /* 69a: never the machine's own Claude Code settings */ bin: "/nonexistent/claude", pollMs: 40, killGraceMs: 300, limits: { readMs: 15_000 },
    codex: o.gate ?? (async () => { gateCalls++; return { bin, model: "gpt-6.1-sol" }; }) }); services.push(s); return s; };
  const svc = mk();
  return { dir, proj, svc, mk, dump, bin, gateCalls: () => gateCalls, project: { id: `proj:${proj}`, label: "示例求职", path: proj, git: true, change: true, codex: true } };
}
const finished = (svc: AgentService, id: string) => until(() => svc.get(id)!.status !== "running");
const toml = (s: string) => JSON.parse(execFileSync("python3", ["-I", "-c", "import sys,tomllib,json; print(json.dumps(tomllib.loads(sys.argv[1])))", s], { encoding: "utf8" }));

test("which agent: only when the author dispatches Codex by name; both names → Claude", () => {
  for (const u of ["让 Codex 查一下 Contoso", "用codex看看求职表", "Codex 帮我找一下面试", "请 Codex 读一下 LANES.md"]) assert.equal(agentOf(u), "codex", u);
  for (const u of ["Contoso 现在什么状态", "让 Claude 查一下 Codex 的配置", "codex 是什么", "我在用 Codex 写代码吗", ""]) assert.equal(agentOf(u), "claude", u);
});

test("argv: the native binary's exec, the permission profile (never -s / forced_login_method / skip-git), every risky feature off", () => {
  const a = codexReadArgv("Q?", { cwd: "/p/proj", model: "gpt-6.1-sol", memoryDir: "/Users/u/.claude/projects/-p-proj/memory" });
  assert.deepEqual(a.slice(0, 11), ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--color", "never", "-C", "/p/proj", "-m", "gpt-6.1-sol"]);
  assert.deepEqual(a.slice(-2), ["--", "Q?"], "the prompt is one argv item after --");
  const s = a.join(" ");
  for (const bad of [/(^| )-s( |$)/, /--sandbox/, /forced_login_method/, /skip-git-repo-check/, /dangerously/, /--full-auto/, /approve-for-me/]) assert.doesNotMatch(s, bad);
  for (const f of ["apps", "plugins", "remote_plugin", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "hooks", "image_generation", "multi_agent", "goals", "view_image", "skill_search", "shell_snapshot"]) assert.ok(s.includes(`--disable ${f} `), f);
  assert.doesNotMatch(s, /--disable code_mode_host/, "that removes the shell tool, not code mode (probe §5)");
  assert.ok(a.includes('web_search="disabled"') && a.includes('default_permissions="jvread"'));
});

test("the profile TOML parses into exactly the expected table; an odd memory path gets no entry", () => {
  assert.deepEqual(toml(codexProfile("/Users/u/.claude/projects/-p/memory")), { permissions: { jvread: { filesystem: { ":minimal": "read", ":workspace_roots": { ".": "read" }, "/tmp": "deny", "/private/tmp": "deny", "/Users/u/.claude/projects/-p/memory": "read" } } } });
  assert.deepEqual(toml(codexProfile(null)).permissions.jvread.filesystem, { ":minimal": "read", ":workspace_roots": { ".": "read" }, "/tmp": "deny", "/private/tmp": "deny" });
  for (const odd of ['/x/"] , ":root"="read', "/x\\y", "relative/memory"]) assert.equal(Object.keys(toml(codexProfile(odd)).permissions.jvread.filesystem).length, 4, odd);
});

test("memory folder: only <~/.claude/projects>/<slug>/memory, after realpath (a symlink to $HOME is refused)", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cdh-")));
  const mem = path.join(home, ".claude", "projects", "-p-proj", "memory"); await fs.mkdir(mem, { recursive: true });
  assert.equal(await safeMemoryDir(mem, home), mem);
  assert.equal(await safeMemoryDir(path.join(home, ".claude", "projects"), home), null);
  const evil = path.join(home, ".claude", "projects", "-evil"); await fs.mkdir(evil); await fs.symlink(home, path.join(evil, "memory"));
  assert.equal(await safeMemoryDir(path.join(evil, "memory"), home), null, "a symlink to $HOME");
  assert.equal(await safeMemoryDir(undefined, home), null);
});

test("events: thread id, progress from command items, the LAST message on turn.completed, usage; warnings and retry notices don't fail", () => {
  const p = codexParser("/p/proj");
  assert.deepEqual(p('{"type":"thread.started","thread_id":"t-1"}'), [{ kind: "init", session: "t-1" }]);
  assert.deepEqual(p(`{"type":"item.started","item":{"type":"command_execution","command":"/bin/zsh -lc 'cat /p/proj/job_tracker.csv'"}}`), [{ kind: "progress", line: "运行 cat job_tracker.csv" }]);
  assert.deepEqual(p('{"type":"item.completed","item":{"type":"error","message":"warn"}}'), []);
  assert.deepEqual(p('{"type":"error","message":"Reconnecting... 1/5"}'), []);
  p('{"type":"item.completed","item":{"type":"agent_message","text":"a"}}'); p('{"type":"item.completed","item":{"type":"agent_message","text":"b"}}');
  assert.deepEqual(p('{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":2}}'), [{ kind: "result", text: "b", isError: false, usage: { input: 5, output: 2 } }]);
  for (const t of ["mcp_tool_call", "web_search", "file_change", "collab_tool_call", "image_view"]) assert.deepEqual(p(`{"type":"item.started","item":{"type":"${t}"}}`), [{ kind: "forbidden", what: t }], t);
  assert.equal(p('{"type":"turn.failed","error":{"message":"boom"}}')[0]!.kind, "result");
});

test("a Codex 问答: the gate, the native binary, argv + allow-list env (no keys, no CODEX_*), cwd = the project; progress, answer, usage", async () => {
  const e = await setup();
  const saved = { ...process.env };
  Object.assign(process.env, { OPENAI_API_KEY: "sk-o", CODEX_API_KEY: "c", CODEX_HOME: "/elsewhere", CODEX_ACCESS_TOKEN: "t", ANTHROPIC_API_KEY: "sk-a" });
  try {
    const t = await e.svc.start(e.project, "让 Codex 查一下 Contoso 的状态");
    assert.equal(t.agent, "codex"); assert.equal(e.gateCalls(), 1);
    await finished(e.svc, t.id);
    const d = e.svc.get(t.id)!;
    assert.equal(d.status, "done"); assert.equal(d.result, "**Contoso：Interviewing**（job_tracker.csv）"); assert.deepEqual(d.usage, { input: 900, output: 40 });
    assert.equal(d.codexThread, "019a-thread"); assert.equal(d.claudeSession, undefined);
    assert.equal(d.model, "gpt-6.1-sol", "the card shows the model the gate verified");
    assert.deepEqual(d.progress, ["运行 cat job_tracker.csv"]);
    const dump = JSON.parse(readFileSync(e.dump, "utf8"));
    assert.equal(dump.cwd, e.proj); assert.equal(dump.argv[0], "exec"); assert.equal(dump.argv[dump.argv.indexOf("-C") + 1], e.proj);
    for (const k of Object.keys(dump.env)) assert.doesNotMatch(k, /KEY|TOKEN|^CODEX|^ANTHROPIC|^OPENAI/, k);
    assert.match(dump.argv.join(" "), /"\*\*\/\.env"="deny".*"\*\*\/\.ssh\/\*\*"="deny"/, "the launched Codex gets the secret-file list (§13 B4)");
    assert.equal(e.svc.view(d).takeover, false, "no 接手 for Codex (ephemeral, nothing to resume)");
    assert.equal(e.svc.view(d).agent, "codex");
  } finally { process.env = saved; }
});

test("refusals before spawn: the gate's reason, a project with .codex/, a second Codex while one runs, Codex can't change files", async () => {
  const e = await setup();
  const gated = e.mk({ gate: async () => { throw new Error("Codex 升级了（或换了），需要重新验证——运行 npm run probe:codex"); } });
  await assert.rejects(gated.start(e.project, "让 Codex 查一下"), /需要重新验证/);
  await fs.mkdir(path.join(e.proj, ".codex"));
  await assert.rejects(e.svc.start(e.project, "让 Codex 查一下"), /\.codex 设置文件夹/);
  assert.equal(e.gateCalls(), 0, "refused before the gate even runs");
  await fs.rm(path.join(e.proj, ".codex"), { recursive: true });
  const slow = await e.svc.start(e.project, "让 Codex 查一下 SCEN:slow");
  await assert.rejects(e.svc.start(e.project, "让 Codex 看看别的"), /已经有一个 Codex 任务在跑/);
  await e.svc.stop(slow.id);
  await assert.rejects(e.svc.startChange(e.project, "让 Codex 改一下"), /./, "change tasks never go to Codex (startChange is Claude-only)");
  await assert.rejects((e.svc as any).launch("change", e.project, "x", {}, "codex"), /只能只读/);
  try { await fs.access(e.dump); assert.fail("nothing spawned"); } catch {}
});

test("the tripwire: an mcp_tool_call / web_search item stops the task at once; a usage-limit failure is said plainly; a crash = interrupted", async () => {
  const e = await setup();
  for (const [scen, re] of [["mcp", /不允许的工具（mcp_tool_call）/], ["web", /不允许的工具（web_search）/]] as const) {
    const t = await e.svc.start(e.project, `让 Codex 查一下 SCEN:${scen}`);
    await finished(e.svc, t.id);
    assert.equal(e.svc.get(t.id)!.status, "failed"); assert.match(e.svc.get(t.id)!.error!, re);
  }
  const lim = await e.svc.start(e.project, "让 Codex 查一下 SCEN:limit"); await finished(e.svc, lim.id);
  assert.match(e.svc.get(lim.id)!.error!, /订阅额度用完了/);
  const die = await e.svc.start(e.project, "让 Codex 查一下 SCEN:die"); await finished(e.svc, die.id);
  assert.equal(e.svc.get(die.id)!.status, "interrupted");
});

test("restart: a running Codex task is re-attached with the CODEX parser (old records without `agent` stay Claude)", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "让 Codex 查一下 SCEN:slow");
  await until(() => !!e.svc.get(t.id)!.codexThread);
  const again = e.mk();
  await until(() => !!again.get(t.id));
  await until(() => again.get(t.id)!.progress.length === 1);
  assert.equal(again.get(t.id)!.codexThread, "019a-thread");
  await again.stop(t.id); await e.svc.stop(t.id);
});

test("the confirm card (tainted session): the agent is fixed at prepare, named on the card, and used at execute", async () => {
  const e = await setup();
  const reg = new Registry(); reg.register(agentConnector({ svc: e.svc, allowed: async () => [e.project] }));
  const sessions = new Sessions(); const s = sessions.get(undefined);
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(e.dir, "a")), new AlwaysAllow(path.join(e.dir, "a", "always.json")));
  const o = await actions.propose(s, "agent_ask_confirm", { projectId: e.project.id, utterance: "让 Codex 查一下 Contoso" });
  if (o.kind !== "card") return assert.fail();
  assert.equal(o.view.preview.title, "让 Codex 查一下（只读）"); assert.match(o.view.preview.fields.find((f) => f.label === "方式")!.value, /读不到你的其他文件/);
  assert.match(o.view.preview.fields.find((f) => f.label === "方式")!.value, /它在 Claude Code 里的记忆/, "70 A5: the memory folder Codex may also read is named");
  await actions.confirm(o.view.id, o.view.hash, s.id);
  assert.equal(e.svc.list()[0]!.agent, "codex");
  const c = await actions.propose(s, "agent_ask_confirm", { projectId: e.project.id, utterance: "Contoso 怎么样了" });
  if (c.kind !== "card") return assert.fail();
  assert.equal(c.view.preview.title, "让 Claude Code 查一下（只读）");
});

test("the gate itself: no verified record → refused; another binary or a changed file → refused; not ChatGPT → refused; else ok", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cdg-")));
  const bin = path.join(dir, "codex"); await fs.writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
  const env = agentEnv(process.env);
  const g = (o: { status?: string; find?: string } = {}) => codexGate({ dataDir: dir, env, find: async () => o.find ?? bin, status: async () => o.status ?? "Logged in using ChatGPT\n", build: async () => "25G99" });
  await assert.rejects(g(), /还没有验证过/);
  await fs.mkdir(path.join(dir, "agents"));
  await fs.writeFile(verifiedFile(dir), JSON.stringify({ version: "codex-cli 0.162.1", path: bin, sha256: await sha256File(bin), model: "gpt-6.1-sol", at: "x", macosBuild: "25G99", argvHash: codexArgvHash() }));
  assert.deepEqual(await g(), { bin, model: "gpt-6.1-sol" });
  await assert.rejects(g({ status: "Logged in using an API key - sk-…\n" }), /没有用 ChatGPT 登录/);
  await assert.rejects(g({ find: "/opt/homebrew/bin/codex" }), /需要重新验证/);
  await fs.appendFile(bin, "# upgraded\n");
  await assert.rejects(g(), /需要重新验证/);
});

test("70 A5: the Codex task card (agentViews.js) names the Claude Code memory folder, in the same words as the confirm card", async () => {
  const { readFileSync } = await import("node:fs");
  const view = readFileSync(new URL("../src/web/agentViews.js", import.meta.url), "utf8");
  const core = readFileSync(new URL("../src/core/agents.ts", import.meta.url), "utf8");
  const scope = "只能读这个项目的文件和它在 Claude Code 里的记忆（如果有），不能改、不能联网，读不到你的其他文件";
  assert.ok(view.includes(`Codex 在你的项目里只读：${scope}`), "the task card");
  assert.ok(core.includes(`"只读：${scope}"`), "the confirm card");
  assert.ok(!view.includes("只能读这个项目的文件，不能改"), "the old wording is gone");
});
