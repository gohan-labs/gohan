import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { activityBinary, ensureActivityBuilt, helperSourceHash } from "../src/core/activityHelper";

// RFC-007 P1: the Swift helper's scripted day (--selftest: fake clock, fake apps, the real engine)
// must match the reviewed golden output byte for byte. Silent: no UI, no real app is activated.

const run = promisify(execFile);
const FIXTURE = path.join(import.meta.dirname, "fixtures", "activity-selftest");
const hasSwift = existsSync("/usr/bin/swiftc");

async function built() {
  // cached per source hash so `npm test` compiles only when main.swift changes
  const bin = path.join(os.tmpdir(), `sp-activity-${(await helperSourceHash()).slice(0, 12)}`);
  await ensureActivityBuilt(bin);
  return activityBinary(bin);
}
async function selftest(dir: string) {
  return run(await built(), ["--dir", dir, "--selftest"], { env: { ...process.env, TZ: "Asia/Shanghai" } });
}

test("helper selftest = golden JSONL (pause, off, invalid control, idle, lock, midnight carry, delete, retention)", { skip: !hasSwift }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "act-"));
  await selftest(dir);
  const files = (await fs.readdir(path.join(dir, "raw"))).sort();
  assert.deepEqual(files, (await fs.readdir(FIXTURE)).sort()); // retention removed the 30+ day file
  for (const f of files) {
    assert.equal(await fs.readFile(path.join(dir, "raw", f), "utf8"), await fs.readFile(path.join(FIXTURE, f), "utf8"), f);
  }
});

test("helper files are private: folders 0700 (tightened if looser), files 0600", { skip: !hasSwift }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "act-"));
  await fs.chmod(dir, 0o755);
  await selftest(dir);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(dir, "raw"))).mode & 0o777, 0o700);
  for (const f of await fs.readdir(path.join(dir, "raw"))) assert.equal((await fs.stat(path.join(dir, "raw", f))).mode & 0o777, 0o600, f);
});

test("helper refuses a symlinked or relative folder and writes nothing", { skip: !hasSwift }, async () => {
  const real = await fs.mkdtemp(path.join(os.tmpdir(), "act-"));
  const link = real + "-link";
  await fs.symlink(real, link);
  await assert.rejects(run(await built(), ["--dir", link, "--selftest"]), /symlink/);
  await assert.rejects(run(await built(), ["--dir", "relative/dir", "--selftest"]), /absolute/);
  assert.deepEqual(await fs.readdir(real), []);
  const rawLink = await fs.mkdtemp(path.join(os.tmpdir(), "act-"));
  await fs.symlink(real, path.join(rawLink, "raw"));
  await assert.rejects(run(await built(), ["--dir", rawLink, "--selftest"]), /symlink/);
  assert.deepEqual(await fs.readdir(real), []);
});
