import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOSTART_LABEL, OPENER_NAME, agentPath, isOwnOpener, removeAutostartFiles, writeOpener, autostartStatus, buildAutostartPlist, defaultAutostartOpts, installAutostart, openerScript, trimServerLog, uninstallAutostart } from "../src/core/autostart";
import { LABEL as NIGHTLY_LABEL, realRun } from "../src/core/schedule";
import { configuredRepoPath, requireRepoPath } from "../src/core/env";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "autostart-"));

async function fakeInstall(root: string) {
  const repo = path.join(root, "app");
  await fs.mkdir(path.join(repo, "node_modules/tsx/dist"), { recursive: true });
  await fs.mkdir(path.join(repo, "src/server"), { recursive: true });
  await fs.writeFile(path.join(repo, "node_modules/tsx/dist/cli.mjs"), "");
  await fs.writeFile(path.join(repo, "src/server/index.ts"), "");
  const node = path.join(root, "bin/node");
  await fs.mkdir(path.dirname(node), { recursive: true });
  await fs.writeFile(node, "");
  return defaultAutostartOpts(repo, path.join(repo, "data"), node, path.join(root, "home"));
}

type Call = [string, string[]];
function fakeRun(loaded: boolean) {
  const calls: Call[] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([cmd, args]);
    return { code: args[0] === "print" && !loaded ? 113 : 0, out: "" };
  };
  return { run, calls };
}

