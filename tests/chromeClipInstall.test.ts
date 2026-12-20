import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClipInstallRefused, clipInstallDir, clipInstalled, clipNeedsReload, installChromeClip, newerVersion, readClipExt, singleClipInstall, tildePath, validPort } from "../src/core/chromeClipInstall";
import { projectRoot } from "../src/core/env";

// docs/gohan/21 §22, §22.1: installing the Chrome extension from the 设置 page (and the CLI). Temp dirs only — the real
// ~/Library/Application Support/Jarvis/chrome-clip is never touched (every dest below is inside a temp dir).
async function temp(t: any) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-clipinst-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  return d;
}
const SRC = path.join(projectRoot(), "tools", "chrome-clip");
const portOf = async (dir: string) => (await fs.readFile(path.join(dir, "popup.js"), "utf8")).match(/127\.0\.0\.1:(\d+)/)?.[1];

test("the folder is decided by the server: a data copy keeps it in its data dir; otherwise the given home's Library", () => {
  assert.equal(clipInstallDir({ dataDir: "/d", dataCopy: true, home: "/h" }), "/d/chrome-clip");
  assert.equal(clipInstallDir({ dataDir: "/d", dataCopy: false, home: "/h" }), "/h/Library/Application Support/Jarvis/chrome-clip");
});

test("install: the server's port goes into popup.js; the identity record is 0600 and names the folder; installed = record + file", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  const ext = await installChromeClip({ dataDir: d, dest, port: 4555 });
  assert.equal(await portOf(dest), "4555");
  assert.equal(ext.dir, dest);
  assert.equal((await fs.stat(path.join(d, "web", "clip-ext.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await clipInstalled(d, dest), ext);
  assert.equal(await clipInstalled(d, path.join(d, "elsewhere")), null, "the record must name THIS folder");
  await fs.rm(dest, { recursive: true });
  assert.equal(await clipInstalled(d, dest), null, "deleted in Finder: not installed any more");
  const again = await installChromeClip({ dataDir: d, dest, port: 4555 });
  assert.equal(again.id, ext.id, "re-preparing keeps the same identity");
});

test("S1-1: a copy made by another Gohan (another key) is left alone unless forced", async (t) => {
  const a = await temp(t), b = await temp(t), dest = path.join(a, "shared");
  const first = await installChromeClip({ dataDir: a, dest, port: 4321 });
  const before = await fs.readFile(path.join(dest, "manifest.json"), "utf8");
  await assert.rejects(installChromeClip({ dataDir: b, dest, port: 4321 }), (e: any) => e instanceof ClipInstallRefused && e.code === "other-key");
  assert.equal(await fs.readFile(path.join(dest, "manifest.json"), "utf8"), before, "the other copy is untouched");
  assert.equal(await readClipExt(b), null, "nothing recorded for the refused one");
  await assert.rejects(fs.access(path.join(b, "web", "clip-ext-key.json")), "21 §22.2 S2-A: no key made for a refused install");
  const forced = await installChromeClip({ dataDir: b, dest, port: 4321, force: true });
  assert.notEqual(forced.id, first.id);
});

test("S1-1: a copy pointing at another port is left alone unless forced", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  await installChromeClip({ dataDir: d, dest, port: 4321 });
  await assert.rejects(installChromeClip({ dataDir: d, dest, port: 4399 }), (e: any) => e instanceof ClipInstallRefused && e.code === "other-port");
  assert.equal(await portOf(dest), "4321");
  await installChromeClip({ dataDir: d, dest, port: 4399, force: true });
  assert.equal(await portOf(dest), "4399");
});

test("S2-1: the key file gone while the identity is on record — refused, no new key, nothing written", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  const ext = await installChromeClip({ dataDir: d, dest });
  await fs.rm(path.join(d, "web", "clip-ext-key.json"));
  await fs.rm(dest, { recursive: true });
  await assert.rejects(installChromeClip({ dataDir: d, dest }), (e: any) => e instanceof ClipInstallRefused && e.code === "identity");
  await assert.rejects(fs.access(path.join(d, "web", "clip-ext-key.json")), "no replacement key");
  await assert.rejects(fs.access(dest), "nothing written");
  assert.equal((await readClipExt(d))!.id, ext.id);
});

test("S2-6: a damaged identity record is refused — the folder isn't created and the bytes stay", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  await fs.mkdir(path.join(d, "web"), { recursive: true });
  await fs.writeFile(path.join(d, "web", "clip-ext.json"), '{"id":3}');
  await assert.rejects(installChromeClip({ dataDir: d, dest }));
  await assert.rejects(fs.access(dest), "the folder must not be created");
  assert.equal(await fs.readFile(path.join(d, "web", "clip-ext.json"), "utf8"), '{"id":3}');
});

