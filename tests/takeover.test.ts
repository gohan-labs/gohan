import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { AgentService, agentConnector, changeStateLine, type AgentProject } from "../src/core/agents";
import { TermService, findTmux } from "../src/core/term";
import { takeOver, takeoverSettings, scanSettings, settingsFiles, SECRET_DIRS, TermNeedsBilling } from "../src/core/takeover";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";

// PLAN_AGENTS §17i + §17j (T2 「接手」) — REAL tmux on a private socket, real git, a FAKE claude for both the one-shot
// task and the resumed session (it records argv / env / cwd, may edit or commit, then waits). Terminal never opens.

const TMUX = (await findTmux())!;
const servers: string[] = [];
after(() => { for (const s of servers) { try { execFileSync(TMUX, ["-S", s, "kill-server"], { stdio: "ignore" }); } catch {} } });
const SID = "0b7c6a8e-1f2d-4c3b-9a8e-7d6c5b4a3f21";
const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const until = async (f: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 30)); } };

async function setup(o: { session?: string } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jvk")));
  const repo = path.join(dir, "proj");
  await fs.mkdir(repo);
  g(repo, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "job_tracker.csv"), "id,company,status\n1,Contoso,Interviewing\n2,Fabrikam,Applied\n");
  g(repo, "add", "-A"); g(repo, "-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "init");
  // the one-shot task (stream-json): edits the tracker in its copy; SCEN:red also writes CLAUDE.md
  const task = path.join(dir, "fake-task.mjs");
  await fs.writeFile(task, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2); const prompt = args[args.indexOf("-p") + 1] || "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const change = args.includes("Read,Grep,Glob,Edit,Write");
out({ type: "system", subtype: "init", tools: change ? ["Read", "Grep", "Glob", "Edit", "Write"] : ["Read", "Grep", "Glob"], apiKeySource: "none", session_id: ${JSON.stringify(o.session ?? SID)}, model: "m", mcp_servers: [] });
if (change) { fs.writeFileSync("job_tracker.csv", fs.readFileSync("job_tracker.csv", "utf8").replace("Fabrikam,Applied", "Fabrikam,Rejected")); if (/SCEN:red/.test(prompt)) fs.writeFileSync("CLAUDE.md", "x\\n"); }
if (/SCEN:fail/.test(prompt)) out({ type: "result", is_error: true, result: "boom" });
else out({ type: "result", is_error: false, result: "在副本里改好了。", usage: { input_tokens: 1, output_tokens: 1 } });
`, { mode: 0o755 });
  // the resumed interactive Claude: records what it got; action.txt says what it does in its folder; then waits
  const resume = path.join(dir, "fake-resume.sh");
  await fs.writeFile(resume, `#!/bin/sh
printf '%s\\n' "$@" > '${dir}/argv.txt'; env > '${dir}/env.txt'; pwd -P > '${dir}/cwd.txt'
case "$(cat '${dir}/action.txt' 2>/dev/null)" in
  edit) echo new > newfile.md ;;
  commit) echo "3,Litware,Applied" >> job_tracker.csv; git -c user.name=x -c user.email=x@x commit -qam inject ;;
