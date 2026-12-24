import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOSTART_LABEL, OPENER_NAME, OPENER_SCRIPT, openerMark, buildAutostartPlist, defaultAutostartOpts, removeAutostartFiles, writeAutostartFiles } from "../src/core/autostart";
import { LABEL, buildPlist, defaultPlistOpts, install, plistPath, status, uninstall } from "../src/core/schedule";
import { launchdHost, parseSwitchBody } from "../src/core/launchdHost";
import { hasSpoken } from "../src/core/firstWords";
import { COPY_REFUSAL, autostartOn, nightlyAction, nightlyOn, refusal, setAutostart, setNightly } from "../src/core/launchdSwitches";
import { buildHealth } from "../src/core/healthChecks";
import { NightlyPaths, readConfig } from "../src/core/nightly";

// docs/gohan/47 §1.2, §3 (gohan-dd 11-27): the 设置 page's two switches — the body they accept, the test-only fake
// launchd (gates), that the page's autostart path never runs launchctl, TMPDIR in both plists (19 S3-b) — and 47 §1.1's
// 「说第一句话」 check. Never touches the real ~/Library/LaunchAgents and never runs a real launchctl.

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "launchd-switch-"));

async function fakeRepo(root: string) {
  const repo = path.join(root, "app");
  for (const f of ["node_modules/tsx/dist/cli.mjs", "src/server/index.ts", "src/nightly.ts", "bin/node"]) {
    await fs.mkdir(path.dirname(path.join(repo, f)), { recursive: true });
    await fs.writeFile(path.join(repo, f), "");
  }
  return { repo, node: path.join(repo, "bin/node") };
}

test("47 §1.2 / 46 §8: the switch body is exactly {\"on\": true|false} — nothing else", () => {
  assert.equal(parseSwitchBody('{"on":true}'), true);
  assert.equal(parseSwitchBody('{"on":false}'), false);
  for (const bad of ['{}', '{"on":"true"}', '{"on":1}', '{"on":true,"plist":"<plist/>"}', '{"on":true,"path":"/tmp/x"}',
    '{"command":"launchctl"}', '{"action":"install"}', '[true]', 'true', '"on"', 'null', '', '{"on":true', '{"ON":true}'])
    assert.equal(parseSwitchBody(bad), null, bad);
});

