import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PresenceLog, readPresence, TICK_MS } from "../src/core/activityPresence";
import { deleteActivity, gohanShare, setControl, today, type DaySummary } from "../src/core/activity";
const { inUse, IDLE_MS, TICK_MS: CLIENT_TICK }: any = await import("../src/web/" + "presence.js");

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "presence-"));
  let now = new Date("2026-11-10T10:00:00").getTime();
  await setControl(dir, "on", "cli");
  const log = new PresenceLog(dir, () => now);
  return { dir, log, day: today(now), advance: (ms: number) => { now += ms; }, at: () => now };
}

test("presence adds wall-clock time, split into visible and focused", async () => {
  const e = await setup();
  await e.log.tick(true); // the first tick only starts the clock
  assert.equal(await readPresence(e.dir, e.day), null);
  e.advance(TICK_MS); await e.log.tick(true);
  e.advance(TICK_MS); await e.log.tick(false);
  assert.deepEqual(await readPresence(e.dir, e.day), { visibleSec: 30, focusedSec: 15 });
});

test("two open tabs don't double the time", async () => {
  const e = await setup();
  await e.log.tick(true);
  for (let i = 0; i < 4; i++) { e.advance(TICK_MS / 2); await e.log.tick(true); await e.log.tick(true); }
  assert.equal((await readPresence(e.dir, e.day))!.visibleSec, 30);
});

test("a hidden or sleeping stretch isn't counted, and counting resumes after it", async () => {
  const e = await setup();
  await e.log.tick(true);
  e.advance(TICK_MS); await e.log.tick(true);
  e.advance(8 * 3600_000); await e.log.tick(true);
  assert.equal((await readPresence(e.dir, e.day))!.visibleSec, 15);
  e.advance(TICK_MS); await e.log.tick(true);
  assert.equal((await readPresence(e.dir, e.day))!.visibleSec, 30);
});

test("pause and off stop recording, with nothing counted across them", async () => {
  const e = await setup();
  await e.log.tick(true);
  e.advance(TICK_MS); await e.log.tick(true);
  await setControl(e.dir, "off", "cli");
  e.advance(TICK_MS); await e.log.tick(true);
  assert.equal((await readPresence(e.dir, e.day))!.visibleSec, 15);
  await setControl(e.dir, "on", "cli");
  e.advance(TICK_MS); await e.log.tick(true); // restarts the clock: the off stretch stays uncounted
  assert.equal((await readPresence(e.dir, e.day))!.visibleSec, 15);
});

test("only totals are stored, deleting a day removes them, and a corrupt file reads as nothing", async () => {
  const e = await setup();
  await e.log.tick(true);
  e.advance(TICK_MS); await e.log.tick(true);
  const file = path.join(e.dir, "presence", `${e.day}.json`);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(file, "utf8"))).sort(), ["focusedSec", "visibleSec"]);
  assert.equal(((await fs.stat(file)).mode & 0o777), 0o600);
  await fs.writeFile(file, "{oops");
  assert.equal(await readPresence(e.dir, e.day), null);
  await deleteActivity(e.dir, e.day);
  await assert.rejects(fs.stat(file));
});

test("the page counts only while visible and recently used", () => {
  assert.equal(CLIENT_TICK, TICK_MS, "client and server agree on the tick");
  assert.equal(inUse({ visible: true, now: 1000, lastUse: 0 }), true);
  assert.equal(inUse({ visible: false, now: 1000, lastUse: 0 }), false);
  assert.equal(inUse({ visible: true, now: IDLE_MS, lastUse: 0 }), false, "left open and unattended");
});

test("the share prefers the page's record and leaves coding out", () => {
  const day = (date: string, recordedSeconds: number, buckets: DaySummary["buckets"]) => ({ date, recordedSeconds, buckets }) as DaySummary;
  const r = gohanShare([day("2026-11-05", 1000, { Jarvis: { seconds: 100, sessions: 1 }, 编程: { seconds: 500, sessions: 1 } }), day("2026-11-06", 1000, { 编程: { seconds: 200, sessions: 1 } })], { "2026-11-06": { visibleSec: 300 } });
  assert.deepEqual(r, { gohanSec: 400, nonCodingSec: 1300, pct: 31 });
  assert.equal(gohanShare([], {}).pct, null);
});

test("with no valid control file (helper never set up), nothing is recorded", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "presence-"));
  let now = new Date("2026-11-10T10:00:00").getTime();
  const log = new PresenceLog(dir, () => now);
  await log.tick(true); now += TICK_MS; await log.tick(true);
  assert.equal(await readPresence(dir, today(now)), null);
});

test("no code reads Chrome history any more", async () => {
  for (const f of ["src/activity.ts", "src/baseline.ts", "src/core/activity.ts"]) {
    const src = await fs.readFile(f, "utf8");
    assert.doesNotMatch(src, /chromeReader|node:sqlite|Application Support", "Google"/, f);
  }
});