esac
exec sleep 120
`, { mode: 0o755 });
  const dataDir = path.join(dir, "data");
  const svc = new AgentService({ dataDir, managedSettings: path.join(dir, "cc-managed.json"), /* 69a: never the machine's own Claude Code settings */ bin: task, pollMs: 40, worktreesDir: path.join(dir, "wt") });
  const opened: string[][] = [];
  let t = 0;
  const term = new TermService({ dataDir, projects: async () => [], tmux: TMUX, home: dir, shell: "/bin/sh", now: () => (t += 2000), open: async (a) => { opened.push(a); },
    env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, SHELL: "/bin/sh", JV_CANARY_API_KEY: "canary-123", ANTHROPIC_API_KEY: "sk-ant-should-never-reach" } });
  servers.push(term.sock);
  svc.takeoverAlive = (id) => term.alive(`jv-${id}`);
  const project: AgentProject = { id: "proj:x", label: "求职", path: repo, git: true, change: true, codex: true };
  let allowed = [project];
  const home = path.join(dir, "home"); await fs.mkdir(home);
  const deps = { agents: svc, term, dataDir, allowed: async () => allowed, home, claude: resume, managed: path.join(dir, "managed.json") };
  const tm = (...a: string[]) => execFileSync(TMUX, ["-S", term.sock, ...a], { encoding: "utf8" }).trim();
  const done = async (id: string) => { await until(() => { const x = svc.get(id)!; return x.status !== "running" && (x.mode === "read" || !!x.worktree?.diffHead || !!x.error); }); return svc.get(id)!; };
  const ended = (id: string) => { try { tm("kill-session", "-t", `=jv-${id}`); } catch {} };
  return { dir, repo, svc, term, opened, project, deps, tm, done, ended, home, dataDir, setAllowed: (a: AgentProject[]) => { allowed = a; } };
}
/** the fake has finished writing this file (exists AND has its line — `>` creates it empty first) */
const wrote = (f: string) => { try { return readFileSync(f, "utf8").endsWith("\n"); } catch { return false; } };
const args = (dir: string) => readFileSync(path.join(dir, "argv.txt"), "utf8").trimEnd().split("\n");

test("settings: absolute deny rules use `//`; the sandbox walls (denyRead/denyWrite); every writing command asks; a change take-over can't leave its copy", () => {
  const r = JSON.parse(takeoverSettings({ dataDir: "/d/data", home: "/h", mode: "read", project: "/p/proj" }));
  assert.ok(r.permissions.deny.includes("Read(//d/data/**)") && r.permissions.deny.includes("Edit(//d/data/**)"));
  assert.ok(r.permissions.deny.includes("Read(//h/.ssh/**)"));
  assert.ok(r.permissions.deny.every((x: string) => /^(Read|Edit)\(\/\/[^/]/.test(x)), "never a single-slash (cwd-anchored) rule");
  assert.deepEqual(r.sandbox.filesystem.denyRead, ["/d/data", ...SECRET_DIRS.map((d) => `/h/${d}`)]);
  assert.equal(r.sandbox.enabled, true); assert.equal(r.sandbox.failIfUnavailable, true); assert.equal(r.sandbox.autoAllowBashIfSandboxed, false);
  assert.equal(r.permissions.disableBypassPermissionsMode, "disable"); assert.equal(r.permissions.defaultMode, "default");
  assert.equal(r.sandbox.allowUnsandboxedCommands, undefined, "read: the author may approve a command outside the sandbox");
  assert.doesNotMatch(JSON.stringify(r), /\/p\/proj/);
  const c = JSON.parse(takeoverSettings({ dataDir: "/d/data", home: "/h", mode: "change", project: "/p/proj" }));
  assert.equal(c.sandbox.allowUnsandboxedCommands, false);
  for (const x of ["Edit(//p/proj/**)", "Read(//p/proj/.git/**)", "Edit(//p/proj/.git/**)"]) assert.ok(c.permissions.deny.includes(x), x);
  assert.ok(c.sandbox.filesystem.denyWrite.includes("/p/proj"));
});