test("S3-1: never through a link — the folder or a file in it", async (t) => {
  const d = await temp(t), real = path.join(d, "real"), dest = path.join(d, "ext");
  await fs.mkdir(real);
  await fs.symlink(real, dest);
  await assert.rejects(installChromeClip({ dataDir: d, dest }), (e: any) => e instanceof ClipInstallRefused && e.code === "symlink");
  assert.deepEqual(await fs.readdir(real), [], "nothing written where the link points");
  await assert.rejects(fs.access(path.join(d, "web", "clip-ext-key.json")), "21 §22.2 S2-A: no key made for a refused install");
  const dest2 = path.join(d, "ext2"), target = path.join(d, "victim.js");
  await fs.mkdir(dest2);
  await fs.writeFile(target, "keep");
  await fs.symlink(target, path.join(dest2, "popup.js"));
  await assert.rejects(installChromeClip({ dataDir: d, dest: dest2 }), (e: any) => e instanceof ClipInstallRefused && e.code === "symlink");
  assert.equal(await fs.readFile(target, "utf8"), "keep");
});

test("S3-2: the port line missing from the source popup.js — refused, nothing written", async (t) => {
  const d = await temp(t), src = path.join(d, "src"), dest = path.join(d, "ext");
  await fs.mkdir(src);
  for (const f of ["manifest.json", "popup.html"]) await fs.copyFile(path.join(SRC, f), path.join(src, f));
  await fs.writeFile(path.join(src, "popup.js"), 'const SERVER = "http://localhost:4321";');
  await assert.rejects(installChromeClip({ dataDir: d, dest, src }), /服务器地址/);
  await assert.rejects(fs.access(dest));
});

test("S3-4: only a newer version counts as an update (never a downgrade)", () => {
  assert.equal(newerVersion("1.0.10", "1.0.2"), true);
  assert.equal(newerVersion("1.0.2", "1.0.2"), false);
  assert.equal(newerVersion("1.0.1", "1.0.2"), false);
  assert.equal(newerVersion("1.1", "1.0.9"), true);
  assert.equal(newerVersion("x", "1.0"), false);
});

test("S3-9: one install at a time — a second while the first runs is turned away", async () => {
  let release!: () => void;
  let runs = 0;
  const once = singleClipInstall(async () => { runs++; await new Promise<void>((r) => { release = r; }); return "done"; });
  const first = once();
  const second = await Promise.race([once(), new Promise((r) => setTimeout(() => r("started a second install"), 50))]);
  release(); // let a second install (if one started) finish too, so a failure here never hangs the test
  assert.equal(second, "busy");
  assert.equal(await first, "done");
  assert.equal(runs, 1);
  assert.equal(await Promise.race([once(), new Promise((r) => setTimeout(() => r("pending"), 50))]), "pending", "free again afterwards");
  release();
});

test("CLI: --force only after typing yes in a terminal — piped input is refused, nothing changes; a refusal names --force", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const d = await temp(t), home = path.join(d, "home"), data = path.join(d, "data");
  await fs.mkdir(home); await fs.mkdir(data);
  const run = (args: string[], input: string) => spawnSync(process.execPath, ["--import", "tsx", path.join(projectRoot(), "src", "chromeClip.ts"), ...args],
    { cwd: projectRoot(), input, encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: home, SP_DATA_DIR: data, PORT: "4321" } });
  const first = run([], "");
  assert.equal(first.status, 0, first.stderr);
  const dest = path.join(data, "chrome-clip");
  assert.ok((await fs.readFile(path.join(dest, "popup.js"), "utf8")).includes("127.0.0.1:4321"));
  const other = spawnSync(process.execPath, ["--import", "tsx", path.join(projectRoot(), "src", "chromeClip.ts")],
    { cwd: projectRoot(), input: "", encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: home, SP_DATA_DIR: data, PORT: "4399" } });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /另一个端口[\s\S]*--force/);
  const piped = run(["--force"], "yes\n");
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /不接受管道输入/);
  assert.ok((await fs.readFile(path.join(dest, "popup.js"), "utf8")).includes("127.0.0.1:4321"), "unchanged");
  await assert.rejects(fs.access(path.join(home, "Library")), "the temp HOME's Library is never written");
});