test("47 §3: GOHAN_FAKE_LAUNCHD gates — only with SP_DATA_DIR, only an existing temp folder outside HOME", async () => {
  const dir = await tmp();
  try {
    assert.equal(launchdHost({}).mode, "real");
    assert.equal(launchdHost({ SP_DATA_DIR: dir }).mode, "copy");
    // gate 1 (revert check target): without a data copy it refuses — never a fake that a real install could fall into
    assert.throws(() => launchdHost({ GOHAN_FAKE_LAUNCHD: dir }), /只能和 SP_DATA_DIR 一起用/);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: "tmp/x" }), /绝对路径/);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: path.join(dir, "missing") }), /已经存在/);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: os.homedir() }), /用户目录/);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: path.join(os.homedir(), "Library") }), /用户目录/);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: os.tmpdir() }), /临时目录里面/, "the temp root itself is not a test folder");
    // review S3-7: the account's real home counts even when HOME points elsewhere
    const savedHome = process.env.HOME;
    process.env.HOME = dir;
    try { assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: os.userInfo().homedir }), /用户目录/); }
    finally { process.env.HOME = savedHome; }
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: "/usr" }), /临时目录里面/);
    // a symlink inside temp that points under HOME is judged by where it really goes
    const link = path.join(dir, "to-home");
    await fs.symlink(os.homedir(), link);
    assert.throws(() => launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: link }), /用户目录/);
    const h = launchdHost({ SP_DATA_DIR: dir, GOHAN_FAKE_LAUNCHD: dir });
    assert.equal(h.mode, "fake");
    if (h.mode === "fake") assert.equal(h.agentsDir, path.join(realpathSync(dir), "LaunchAgents"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 §3 condition 3: in fake mode install / status / uninstall / the page's file steps start no process at all", async () => {
  const dir = await tmp();
  const names = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const;
  const saved = Object.fromEntries(names.map((n) => [n, (cp as any)[n]]));
  const spawned: string[] = [];
  for (const n of names) (cp as any)[n] = (...a: unknown[]) => { spawned.push(`${n} ${String(a[0])}`); throw new Error(`no child process in fake mode (${n})`); };
  syncBuiltinESMExports();
  try {
    const { repo, node } = await fakeRepo(dir);
    const h = launchdHost({ SP_DATA_DIR: path.join(dir, "data"), GOHAN_FAKE_LAUNCHD: dir });
    assert.equal(h.mode, "fake");
    if (h.mode !== "fake") return;
    const deps = { agentsDir: h.agentsDir, run: h.run };
    const nightly = { ...defaultPlistOpts(repo, path.join(dir, "data"), "/private/tmp/u"), node };
    await install(nightly, deps);
    assert.equal((await status(LABEL, deps)).loaded, true);
    assert.equal(await uninstall(LABEL, deps), true);
    await writeAutostartFiles(defaultAutostartOpts(repo, path.join(dir, "data"), node, path.join(dir, "home"), "/private/tmp/u"), 4999, { ...deps, desktopDir: h.desktopDir });
    assert.equal(await removeAutostartFiles({ agentsDir: h.agentsDir, desktopDir: h.desktopDir }), true);
    // review S3-6: what the server's write routes run (launchdSwitches.ts), with the DEFAULT opts — TMPDIR comes from the
    // fake folder, so getconf is never started either
    const dataDir = path.join(dir, "data");
    await setNightly(true, h, repo, dataDir);
    assert.equal(await nightlyOn(h), true);
    assert.match(await fs.readFile(plistPath(LABEL, h.agentsDir), "utf8"), new RegExp(`<key>TMPDIR</key><string>${h.tmpDir}</string>`));
    await setNightly(false, h, repo, dataDir);
    await setAutostart(true, h, repo, dataDir, 4999);
    assert.match(await fs.readFile(plistPath(AUTOSTART_LABEL, h.agentsDir), "utf8"), new RegExp(`<key>TMPDIR</key><string>${h.tmpDir}</string>`));
    await setAutostart(false, h, repo, dataDir, 4999);
    assert.deepEqual(spawned, [], "nothing spawned");
    const calls = (await fs.readFile(path.join(h.dir, "calls.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(calls.some((c) => c.cmd === "/bin/launchctl" && c.args[0] === "bootstrap"), "the fake saw the nightly bootstrap");
    assert.ok(calls.some((c) => c.cmd === "/usr/bin/osacompile"));
  } finally {
    for (const n of names) (cp as any)[n] = saved[n];
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("47 §1.2 (gohan-dd 11-27): the page's autostart on/off writes or removes files only — never launchctl", async () => {
  const dir = await tmp();
  try {
    const { repo, node } = await fakeRepo(dir);
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      if (cmd.endsWith("launchctl")) assert.fail(`the page path ran launchctl ${args.join(" ")}`);
      calls.push(cmd);
      if (cmd.endsWith("osacompile")) { const f = path.join(args[args.indexOf("-o") + 1]!, OPENER_SCRIPT); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, openerMark()); } // like osacompile (70 A8)
      return { code: 0, out: "" };
    };
    const agentsDir = path.join(dir, "LaunchAgents"), desktopDir = path.join(dir, "Desktop");
    const r = await writeAutostartFiles(defaultAutostartOpts(repo, path.join(dir, "data"), node, path.join(dir, "home"), "/private/tmp/u"), 4999, { agentsDir, desktopDir, run });
    assert.equal(r.plist, plistPath(AUTOSTART_LABEL, agentsDir));
    assert.ok(existsSync(r.plist) && existsSync(path.join(desktopDir, OPENER_NAME)));
    assert.deepEqual(calls, ["/usr/bin/plutil", "/usr/bin/osacompile"]);
    // off: removeAutostartFiles takes no run at all — there is nothing it could call
    assert.equal(await removeAutostartFiles({ agentsDir, desktopDir }), true);
    assert.ok(!existsSync(r.plist) && !existsSync(path.join(desktopDir, OPENER_NAME)));
    assert.equal(await removeAutostartFiles({ agentsDir, desktopDir }), false, "already off");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("19 S3-b: both plists say TMPDIR; the defaults fill it with this user's own temp folder", () => {
  const n = buildPlist({ ...defaultPlistOpts("/h/app", "/h/app/data", "/var/folders/xy/T"), node: "/usr/local/bin/node" });
  assert.match(n, /<key>TMPDIR<\/key><string>\/var\/folders\/xy\/T<\/string>/);
  const a = buildAutostartPlist(defaultAutostartOpts("/h/app", "/h/app/data", "/usr/local/bin/node", "/h", "/var/folders/xy/T"));
  assert.match(a, /<key>TMPDIR<\/key><string>\/var\/folders\/xy\/T<\/string>/);
  assert.ok(path.isAbsolute(defaultPlistOpts("/h/app", "/h/app/data").tmpDir!));
  assert.throws(() => buildPlist({ ...defaultPlistOpts("/h/app", "/h/app/data", "rel"), node: "/n" }), /tmpDir/);
  // the labels stay (23, CLAUDE.md)
  assert.equal(LABEL, "com.speakingpractice.nightly");
  assert.equal(AUTOSTART_LABEL, "com.gohan.assistant");
});

test("47 §1.1 说第一句话: a user turn with words, today or earlier — not a later file, not empty, not a torn line", async () => {
  const dir = await tmp();
  try {
    const w = (day: string, rows: unknown[]) => fs.writeFile(path.join(dir, `${day}.jsonl`), rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
    const at = (d: string) => new Date(`${d}T12:00:00Z`);
    assert.equal(await hasSpoken(path.join(dir, "missing"), at("2026-11-27")), false);
    await w("2026-11-27", [{ role: "system", text: "x" }, { role: "assistant", text: "你好" }, { role: "user", text: "   " }, '{"role":"user","te']);
    assert.equal(await hasSpoken(dir, at("2026-11-27")), false, "no real user words");
    await w("2026-11-28", [{ role: "user", text: "明天的话" }]);
    assert.equal(await hasSpoken(dir, at("2026-11-27")), false, "a file dated after today doesn't count");
    await w("2026-11-20", [{ at: "x", conversationId: "c", role: "user", text: "今天有点累" }]);
    assert.equal(await hasSpoken(dir, at("2026-11-27")), true, "an earlier day counts");
    await fs.writeFile(path.join(dir, "notes.txt"), '{"role":"user","text":"x"}');
    assert.equal(await hasSpoken(dir, at("2026-11-19")), false, "only YYYY-MM-DD.jsonl files");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 review S2-4: a UTC-5 user speaking at 20:00 local — the turn lands in tomorrow's (UTC) file and still counts", async () => {
  const dir = await tmp();
  try {
    // 2026-11-27 20:00 at UTC-5 = 2026-11-28 01:00Z; Assistant.log names the file by the UTC date
    const now = new Date("2026-11-28T01:00:00Z");
    assert.equal(now.toISOString().slice(0, 10), "2026-11-28");
    await fs.writeFile(path.join(dir, "2026-11-28.jsonl"), JSON.stringify({ at: now.toISOString(), role: "user", text: "今天有点累" }) + "\n");
    assert.equal(await hasSpoken(dir, now), true);
    assert.equal(await hasSpoken(dir, new Date("2026-11-27T23:59:00Z")), false, "a file after the UTC day still doesn't count");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

async function fakeHost(dir: string, failBootstrap = false) {
  const h = launchdHost({ SP_DATA_DIR: path.join(dir, "data"), GOHAN_FAKE_LAUNCHD: dir });
  if (h.mode !== "fake") throw new Error("fake expected");
  if (!failBootstrap) return h;
  const inner = h.run;
  return { ...h, run: async (cmd: string, args: string[]) => (cmd.endsWith("launchctl") && args[0] === "bootstrap" ? { code: 5, out: "Bootstrap failed: 5: Input/output error" } : inner(cmd, args)) };
}

test("47 review S2-2: a failed bootstrap leaves no plist and nothing that looks on (page and setup)", async () => {
  const dir = await tmp();
  try {
    const { repo } = await fakeRepo(dir);
    const h = await fakeHost(dir, true);
    const dataDir = path.join(dir, "data");
    await fs.mkdir(path.join(dataDir, "nightly"), { recursive: true });
    await fs.writeFile(new NightlyPaths(dataDir).config(), JSON.stringify({ enabled: false }));
    await assert.rejects(setNightly(true, h, repo, dataDir), /bootstrap failed/);
    assert.equal(existsSync(plistPath(LABEL, h.agentsDir)), false, "the plist is removed");
    assert.equal(await nightlyOn(h), false);
    assert.equal((await readConfig(new NightlyPaths(dataDir))).enabled, false, "the config isn't switched on either");
    // a plist that is there but not loaded (left by something else) is not on either
    await fs.mkdir(h.agentsDir, { recursive: true });
    await fs.writeFile(plistPath(LABEL, h.agentsDir), "<plist/>");
    assert.equal(await nightlyOn(h), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 review S1-1: on/off writes the config the page and the terminal both read", async () => {
  const dir = await tmp();
  try {
    const { repo } = await fakeRepo(dir);
    const h = await fakeHost(dir);
    const dataDir = path.join(dir, "data");
    const np = new NightlyPaths(dataDir);
    await fs.mkdir(path.dirname(np.config()), { recursive: true });
    await fs.writeFile(np.config(), JSON.stringify({ enabled: false, pausedUntil: "2026-11-27", weeklyPatterns: false }));
    await setNightly(true, h, repo, dataDir);
    let cfg = await readConfig(np);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.pausedUntil, undefined, "on clears 今晚先别写");
    assert.equal(cfg.weeklyPatterns, false, "other settings kept");
    await setNightly(false, h, repo, dataDir);
    cfg = await readConfig(np);
    assert.equal(cfg.enabled, false);
    assert.equal(await nightlyOn(h), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 review S3-8: a data copy installs nothing — the CLI and the server both refuse", () => {
  assert.equal(refusal(launchdHost({ SP_DATA_DIR: "/tmp/x" })), COPY_REFUSAL);
  assert.equal(refusal(launchdHost({})), null);
});

test("47 review S3-11: autostart already on but the desktop icon gone → the icon is made again, files only", async () => {
  const dir = await tmp();
  try {
    const { repo } = await fakeRepo(dir);
    const h = await fakeHost(dir);
    const dataDir = path.join(dir, "data");
    await setAutostart(true, h, repo, dataDir, 4999);
    const icon = path.join(h.desktopDir, OPENER_NAME);
    await fs.rm(icon, { recursive: true });
    const before = (await fs.readFile(path.join(h.dir, "calls.jsonl"), "utf8")).trim().split("\n").length;
    await setAutostart(true, h, repo, dataDir, 4999);
    assert.ok(existsSync(icon), "icon back");
    assert.equal(autostartOn(h), true);
    const after = (await fs.readFile(path.join(h.dir, "calls.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l)).slice(before);
    assert.deepEqual(after.map((c) => c.cmd), ["/usr/bin/osacompile"], "only the icon, never launchctl");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 review S2-3: just switched on, no run yet → 需要处理 has no 'no run in two days'; an old job without runs still does", async () => {
  const dir = await tmp();
  try {
    const np = new NightlyPaths(dir);
    await fs.mkdir(path.dirname(np.config()), { recursive: true });
    await fs.writeFile(np.config(), JSON.stringify({ enabled: true }));
    const t = Date.parse("2026-11-27T12:00:00Z");
    const sched = (installedAt: number | null) => async () => ({ installed: true, installedAt, plist: "/x", loaded: true, nodeExists: true, tsxExists: true, lastExit: "(never exited)", runs: "0", next: "" });
    const nightly = async (installedAt: number | null) => {
      const hc = buildHealth({ dataDir: dir, grant: () => null, notion: () => null, agentSaveError: () => null, recoveries: async () => [], schedule: sched(installedAt), now: () => t, agentsEnabled: false });
      await hc.refresh(true, ["nightly"]);
      return hc.snapshot().checks.find((c) => c.id === "nightly")!;
    };
    const fresh = await nightly(t - 3600_000);
    assert.equal(fresh.ok, true, fresh.line);
    const old = await nightly(t - 5 * 86400_000);
    assert.equal(old.ok, false);
    assert.match(old.line, /没有最近两天的运行记录/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

const callsOf = async (dir: string) => (await fs.readFile(path.join(dir, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; args: string[] });

test("47 re-review S1 (1)(2): already on — a moved folder is rewritten and reloaded; an identical plist is left alone", async () => {
  const dir = await tmp();
  try {
    const a = await fakeRepo(path.join(dir, "A")), b = await fakeRepo(path.join(dir, "B"));
    const h = await fakeHost(dir);
    const dataDir = path.join(dir, "data");
    await setNightly(true, h, a.repo, dataDir); // installed from the dev folder…
    const file = plistPath(LABEL, h.agentsDir);
    assert.match(await fs.readFile(file, "utf8"), new RegExp(`<key>WorkingDirectory</key><string>${a.repo}</string>`));
    let n0 = (await callsOf(h.dir)).length;
    await setNightly(true, h, b.repo, dataDir); // …then `npm run nightly -- --install` from the run folder (deploy-run.sh)
    assert.match(await fs.readFile(file, "utf8"), new RegExp(`<key>WorkingDirectory</key><string>${b.repo}</string>`), "(1) repointed");
    assert.deepEqual((await callsOf(h.dir)).slice(n0).filter((c) => c.args[0] !== "print").map((c) => c.args[0] ?? c.cmd), ["-lint", "bootout", "bootstrap"], "(1) reloaded");
    assert.equal(await nightlyOn(h), true);
    n0 = (await callsOf(h.dir)).length;
    await setNightly(true, h, b.repo, dataDir); // same again: identical
    const again = (await callsOf(h.dir)).slice(n0);
    assert.deepEqual(again.filter((c) => c.args[0] === "bootout" || c.args[0] === "bootstrap" || c.cmd.endsWith("plutil")), [], "(2) no bootout / bootstrap / rewrite");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 re-review S1 (3): already on with 今晚先别写 — --install / the switch keep pausedUntil; off → on clears it", async () => {
  const dir = await tmp();
  try {
    const { repo } = await fakeRepo(dir);
    const h = await fakeHost(dir);
    const dataDir = path.join(dir, "data");
    const np = new NightlyPaths(dataDir);
    await setNightly(true, h, repo, dataDir);
    await fs.writeFile(np.config(), JSON.stringify({ ...(await readConfig(np)), pausedUntil: "2026-11-27" }));
    await setNightly(true, h, repo, dataDir);
    assert.equal((await readConfig(np)).pausedUntil, "2026-11-27", "(3) kept while already on");
    await setNightly(false, h, repo, dataDir);
    await setNightly(true, h, repo, dataDir);
    assert.equal((await readConfig(np)).pausedUntil, undefined, "off → on clears it");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("47 re-review: /api/nightly has no 'off' any more — unknown → null (400, nothing written)", () => {
  const cfg = { enabled: true, pausedUntil: "2026-11-27" };
  assert.equal(nightlyAction(cfg, "off", "2026-11-27"), null);
  assert.equal(nightlyAction(cfg, "install", "2026-11-27"), null);
  // 61 step 4 3a: skip_tonight also records the day in skippedDays; resume takes both back (today only)
  assert.deepEqual(nightlyAction({ enabled: true }, "skip_tonight", "2026-11-27"), { enabled: true, pausedUntil: "2026-11-27", skippedDays: ["2026-11-27"] });
  assert.deepEqual(nightlyAction(cfg, "resume", "2026-11-27"), { enabled: true, pausedUntil: undefined, skippedDays: [] });
});