test("settings scan: one fixture per key that our flags can't take away (bypass), or that bills an API key (billing — 69a §1.5); the author's real shape passes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jvs-"));
  const guarded = ["/d/data", "/h/.ssh"];
  // billing: asked first (author 2026-12-24), never mixed into the bypass refusals
  const billing: [string, unknown, string][] = [
    ["helper", { apiKeyHelper: "/bin/echo k" }, "apiKeyHelper"],
    ["envkey", { env: { ANTHROPIC_API_KEY: "x" } }, "env.ANTHROPIC_API_KEY"],
    ["baseurl", { env: { ANTHROPIC_BASE_URL: "x" } }, "env.ANTHROPIC_BASE_URL"],
    ["bedrock", { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }, "env.CLAUDE_CODE_USE_BEDROCK"],
    ["foundry", { env: { CLAUDE_CODE_USE_FOUNDRY: "1" } }, "env.CLAUDE_CODE_USE_FOUNDRY"],
    ["bedrocktoken", { env: { AWS_BEARER_TOKEN_BEDROCK: "t" } }, "env.AWS_BEARER_TOKEN_BEDROCK"],
  ];
  for (const [name, body, key] of billing) {
    const f = path.join(dir, `${name}.json`);
    await fs.writeFile(f, JSON.stringify(body));
    const scan = await scanSettings([f], guarded);
    assert.deepEqual(scan.bypass, [], name); assert.deepEqual(scan.billing, [{ file: f, key }], name);
  }
  const cases: [string, unknown, RegExp | null][] = [
    ["author", { statusLine: {}, enabledPlugins: {}, autoMode: {}, permissions: { allow: ["Bash(git commit:*)"] } }, null],
    // 69b §7 收窄 (author 2026-12-24): names that bill nothing are neither billing nor bypass
    ["model", { env: { ANTHROPIC_MODEL: "claude-x", ANTHROPIC_SMALL_FAST_MODEL: "y", ANTHROPIC_DEFAULT_SONNET_MODEL: "z" } }, null],
    ["excluded", { sandbox: { excludedCommands: ["tmux"] } }, /excludedCommands/],
    ["sock", { sandbox: { network: { allowUnixSockets: ["/x"] } } }, /allowUnixSockets/],
    ["allsock", { sandbox: { network: { allowAllUnixSockets: true } } }, /allowUnixSockets/],
    ["write", { sandbox: { filesystem: { allowWrite: ["//d/data/agents"] } } }, /allowWrite/],
    ["read", { sandbox: { filesystem: { allowRead: ["/h"] } } }, /allowRead/],
    ["addir", { permissions: { additionalDirectories: ["/d/data"] } }, /additionalDirectories/],
    ["otherwrite", { sandbox: { filesystem: { allowWrite: ["/tmp/build"] } } }, null],
    ["broken", "{not json", null],
  ];
  for (const [name, body, want] of cases) {
    const f = path.join(dir, `${name}.json`);
    await fs.writeFile(f, typeof body === "string" ? body : JSON.stringify(body));
    const scan = await scanSettings([f], guarded);
    assert.deepEqual(scan.billing, [], name);
    if (want) assert.match(scan.bypass.join(";"), want, name); else assert.deepEqual(scan.bypass, [], name);
  }
  const files = settingsFiles({ home: "/h", cwd: "/wt/copy", main: "/p/proj", managed: "/m.json" });
  for (const f of ["/h/.claude/settings.json", "/wt/copy/.claude/settings.local.json", "/p/proj/.claude/settings.local.json", "/m.json"]) assert.ok(files.includes(f), f);
});

test("接手 a 问答 task: argv form (no shell), the project folder, a clean env + NO_AUTOPUSH, opened in Terminal; listed as Claude; reused", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "Contoso 现在是什么状态");
  await e.done(t.id);
  assert.equal(e.svc.view(e.svc.get(t.id)!).takeover, true);
  const row = await takeOver(e.deps, t.id);
  await until(() => wrote(path.join(e.dir, "cwd.txt"))); // written last by the fake
  const a = args(e.dir);
  assert.deepEqual(a.slice(0, 3), ["--resume", SID, "--settings"]); assert.equal(a.length, 4);
  assert.deepEqual(JSON.parse(a[3]!), JSON.parse(takeoverSettings({ dataDir: e.dataDir, home: e.home, mode: "read", project: e.repo })));
  assert.equal(readFileSync(path.join(e.dir, "cwd.txt"), "utf8").trim(), e.repo);
  const env = readFileSync(path.join(e.dir, "env.txt"), "utf8");
  assert.doesNotMatch(env, /CANARY|ANTHROPIC|sk-ant/); assert.match(env, /^NO_AUTOPUSH=1$/m);
  const start = e.tm("display-message", "-p", "-t", `=jv-${t.id}:`, "#{pane_start_command}");
  assert.ok(start.replace(/^"/, "").startsWith(e.deps.claude), start); assert.doesNotMatch(start, /sh -c|zsh/, "no shell in between");
  assert.equal(row.kind, "agent"); assert.equal(row.label, "Claude · Contoso 现在是什么状态"); assert.equal(row.task, t.id);
  assert.equal(row.manual, `exec '${TMUX}' -S '${e.term.sock}' attach -t '=jv-${t.id}'`);
  assert.equal(e.opened.length, 1); assert.match(readFileSync(e.opened[0]![2]!, "utf8"), new RegExp(`=jv-${t.id}'`));
  const again = await takeOver(e.deps, t.id);
  assert.equal(again.name, row.name); assert.equal(e.opened.length, 2, "opened again");
  assert.equal(e.tm("list-sessions", "-F", "#{session_name}"), `jv-${t.id}`, "not started twice");
  assert.deepEqual((await e.term.list()).map((r) => r.name), [`jv-${t.id}`]);
});