test("the plist keeps the server alive and can find agents launchd would otherwise miss", () => {
  const xml = buildAutostartPlist(defaultAutostartOpts("/h/Gohan/app", "/h/Gohan/app/data", "/usr/local/bin/node", "/h"));
  assert.match(xml, /<key>Label<\/key><string>com\.gohan\.assistant<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(xml, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(xml, /<key>ThrottleInterval<\/key><integer>30<\/integer>/);
  assert.match(xml, /<string>Interactive<\/string>/);
  assert.doesNotMatch(xml, /Background/);
  assert.match(xml, /\/h\/\.local\/bin/);
  assert.match(xml, /\/h\/Gohan\/app\/data\/server\/logs\/server\.log/);
  assert.notEqual(AUTOSTART_LABEL, NIGHTLY_LABEL);
});

test("PATH lists each directory once", () => {
  const dirs = agentPath("/usr/local/bin/node", "/h").split(":");
  assert.equal(new Set(dirs).size, dirs.length);
  assert.ok(dirs.includes("/opt/homebrew/bin"));
});

test("relative paths are refused and special characters stay valid plist", async () => {
  assert.throws(() => buildAutostartPlist({ ...defaultAutostartOpts("/a", "/a/d", "/n/node", "/h"), node: "node" }), /absolute/);
  const dir = await tmp();
  const f = path.join(dir, "a.plist");
  await fs.writeFile(f, buildAutostartPlist(defaultAutostartOpts("/a&b<c>", "/a&b<c>/d", "/n/node", "/h")));
  execFileSync("/usr/bin/plutil", ["-lint", f]);
});

test("does not compete with something already on the port", async () => {
  const root = await tmp();
  const { run, calls } = fakeRun(false);
  await assert.rejects(installAutostart(await fakeInstall(root), 4321, { agentsDir: root + "/agents", desktopDir: root + "/desk", run, inUse: async () => true }), /已经被占用/);
  assert.ok(!existsSync(root + "/agents/" + AUTOSTART_LABEL + ".plist"));
  assert.ok(!calls.some(([, a]) => a[0] === "bootstrap"));
});

test("reinstalling over its own running service is allowed", async () => {
  const root = await tmp();
  const { run, calls } = fakeRun(true);
  let asked = false;
  const r = await installAutostart(await fakeInstall(root), 4321, { agentsDir: root + "/agents", desktopDir: root + "/desk", run, inUse: async () => { asked = true; return true; } });
  assert.equal(asked, false);
  assert.equal(r.loaded, true);
  const verbs = calls.map(([, a]) => a[0]);
  assert.ok(verbs.indexOf("bootout") < verbs.indexOf("bootstrap"));
});

test("bootstrap:false writes the files and loads nothing", async () => {
  const root = await tmp();
  const { run, calls } = fakeRun(false);
  const r = await installAutostart(await fakeInstall(root), 4321, { agentsDir: root + "/agents", desktopDir: root + "/desk", run, bootstrap: false, inUse: async () => false });
  assert.equal(r.loaded, false);
  assert.ok(existsSync(r.plist));
  assert.ok(!calls.some(([, a]) => a[0] === "bootstrap" || a[0] === "bootout"));
});

test("the desktop icon compiles and removal takes it away", async () => {
  const root = await tmp();
  const run = async (cmd: string, args: string[]) => (cmd === "/bin/launchctl" ? { code: 113, out: "" } : realRun(cmd, args));
  const deps = { agentsDir: root + "/agents", desktopDir: root + "/desk", run };
  const r = await installAutostart(await fakeInstall(root), 4567, { ...deps, bootstrap: false, inUse: async () => false });
  assert.equal(path.basename(r.opener), OPENER_NAME);
  assert.ok(existsSync(path.join(r.opener, "Contents/Resources/Scripts/main.scpt")));
  assert.equal(await uninstallAutostart(deps), true);
  assert.ok(!existsSync(r.opener));
  assert.ok(!existsSync(r.plist));
  assert.equal(await uninstallAutostart(deps), false);
});

test("70 A8: install, the switch's off and uninstall never delete or replace a same-named Desktop item the user made", async () => {
  const root = await tmp();
  const run = async (cmd: string, args: string[]) => (cmd === "/bin/launchctl" ? { code: 113, out: "" } : realRun(cmd, args));
  const desk = root + "/desk", deps = { agentsDir: root + "/agents", desktopDir: desk, run };
  const mine = path.join(desk, OPENER_NAME);
  // the user's own items of that name: an app of their own (osacompile, another script), a plain file, a link
  const own = async (kind: string) => {
    await fs.rm(mine, { recursive: true, force: true });
    await fs.mkdir(desk, { recursive: true });
    if (kind === "app") execFileSync("/usr/bin/osacompile", ["-o", mine, "-e", 'display dialog "my own"']);
    else if (kind === "file") await fs.writeFile(mine, "mine");
    else { await fs.mkdir(root + "/elsewhere", { recursive: true }); await fs.symlink(root + "/elsewhere", mine); }
  };
  const ops: [string, () => Promise<unknown>][] = [
    ["install", () => installAutostart(fakeInstallOpts!, 4567, { ...deps, bootstrap: false, inUse: async () => false })],
    ["switch off", () => removeAutostartFiles(deps)],
    ["uninstall", () => uninstallAutostart(deps)],
  ];
  const fakeInstallOpts = await fakeInstall(root);
  for (const kind of ["app", "file", "link"]) for (const [what, op] of ops) {
    await own(kind);
    assert.equal(await isOwnOpener(mine), false, `${kind}: not Gohan's`);
    await op();
    const st = await fs.lstat(mine).catch(() => null);
    assert.ok(st, `${kind} / ${what}: the user's item is still there`);
    if (kind === "app") assert.equal(await isOwnOpener(mine), false, `${kind} / ${what}: not replaced by Gohan's`);
  }
  // Gohan's own (real osacompile) is still made, recognised and removed
  await fs.rm(mine, { recursive: true, force: true });
  await writeOpener(4567, deps);
  assert.equal(await isOwnOpener(mine), true);
  await removeAutostartFiles(deps);
  assert.ok(!existsSync(mine), "Gohan's own icon is removed");
  await fs.rm(root, { recursive: true, force: true });
});

test("the icon opens the configured port and explains when the server is down", () => {
  const s = openerScript(5050).join("\n");
  assert.match(s, /http:\/\/localhost:5050\//);
  assert.match(s, /Gohan 没有在运行/);
  assert.match(s, /Google Chrome/);
});

test("status reads launchd's report", async () => {
  const root = await tmp();
  const run = async () => ({ code: 0, out: "\tstate = running\n\tpid = 4242\n\tlast exit code = 0\n" });
  assert.deepEqual(await autostartStatus({ agentsDir: root, run }), { installed: false, plist: path.join(root, AUTOSTART_LABEL + ".plist"), loaded: true, running: true, pid: "4242", lastExit: "0" });
  const down = await autostartStatus({ agentsDir: root, run: async () => ({ code: 113, out: "" }) });
  assert.equal(down.loaded, false);
  assert.equal(down.running, false);
});

test("the log is trimmed only past its limit and the same path keeps working", async () => {
  const f = path.join(await tmp(), "server.log");
  assert.equal(await trimServerLog(f, 10), false);
  await fs.writeFile(f, "short");
  assert.equal(await trimServerLog(f, 10), false);
  await fs.writeFile(f, "x".repeat(50));
  assert.equal(await trimServerLog(f, 10), true);
  assert.equal((await fs.stat(f)).size, 0);
  assert.equal((await fs.readFile(f + ".1", "utf8")).length, 50);
});

test("no project is assumed when REPO_PATH is unset", () => {
  const before = process.env.REPO_PATH;
  try {
    delete process.env.REPO_PATH;
    assert.equal(configuredRepoPath(), null);
    assert.throws(() => requireRepoPath(), /REPO_PATH/);
    process.env.REPO_PATH = "   ";
    assert.equal(configuredRepoPath(), null);
    process.env.REPO_PATH = "/x/y";
    assert.equal(requireRepoPath(), "/x/y");
  } finally {
    if (before === undefined) delete process.env.REPO_PATH; else process.env.REPO_PATH = before;
  }
});
