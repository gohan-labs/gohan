import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { TermService, TermRefused, TermUnavailable, findTmux } from "../src/core/term";

// PLAN_AGENTS §17d + §17f (T1) — against the REAL tmux on a private socket in a temp folder; `open` is a recorder
// (Terminal never opens). Every server is killed at the end.

const TMUX = (await findTmux())!;
const servers: string[] = [];
after(() => { for (const s of servers) { try { execFileSync(TMUX, ["-S", s, "kill-server"], { stdio: "ignore" }); } catch {} } });

async function mk(o: { projects?: { id: string; label: string; path: string }[]; env?: NodeJS.ProcessEnv; tmux?: string; dataDir?: string } = {}) {
  const dataDir = o.dataDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "jvt")));
  const opened: string[][] = [];
  let t = 0;
  const svc = new TermService({ dataDir, projects: async () => o.projects ?? [], open: async (a) => { opened.push(a); }, tmux: o.tmux ?? TMUX, home: dataDir, now: () => (t += 2000), shell: "/bin/sh",
    env: o.env ?? { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, SHELL: "/bin/sh", JV_CANARY_API_KEY: "canary-123", ANTHROPIC_API_KEY: "sk-ant-should-never-reach" } });
  servers.push(svc.sock);
  const tm = (...a: string[]) => execFileSync(TMUX, ["-S", svc.sock, ...a], { encoding: "utf8" }).trim();
  return { svc, dataDir, opened, tm };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a new terminal: our socket, folder 0700, our config, and NO keys from the app's environment in the pane", async () => {
  const { svc, tm } = await mk();
  const row = await svc.create(null);
  assert.equal(row.name, "me-1"); assert.equal(row.label, "我的终端 1"); assert.equal(row.project, "主目录");
  assert.equal(statSync(svc.dir).mode & 0o777, 0o700);
  assert.equal(statSync(svc.sock).mode & 0o777, 0o600, "tmux makes the socket private");
  const genv = tm("show-environment", "-g");
  assert.doesNotMatch(genv, /CANARY|ANTHROPIC/, "the server's global env");
  tm("send-keys", "-t", "=me-1:", "env > " + path.join(svc.dir, "pane-env.txt"), "Enter"); await sleep(600);
  const pane = readFileSync(path.join(svc.dir, "pane-env.txt"), "utf8");
  assert.doesNotMatch(pane, /CANARY|ANTHROPIC_API_KEY|sk-ant/, "the pane's env");
  assert.match(pane, /^HOME=/m);
  assert.equal(tm("show-options", "-gv", "update-environment"), "");
  assert.equal(tm("show-options", "-gv", "set-clipboard"), "off");
});

test("open: a one-line .command file (0700) run by `open -a Terminal`; the 「手动」 line is the same command; exact '=' target", async () => {
  const { svc, opened } = await mk();
  const row = await svc.create(null);
  await svc.open("me-1");
  assert.equal(opened.length, 1);
  const [flag, app, file] = opened[0]!;
  assert.deepEqual([flag, app], ["-a", "Terminal"]);
  assert.equal(statSync(file!).mode & 0o777, 0o700);
  const body = readFileSync(file!, "utf8");
  assert.equal(body, `#!/bin/sh\n${row.manual}\n`);
  assert.equal(row.manual, `exec '${TMUX}' -S '${svc.sock}' attach -t '=me-1'`);
  // the line really parses in zsh (the author's shell) and targets exactly me-1 — check with has-session instead of attach
  const check = row.manual.replace(/^exec /, "").replace(" attach -t ", " has-session -t ");
  assert.doesNotThrow(() => execFileSync("/bin/zsh", ["-f", "-c", check]));
});

test("a stale name never reaches another session: me-1 gone, me-10 alive → refused, nothing opened", async () => {
  const { svc, opened, tm } = await mk();
  for (let i = 0; i < 10; i++) await svc.create(null);
  assert.deepEqual((await svc.list()).map((r) => r.name).at(-1), "me-10");
  await assert.rejects(svc.create(null), /已经有 10 个终端了/, "at most 10");
  tm("kill-session", "-t", "=me-1");
  await assert.rejects(svc.open("me-1"), TermRefused);
  assert.equal(opened.length, 0, "me-1 never resolved to me-10");
});