test("the list: a jv row whose pane id/pid don't match the record is hidden (tmux is the truth, not the name)", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "看一下");
  await e.done(t.id);
  await takeOver(e.deps, t.id);
  const f = path.join(e.term.dir, "sessions.json");
  const rec = JSON.parse(readFileSync(f, "utf8"));
  rec.sessions[0].pane.pid += 1; await fs.writeFile(f, JSON.stringify(rec));
  assert.deepEqual(await e.term.list(), []);
});

test("refusals before anything starts: running, no/odd session id, project switched off, data folder inside, a bypassing setting, no claude", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "看一下");
  await e.done(t.id);
  const x = e.svc.get(t.id)!;
  x.status = "running"; await assert.rejects(takeOver(e.deps, t.id), /还在跑/); x.status = "done";
  for (const bad of [undefined, "s1", "--x", "$(id)", SID + "\n"]) { x.claudeSession = bad; await assert.rejects(takeOver(e.deps, t.id), /没有可以接着的对话/, String(bad)); }
  x.claudeSession = SID;
  e.setAllowed([]); await assert.rejects(takeOver(e.deps, t.id), /没有允许/); e.setAllowed([e.project]);
  await assert.rejects(takeOver({ ...e.deps, dataDir: path.join(e.repo, "data") }, t.id), /助理自己的数据/);
  await fs.mkdir(path.join(e.repo, ".claude"));
  await fs.writeFile(path.join(e.repo, ".claude", "settings.local.json"), JSON.stringify({ sandbox: { excludedCommands: ["tmux"] } }));
  await assert.rejects(takeOver(e.deps, t.id), /绕开保护.*excludedCommands/);
  await fs.rm(path.join(e.repo, ".claude"), { recursive: true });
  // 69a §1.5: billing settings are asked about (409 on the server), not refused — and a bypass entry still refuses even ticked
  await fs.writeFile(e.deps.managed, JSON.stringify({ apiKeyHelper: "x" }));
  await assert.rejects(takeOver(e.deps, t.id), (err: any) => err instanceof TermNeedsBilling && /apiKeyHelper/.test(err.reasons.join()));
  await fs.writeFile(e.deps.managed, JSON.stringify({ apiKeyHelper: "x", sandbox: { excludedCommands: ["tmux"] } }));
  await assert.rejects(takeOver(e.deps, t.id, { billingOk: true }), /绕开保护.*excludedCommands/);
  await fs.rm(e.deps.managed);
  await assert.rejects(takeOver({ ...e.deps, claude: null }, t.id), /没有找到 claude/);
  assert.equal(existsSync(path.join(e.dir, "argv.txt")), false, "nothing started");
  assert.equal(e.opened.length, 0);
});

test("接手 a 改动 task: only in its copy; 合并 / 放弃 / undo refused while it's open; untouched copy → the card merges", async () => {
  const e = await setup();
  const t = await e.svc.startChange(e.project, "把 Fabrikam 标成被拒");
  const d = await e.done(t.id);
  const head = d.worktree!.diffHead!;
  assert.match(head, /^[0-9a-f]{40}$/);
  await takeOver(e.deps, t.id);
  await until(() => wrote(path.join(e.dir, "cwd.txt")));
  assert.equal(readFileSync(path.join(e.dir, "cwd.txt"), "utf8").trim(), await fs.realpath(d.worktree!.path));
  assert.deepEqual(JSON.parse(args(e.dir)[3]!), JSON.parse(takeoverSettings({ dataDir: e.dataDir, home: e.home, mode: "change", project: e.repo })));
  await assert.rejects(e.svc.merge(t.id, { head }), /还在这个副本里开着/);
  await assert.rejects(e.svc.discard(t.id), /还在这个副本里开着/);
  const change = agentConnector({ svc: e.svc, allowed: async () => [e.project] }).actions.find((a) => a.name === "agent_change")!;
  await assert.rejects(change.undo!({ taskId: t.id } as any, {} as any), /还在这个副本里开着/);
  e.ended(t.id);
  const r = await e.svc.merge(t.id, { head });
  assert.equal(r.how, "fast-forward");
  assert.match(readFileSync(path.join(e.repo, "job_tracker.csv"), "utf8"), /Fabrikam,Rejected/);
  await assert.rejects(takeOver(e.deps, t.id), /已经合并/);
});

