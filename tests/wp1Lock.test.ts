import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { withFileLock } from "../src/core/jsonFile";

// PLAN_IMPROVE §12.2 (1.5, F01) — the lock is exclusive inside one process too: FIFO for own callers, re-entry only for the
// holder's own async chain (and only while it holds), release waits for nested calls, safe stale takeover.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = async () => { const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1l-")); return { d, lock: path.join(d, ".lock"), file: path.join(d, "n.json") }; };
const bump = async (file: string) => { const n = JSON.parse(await fs.readFile(file, "utf8").catch(() => "0")); await sleep(5); await fs.writeFile(file, JSON.stringify(n + 1)); };

test("10 staggered writers in ONE process keep 10/10 (read → await → write inside the lock)", async () => {
  const t = await tmp();
  await Promise.all(Array.from({ length: 10 }, (_, i) => sleep(i).then(() => withFileLock(t.lock, () => bump(t.file)))));
  assert.equal(JSON.parse(await fs.readFile(t.file, "utf8")), 10);
});

test("a nested call by the holder enters (no deadlock); depth works", async () => {
  const t = await tmp();
  const r = await withFileLock(t.lock, async () => withFileLock(t.lock, async () => withFileLock(t.lock, async () => "deep")));
  assert.equal(r, "deep");
  await assert.rejects(fs.access(t.lock), "lock file removed after the outermost release");
});

test("a fire-and-forget nested call: the release waits for it before the next holder enters", async () => {
  const t = await tmp();
  const order: string[] = [];
  const a = withFileLock(t.lock, async () => {
    void withFileLock(t.lock, async () => { await sleep(40); order.push("nested-done"); });
    order.push("outer-returns");
  });
  await sleep(1);
  const b = withFileLock(t.lock, async () => { order.push("next-enters"); });
  await Promise.all([a, b]);
  await sleep(50);
  assert.deepEqual(order, ["outer-returns", "nested-done", "next-enters"]);
});

test("a leaked continuation of a released holder can't bypass the next holder", async () => {
  const t = await tmp();
  let later: (() => Promise<void>) | null = null;
  const log: string[] = [];
  await withFileLock(t.lock, async () => { later = () => withFileLock(t.lock, async () => { log.push("leaked"); }); });
  const holder = withFileLock(t.lock, async () => { log.push("B-in"); await sleep(40); log.push("B-out"); });
  await sleep(5);
  await Promise.all([later!(), holder]);
  assert.deepEqual(log, ["B-in", "B-out", "leaked"]);
});

test("work scheduled by the holder (a timer inside fn) still counts as the holder — no deadlock", async () => {
  const t = await tmp();
  const r = await withFileLock(t.lock, async () => new Promise<string>((res) => setTimeout(() => void withFileLock(t.lock, async () => "timer").then(res), 5)));
  assert.equal(r, "timer");
});

test("an in-process waiter that times out doesn't let the next waiter in early", async () => {
  const t = await tmp();
  const log: string[] = [];
  const a = withFileLock(t.lock, async () => { log.push("A-in"); await sleep(120); log.push("A-out"); });
  await sleep(2);
  const b = withFileLock(t.lock, async () => { log.push("B-in"); }, 30).catch((e) => log.push("B-" + e.constructor.name));
  await sleep(2);
  const c = withFileLock(t.lock, async () => { log.push("C-in"); }, 1000);
  await Promise.all([a, b, c]);
  assert.deepEqual(log, ["A-in", "B-LockBusy", "A-out", "C-in"]);
});

test("three processes taking over one dead owner: exactly one holder at a time", async () => {
  const t = await tmp();
  await fs.writeFile(t.lock, JSON.stringify({ pid: 999999, at: new Date(0).toISOString() })); // a dead owner
  const log = path.join(t.d, "log.jsonl");
  const script = `
    import { withFileLock } from ${JSON.stringify(path.resolve("src/core/jsonFile.ts"))};
    import { appendFileSync } from "node:fs";
    await withFileLock(${JSON.stringify(t.lock)}, async () => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ e: "in", t: Date.now(), pid: process.pid }) + "\\n");
      await new Promise((r) => setTimeout(r, 80));
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ e: "out", t: Date.now(), pid: process.pid }) + "\\n");
    });`;
  const run = () => new Promise<number>((r) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", (c) => r(c ?? 1)));
  assert.deepEqual(await Promise.all([run(), run(), run()]), [0, 0, 0]);
  const ev = (await fs.readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(ev.length, 6);
  for (let i = 0; i < ev.length; i += 2) { assert.equal(ev[i].e, "in"); assert.equal(ev[i + 1].e, "out"); assert.equal(ev[i].pid, ev[i + 1].pid, "no interleaving"); }
});