test("21 §22.2 S2-B: a key that doesn't match the identity on record — refused, nothing written", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  const ext = await installChromeClip({ dataDir: d, dest });
  await fs.rm(dest, { recursive: true });
  const other = "a".repeat(32);
  await fs.writeFile(path.join(d, "web", "clip-ext.json"), JSON.stringify({ ...ext, id: other }));
  await assert.rejects(installChromeClip({ dataDir: d, dest }), (e: any) => e instanceof ClipInstallRefused && e.code === "identity");
  await assert.rejects(fs.access(dest), "nothing written");
  assert.equal((await readClipExt(d))!.id, other, "the record is left as it was");
});

test("21 §22.2: an unreadable manifest, or one copied by hand (no key), is left alone — in Chinese, nothing written", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  await fs.mkdir(dest);
  await fs.writeFile(path.join(dest, "manifest.json"), "{not json");
  await assert.rejects(installChromeClip({ dataDir: d, dest }), (e: any) => e instanceof ClipInstallRefused && /读不懂/.test(e.message));
  await fs.writeFile(path.join(dest, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "copied by hand", version: "1.0.0" }));
  await assert.rejects(installChromeClip({ dataDir: d, dest }), (e: any) => e instanceof ClipInstallRefused && e.code === "other-key");
  await assert.rejects(fs.access(path.join(d, "web", "clip-ext-key.json")), "no key made");
  assert.match(await fs.readFile(path.join(dest, "manifest.json"), "utf8"), /copied by hand/);
});

test("21 §22.2 S3-4: a write that fails leaves no temporary file and says so", async (t) => {
  const d = await temp(t), dest = path.join(d, "ext");
  await fs.mkdir(path.join(dest, "popup.html"), { recursive: true }); // a folder where a file goes: the rename fails
  await assert.rejects(installChromeClip({ dataDir: d, dest }), /没有写完（popup\.html/);
  assert.deepEqual((await fs.readdir(dest)).filter((f) => f.endsWith(".tmp")), []);
});

test("~/ paths, the port check and the reload hint", () => {
  assert.equal(tildePath("/Users/x/Library/a", "/Users/x"), "~/Library/a");
  assert.equal(tildePath("/Users/xy/a", "/Users/x"), "/Users/xy/a", "only under the home folder itself");
  assert.equal(tildePath("/tmp/data/chrome-clip", "/Users/x"), "/tmp/data/chrome-clip");
  for (const [v, want] of [[4321, 4321], ["4399", 4399], ["abc", null], ["", null], [0, null], [70000, null], ["43.5", null]] as const) assert.equal(validPort(v), want, String(v));
  assert.equal(clipNeedsReload("1.0.3", "1.0.2"), true, "an older extension should reload");
  assert.equal(clipNeedsReload("1.0.2", "1.0.3"), false, "a newer extension is never told to go back");
  assert.equal(clipNeedsReload("1.0.2", ""), false);
});

test("21 §22.2 S2-B: the server's install route goes through the one-at-a-time wrapper (wiring, read from the source)", async () => {
  const src = await fs.readFile(path.join(projectRoot(), "src", "server", "index.ts"), "utf8");
  assert.match(src, /const clipInstallOnce = singleClipInstall\(\(\) => installChromeClip\(/);
  assert.equal(src.match(/installChromeClip\(/g)?.length, 1, "installChromeClip is called only inside the wrapper");
  const route = src.slice(src.indexOf('case "POST /api/clips/install"'), src.indexOf('case "POST /api/clips/reveal"'));
  assert.match(route, /await clipInstallOnce\(\)/);
  assert.match(route, /r === "busy"[^\n]*409/);
  // 顺带改 (21 §22): /api/clip tells only an OLDER extension to reload
  assert.match(src, /const update = !!clipExt && clipNeedsReload\(clipExt\.version, String\(body\.version \?\? ""\)\);/);
});