test("after a take-over EDITED the copy: the merge is refused, re-collected (our commit), a new card; the old card can never merge it", async () => {
  const e = await setup();
  const t = await e.svc.startChange(e.project, "把 Fabrikam 标成被拒");
  const old = (await e.done(t.id)).worktree!.diffHead!;
  await fs.writeFile(path.join(e.dir, "action.txt"), "edit");
  await takeOver(e.deps, t.id);
  await until(() => existsSync(path.join(d0(e, t.id), "newfile.md")));
  e.ended(t.id);
  let again = 0; e.svc.on("recollected", () => again++);
  await assert.rejects(e.svc.merge(t.id, { head: old }), /又改过了.*新的合并卡片/);
  assert.equal(again, 1);
  const x = e.svc.get(t.id)!;
  assert.deepEqual(x.diff!.files.map((f) => f.path).sort(), ["job_tracker.csv", "newfile.md"]);
  assert.notEqual(x.worktree!.diffHead, old);
  assert.equal(g(e.repo, "log", "-1", "--format=%an", x.worktree!.branch), "Jarvis (Claude Code)");
  await assert.rejects(e.svc.merge(t.id, { head: old }), /旧的/, "the old card");
  assert.equal(existsSync(path.join(e.repo, "newfile.md")), false, "nothing merged yet");
  await e.svc.merge(t.id, { head: x.worktree!.diffHead! });
  assert.equal(readFileSync(path.join(e.repo, "newfile.md"), "utf8"), "new\n");
});

test("after a take-over COMMITTED in the copy: the branch tip moved → refused + re-collected; the diff shows the commit", async () => {
  const e = await setup();
  const t = await e.svc.startChange(e.project, "把 Fabrikam 标成被拒");
  const old = (await e.done(t.id)).worktree!.diffHead!;
  await fs.writeFile(path.join(e.dir, "action.txt"), "commit");
  await takeOver(e.deps, t.id);
  await until(() => g(e.repo, "rev-parse", e.svc.get(t.id)!.worktree!.branch) !== old);
  e.ended(t.id);
  await assert.rejects(e.svc.merge(t.id), /又改过了/);
  assert.match(e.svc.get(t.id)!.diff!.text, /Litware/);
});