test("names: injection attempts and unknown names are refused before tmux or open", async () => {
  const { svc, opened } = await mk();
  await svc.create(null);
  for (const bad of ["me-1; rm -rf ~", "me-1'", 'me-1"', "../me-1", "=me-1", "me-1\n", "ME-1", "me-", "x-1", "me-1 ", ""]) await assert.rejects(svc.open(bad), TermRefused, JSON.stringify(bad));
  await assert.rejects(svc.open("me-7"), TermRefused, "valid shape but not ours");
  assert.equal(opened.length, 0);
  // the name check on its own (the list check would also refuse these — two layers, each tested)
  for (const bad of ["me-1'", "me-1; id", "me-1$(id)", "../x"]) assert.throws(() => svc.attachLine(bad), TermRefused, bad);
});

test("the list: tmux is the truth — stale records dropped; hand-made sessions and pane/window titles never shown; numbers never reused", async () => {
  const { svc, tm } = await mk();
  await svc.create(null); await svc.create(null);
  tm("new-session", "-d", "-s", "evil-$(id)");
  tm("rename-window", "-t", "=me-1", "<img src=x onerror=alert(1)>");
  tm("kill-session", "-t", "=me-2");
  tm("new-session", "-d", "-s", "me-2"); // a hand-made session reusing our old name → a different session_id
  const rows = await svc.list();
  assert.deepEqual(rows.map((r) => r.name), ["me-1"]);
  assert.doesNotMatch(JSON.stringify(rows), /evil|onerror|img/);
  assert.equal((await svc.create(null)).name, "me-3", "never reuse me-2");
});

test("a new terminal only in a read-allowed project (by id) or the home folder", async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), "jvp"));
  const { svc, tm } = await mk({ projects: [{ id: "proj:x", label: "示例求职", path: proj }] });
  const row = await svc.create("proj:x");
  assert.equal(row.project, "示例求职");
  assert.equal(tm("display-message", "-p", "-t", "=me-1:", "#{pane_current_path}"), await fs.realpath(proj));
  await assert.rejects(svc.create("proj:other"), /没有允许读取/);
  await assert.rejects(svc.create("/etc"), /没有允许读取/, "a path is not an id");
});

test("a server already running on our socket with keys in its env → no new terminal", async () => {
  const { svc } = await mk();
  await svc.create(null);
  execFileSync(TMUX, ["-S", svc.sock, "set-environment", "-g", "OPENAI_API_KEY", "x"]);
  await assert.rejects(svc.create(null), /密钥类变量（OPENAI_API_KEY）/);
});

test("refusals before anything runs: tmux missing; a socket path with a space or a quote; a symlinked folder", async () => {
  const { svc } = await mk({ tmux: "/nonexistent/tmux" });
  await assert.rejects(svc.create(null), (e: any) => e instanceof TermRefused || e instanceof TermUnavailable);
  const missing = new TermService({ dataDir: "/tmp/x", projects: async () => [], tmux: undefined, open: async () => {} });
  void missing; // findTmux with no candidates:
  assert.equal(await findTmux(["/nonexistent/tmux"]), null);
  for (const name of ["with space", "quote'd"]) {
    const d = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "jvs")), name);
    await fs.mkdir(d);
    const s = new TermService({ dataDir: d, projects: async () => [], tmux: TMUX, open: async () => {} });
    await assert.rejects(s.list(), /路径不合适/, name);
  }
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "jvl"));
  await fs.mkdir(path.join(base, "real"));
  await fs.symlink(path.join(base, "real"), path.join(base, "tmux"));
  await assert.rejects(new TermService({ dataDir: base, projects: async () => [], tmux: TMUX, open: async () => {} }).list(), /不是你自己的普通文件夹/);
});

test("sessions outlive the service object (= a server restart); the tmux server is not in node's process group", async () => {
  const { svc, dataDir } = await mk();
  await svc.create(null);
  const again = new TermService({ dataDir, projects: async () => [], tmux: TMUX, open: async () => {} });
  assert.deepEqual((await again.list()).map((r) => r.name), ["me-1"]);
  const pid = execFileSync(TMUX, ["-S", svc.sock, "display-message", "-p", "#{pid}"], { encoding: "utf8" }).trim();
  const pgid = execFileSync("ps", ["-o", "pgid=", "-p", pid], { encoding: "utf8" }).trim();
  assert.notEqual(Number(pgid), process.pid, "not in our process group");
});

test("rate limit: two clicks within a second → the second is refused", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "jvr"));
  const svc = new TermService({ dataDir, projects: async () => [], tmux: TMUX, open: async () => {}, now: () => 1000, shell: "/bin/sh" });
  servers.push(svc.sock);
  await svc.create(null);
  await assert.rejects(svc.create(null), /太快了/);
});