test("change refusals: discarded, red files, still collecting (no diffHead), not done; the task's lock orders take-over before a parallel merge", async () => {
  const e = await setup();
  const red = await e.svc.startChange(e.project, "SCEN:red 改一下");
  await e.done(red.id);
  assert.equal(e.svc.view(e.svc.get(red.id)!).takeover, false);
  await assert.rejects(takeOver(e.deps, red.id), /标红/);
  const t = await e.svc.startChange(e.project, "把 Fabrikam 标成被拒");
  const d = await e.done(t.id);
  const h = d.worktree!.diffHead; delete d.worktree!.diffHead;
  await assert.rejects(takeOver(e.deps, t.id), /还在整理/); d.worktree!.diffHead = h;
  d.status = "failed"; await assert.rejects(takeOver(e.deps, t.id), /没有正常完成/); d.status = "done";
  const [a, b] = await Promise.allSettled([takeOver(e.deps, t.id), e.svc.merge(t.id, { head: h! })]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected"); assert.match(String((b as PromiseRejectedResult).reason), /还在这个副本里开着/);
  e.ended(t.id);
  await e.svc.discard(t.id);
  await assert.rejects(takeOver(e.deps, t.id), /已经放弃/);
});

test("the merge CARD across a take-over: refused while open → a fresh card at once; copy changed → refused again → a new card (new diff) merges", async () => {
  const e = await setup();
  const reg = new Registry();
  let actions!: ActionService;
  reg.register(agentConnector({ svc: e.svc, allowed: async () => [e.project], repropose: async (sid, id) => { const s = actions.sessions.peek(sid); if (s) await actions.propose(s, "agent_merge", { taskId: id }); } }));
  const sessions = new Sessions(); const s = sessions.get(undefined);
  actions = new ActionService(reg, sessions, new ActionLog(path.join(e.dir, "a")), new AlwaysAllow(path.join(e.dir, "a", "always.json")));
  const states: string[] = []; e.svc.on("state", (x, why: string) => states.push(`${why} ${changeStateLine(x)}`));
  const t = await e.svc.startChange(e.project, "把 Fabrikam 标成被拒");
  await e.done(t.id);
  const card = async () => { const p = actions.pendingFor(s.id).filter((v: any) => v.action === "agent_merge"); assert.equal(p.length, 1, "exactly one merge card"); return p[0] as any; };
  const first = await actions.propose(s, "agent_merge", { taskId: t.id });
  if (first.kind !== "card") return assert.fail();
  assert.equal((first.view.preview as any).takeover, t.id, "「先接手看看」 on the card itself (the card covers the task panel)");
  await fs.writeFile(path.join(e.dir, "action.txt"), "edit");
  await takeOver(e.deps, t.id);
  await until(() => existsSync(path.join(d0(e, t.id), "newfile.md")));
  await assert.rejects(actions.confirm(first.view.id, first.view.hash, s.id), /还在这个副本里开着/);
  const second = await card();
  assert.notEqual(second.id, first.view.id, "a fresh card, ready when the author comes back");
  e.ended(t.id);
  await assert.rejects(actions.confirm(second.id, second.hash, s.id), /又改过了/);
  const third = await card();
  assert.match(third.preview.fields.find((f: any) => f.label === "改动").value, /newfile\.md/, "the new card shows what the take-over added");
  await actions.confirm(third.id, third.hash, s.id);
  assert.equal(readFileSync(path.join(e.repo, "newfile.md"), "utf8"), "new\n");
  assert.equal(actions.pendingFor(s.id).length, 0, "merged → no card left");
  // the model is told each step (it said 「还没有合并」 after a merge in the acceptance run, from the stale note)
  assert.equal(states.length, 2);
  assert.match(states[0]!, /NEW merge card.*NOT merged/s); assert.match(states[1]!, /clicked 合并.*merged this change into the project/s);
});

function d0(e: Awaited<ReturnType<typeof setup>>, id: string) { return e.svc.get(id)!.worktree!.path; }

test("69a §1.5: settings that bill an API account → 接手 asks (TermNeedsBilling); ticked for this click it opens; the tmux env stays clean", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "Contoso 现在是什么状态");
  await e.done(t.id);
  await fs.mkdir(path.join(e.home, ".claude"), { recursive: true });
  await fs.writeFile(path.join(e.home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/bin/echo k", env: { ANTHROPIC_BASE_URL: "https://x.invalid" } }));
  await assert.rejects(takeOver(e.deps, t.id), (err: any) => err instanceof TermNeedsBilling && err.reasons.length === 2 && !err.reasons.join().includes("x.invalid"));
  assert.equal(existsSync(path.join(e.dir, "argv.txt")), false, "nothing started without the tick");
  const row = await takeOver(e.deps, t.id, { billingOk: true });
  assert.equal(row.task, t.id);
  await until(() => wrote(path.join(e.dir, "cwd.txt")));
  assert.doesNotMatch(readFileSync(path.join(e.dir, "env.txt"), "utf8"), /ANTHROPIC|sk-ant/, "§17f #3 unchanged: no key in the tmux env");
  e.ended(t.id);
});

test("69b §7 收窄: 接手 with only ANTHROPIC_MODEL in the settings opens at once (no cost question); a key in the same file asks", async () => {
  const e = await setup();
  const t = await e.svc.start(e.project, "Contoso 现在是什么状态");
  await e.done(t.id);
  await fs.mkdir(path.join(e.home, ".claude"), { recursive: true });
  const user = path.join(e.home, ".claude", "settings.json");
  await fs.writeFile(user, JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-x", ANTHROPIC_MODEL: "claude-x" } }));
  await assert.rejects(takeOver(e.deps, t.id), (err: any) => err instanceof TermNeedsBilling && err.reasons.length === 1 && /env\.ANTHROPIC_API_KEY/.test(err.reasons[0]!));
  assert.equal(existsSync(path.join(e.dir, "argv.txt")), false, "nothing started without the tick");
  await fs.writeFile(user, JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-x" } }));
  const row = await takeOver(e.deps, t.id);
  assert.equal(row.task, t.id, "only ANTHROPIC_MODEL → no question");
  await until(() => wrote(path.join(e.dir, "cwd.txt")));
  e.ended(t.id);
});
