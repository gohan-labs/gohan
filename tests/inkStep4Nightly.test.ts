import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NightlyPaths, SKIPPED_DAYS_BROKEN, carriedSkips, excludedDays, excludedDaysOf, isPaused, nightDates, nightStateFile, plainRunDone, processDay,
  readConfig, readJsonStrict, runNight, unskipDay, writeJsonAtomic, type NightState, type NightlyConfig, type RunRecord,
} from "../src/core/nightly";
import { nightlyAction, setNightly } from "../src/core/launchdSwitches";
import { launchdHost } from "../src/core/launchdHost";
import { LABEL, plistPath } from "../src/core/schedule";
import { addDays, type DayTraces, type Trace, type TraceSource } from "../src/core/traces";
import { createDaySendable } from "../src/core/daySendable";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";
import { runWeek } from "../src/core/weeklyRun";
import { defaultSeedOptions, seedWiki } from "../src/core/wikiSeed";
import type { ParseCall } from "../src/core/dailyReview";

// docs/gohan/61-ink-step4-brief §3, B1 (the nightly core): 第一晚 (enabledOn and the lower bound on every plain run),
// 3a 「今晚先别写」 (skippedDays / excludedDays checked in the core, nightDates, search, weekly patterns, the seed; the
// skip / resume / --unskip writes) and lastPlainRun. Fictional data in temp folders only; a fake launchd (GOHAN_FAKE_LAUNCHD
// gates, never ~/Library/LaunchAgents); the CLI tests run the REAL `src/nightly.ts` in its own process with a temp HOME and
// data folder, no keys, agents / Google / mail off, and a test-only clock (tests/e2e/fixed_now.mjs). No model, no network.
// PROVES: which days a plain run reads in the four first-night cases, over two nights where it matters; that a day the
// author excluded is not read or reviewed by any entry point (plain, --date, --backfill, --force, a direct core call) and
// gives nothing to search (also when the config can't be read), to the weekly patterns or to the seed; that resume only
// takes back today; --unskip; that a plain run records lastPlainRun without dropping other state.
// DOES NOT PROVE: the pages' wording or /api/nightly (B2), launchd really waking the Mac after 23:00, a real Keychain or model.

const E = "2026-12-01"; // the day the switch is turned on
const tmpDirs: string[] = [];
after(async () => { for (const d of tmpDirs) await fs.rm(d, { recursive: true, force: true }); });
const tmp = async (tag = "ink4-") => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), tag))); tmpDirs.push(d); return d; };

/** a fake source: each day's traces, and which days it was asked for */
function source(byDay: Record<string, Trace[]>) {
  const asked: string[] = [];
  const s: TraceSource = { name: "fake", collect: async (day) => { asked.push(day); return { traces: byDay[day] ?? [], truncated: 0, errors: [] }; } };
  return { asked, src: { sources: [s], granted: new Set<string>() } };
}
const commit = (day: string, n: number, text = `commit ${n}: work on ${day}`): Trace => ({ id: `git:fic:${day}:${n}`, source: "git", at: `${day}T15:00:00Z`, text, untrusted: false });

/** what a plain run does with its days (src/nightly.ts main, without the CLI's printing): paused → nothing; else every
 * date of nightDates through processDay */
async function plainNight(p: NightlyPaths, now: string, src: ReturnType<typeof source>["src"]) {
  const cfg = await readConfig(p);
  if (isPaused(cfg, now)) return { dates: [] as string[], paused: true };
  const dates = await nightDates(p, now, cfg);
  for (const d of dates) await processDay(p, d, src);
  return { dates, paused: false };
}

async function fakeRepo(root: string) {
  const repo = path.join(root, "app");
  for (const f of ["node_modules/tsx/dist/cli.mjs", "src/server/index.ts", "src/nightly.ts", "bin/node"]) {
    await fs.mkdir(path.dirname(path.join(repo, f)), { recursive: true });
    await fs.writeFile(path.join(repo, f), "");
  }
  return repo;
}
async function switchWorld() {
  const dir = await tmp("ink4-switch-");
  const data = path.join(dir, "data");
  const h = launchdHost({ SP_DATA_DIR: data, GOHAN_FAKE_LAUNCHD: dir });
  assert.equal(h.mode, "fake");
  return { dir, data, h, repo: await fakeRepo(dir), p: new NightlyPaths(data) };
}
const skippedRun = (day: string): RunRecord => ({ date: day, runId: "r", status: "skipped", reason: "no activity", fingerprint: "", counts: {}, truncated: 0, errors: [], at: `${day}T23:00:00Z` });

// =============== 第一晚: enabledOn ===============

test("第一晚 · normal: switched on during the day, 23:00 run → that day only (as B15)", async () => {
  const w = await switchWorld();
  await setNightly(true, w.h, w.repo, w.data, E);
  assert.equal((await readConfig(w.p)).enabledOn, E);
  const s = source({ [addDays(E, -1)]: [commit(addDays(E, -1), 1)], [E]: [commit(E, 1)] });
  const r = await plainNight(w.p, E, s.src);
  assert.deepEqual(r.dates, [E]);
  assert.deepEqual(s.asked, [E]);
});

test("第一晚 · next-morning wake: the Mac slept through 23:00 — the run on E+1 writes the first day too", async () => {
  const w = await switchWorld();
  await setNightly(true, w.h, w.repo, w.data, E);
  // the author spoke on E; no run happened that night
  const s = source({ [E]: [commit(E, 1, "author said: 今天又被临时加需求，有点烦")] });
  const r = await plainNight(w.p, addDays(E, 1), s.src);
  const rec = await readJsonStrict<RunRecord>(w.p.run(E));
  assert.equal(rec?.status, "collected", "次晨唤醒写上第一天: E's evidence collected, ready for the review");
  assert.ok(existsSync(w.p.traces(E)));
  assert.deepEqual(r.dates, [E, addDays(E, 1)]);
});

test("第一晚 · first words after 23:00: E's 23:00 run finds nothing; the E+1 run still reads E", async () => {
  const w = await switchWorld();
  await setNightly(true, w.h, w.repo, w.data, E);
  const byDay: Record<string, Trace[]> = {};
  const s = source(byDay);
  await plainNight(w.p, E, s.src); // 23:00: nothing yet → no record at all
  assert.equal(existsSync(w.p.run(E)), false);
  byDay[E] = [commit(E, 1, "author said: 23:40 才说的第一句")];
  const r = await plainNight(w.p, addDays(E, 1), s.src);
  assert.deepEqual(r.dates, [E, addDays(E, 1)]);
  assert.equal((await readJsonStrict<RunRecord>(w.p.run(E)))?.status, "collected");
});

test("第一晚 · a commit the day before the switch (E−1) is not read — not on the first night, not on the second (S1-1)", async () => {
  const w = await switchWorld();
  await setNightly(true, w.h, w.repo, w.data, E);
  const before = addDays(E, -1);
  const s = source({ [before]: [commit(before, 1)], [E]: [commit(E, 1)], [addDays(E, 1)]: [commit(addDays(E, 1), 1)] });
  await plainNight(w.p, E, s.src);
  assert.ok(!s.asked.includes(before), "night 1: E−1 not read");
  assert.ok(existsSync(w.p.run(E)), "night 1 left a record — from now on the 7-day catch-up applies");
  const r2 = await plainNight(w.p, addDays(E, 1), s.src);
  assert.ok(!s.asked.includes(before), `E−1 第二晚不读 (asked: ${s.asked.join(",")})`);
  assert.equal(existsSync(w.p.run(before)), false, "E−1: no record");
  assert.equal(existsSync(w.p.traces(before)), false);
  assert.deepEqual(r2.dates, [E, addDays(E, 1)]);
});

test("第一晚 · switched on 20 days ago, nothing recorded since → at most 8 days, never before enabledOn (S1-3)", async () => {
  const w = await switchWorld();
  const on = addDays(E, -20);
  await setNightly(true, w.h, w.repo, w.data, on);
  const d = await nightDates(w.p, E);
  assert.equal(d.length, 8);
  assert.deepEqual([d[0], d.at(-1)], [addDays(E, -7), E]);
  // and switched on 3 days ago: only those 4 days
  await writeJsonAtomic(w.p.config(), { ...(await readConfig(w.p)), enabledOn: addDays(E, -3) });
  assert.deepEqual(await nightDates(w.p, E), [addDays(E, -3), addDays(E, -2), addDays(E, -1), E]);
});

test("第一晚 · no enabledOn (switched on before step 4): exactly as before — no record → today only; a record → 8 days", async () => {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(p.config(), { enabled: true, weeklyPatterns: false });
  assert.deepEqual(await nightDates(p, E), [E]);
  await writeJsonAtomic(p.run(addDays(E, -30)), skippedRun(addDays(E, -30)));
  const d = await nightDates(p, E);
  assert.equal(d.length, 8);
  assert.equal(d[0], addDays(E, -7));
});

test("第一晚 · when enabledOn is written (S1-2): weekly switch first then on → written; a deploy's --install of a running job → not; off → on → rewritten", async () => {
  const w = await switchWorld();
  // the 设置 page's weekly switch, before the nightly was ever on: the config already says enabled:true
  const before = await readConfig(w.p);
  await writeJsonAtomic(w.p.config(), nightlyAction(before, "weekly_off", addDays(E, -5))!);
  assert.equal((await readConfig(w.p)).enabled, true);
  await setNightly(true, w.h, w.repo, w.data, E);
  assert.equal((await readConfig(w.p)).enabledOn, E, "never ran → this is the first switch-on");
  assert.equal((await readConfig(w.p)).weeklyPatterns, false, "other settings kept");
  // it ran (a record), then the plist went missing — a deploy runs --install again: not a new first day
  await writeJsonAtomic(w.p.run(E), skippedRun(E));
  await fs.rm(plistPath(LABEL, w.h.mode === "fake" ? w.h.agentsDir : ""), { force: true });
  await setNightly(true, w.h, w.repo, w.data, addDays(E, 3));
  assert.equal((await readConfig(w.p)).enabledOn, E, "--install on a job that has been running keeps enabledOn");
  // already on: the switch again → nothing changes
  await setNightly(true, w.h, w.repo, w.data, addDays(E, 4));
  assert.equal((await readConfig(w.p)).enabledOn, E);
  // off → on: a new first day
  await setNightly(false, w.h, w.repo, w.data, addDays(E, 5));
  await setNightly(true, w.h, w.repo, w.data, addDays(E, 6));
  assert.equal((await readConfig(w.p)).enabledOn, addDays(E, 6));
});

// =============== 3a: 今晚先别写 → that day is never written ===============

test("3a · skip / resume: skip sets pausedUntil AND skippedDays; resume takes back today only; --unskip any day", async () => {
  const T = E, Y = addDays(E, -2);
  let cfg: NightlyConfig = { enabled: true, skippedDays: [Y] };
  cfg = nightlyAction(cfg, "skip_tonight", T)!;
  assert.deepEqual([cfg.pausedUntil, cfg.skippedDays], [T, [Y, T]]);
  assert.deepEqual([...excludedDaysOf(cfg)].sort(), [Y, T]);
  cfg = nightlyAction(cfg, "skip_tonight", T)!; // twice: no duplicate
  assert.deepEqual(cfg.skippedDays, [Y, T]);
  cfg = nightlyAction(cfg, "resume", T)!;
  assert.equal(cfg.pausedUntil, undefined);
  assert.deepEqual(cfg.skippedDays, [Y], "resume 只撤今天");
  // a pause set before step 4 (no skippedDays): still excluded, and not lost when today's button is pressed
  const legacy: NightlyConfig = { enabled: true, pausedUntil: Y };
  assert.deepEqual([...excludedDaysOf(legacy)], [Y], "上线前当天的 pausedUntil 也被排除");
  assert.deepEqual(nightlyAction(legacy, "skip_tonight", T)!.skippedDays, [Y, T]);
  assert.deepEqual(nightlyAction(legacy, "resume", T)!.skippedDays, [Y], "resume on another day does not take back Y");
  assert.deepEqual(carriedSkips({ enabled: true, pausedUntil: T, skippedDays: [T] }), [T]);
  // --unskip
  assert.deepEqual(unskipDay({ enabled: true, skippedDays: [Y, T], pausedUntil: T }, Y), { enabled: true, skippedDays: [T], pausedUntil: T });
  assert.deepEqual(unskipDay({ enabled: true, skippedDays: [T], pausedUntil: T }, T), { enabled: true, skippedDays: [], pausedUntil: undefined });
  assert.deepEqual(unskipDay(legacy, Y), { enabled: true, skippedDays: [], pausedUntil: undefined });
  assert.equal(unskipDay({ enabled: true }, Y), null);
  // pausedUntil keeps its meaning: tonight stops, tomorrow runs
  assert.equal(isPaused({ enabled: true, pausedUntil: T, skippedDays: [T] }, T), true);
  assert.equal(isPaused({ enabled: true, pausedUntil: T, skippedDays: [T] }, addDays(T, 1)), false);
});

test("3a · the excluded day is left out of later plain runs (new install and with records), over two nights", async () => {
  for (const withRecords of [false, true]) {
    const w = await switchWorld();
    await setNightly(true, w.h, w.repo, w.data, addDays(E, withRecords ? -3 : 0));
    if (withRecords) await writeJsonAtomic(w.p.run(addDays(E, -3)), skippedRun(addDays(E, -3)));
    const s = source({ [E]: [commit(E, 1, "author said: 别写这句")], [addDays(E, 1)]: [commit(addDays(E, 1), 1)] });
    await writeJsonAtomic(w.p.config(), nightlyAction(await readConfig(w.p), "skip_tonight", E)!);
    assert.equal((await plainNight(w.p, E, s.src)).paused, true, "tonight: paused");
    const r = await plainNight(w.p, addDays(E, 1), s.src);
    assert.ok(!r.dates.includes(E), `night 2 dates ${r.dates.join(",")}`);
    assert.ok(!s.asked.includes(E));
    assert.equal(existsSync(w.p.traces(E)), false, `${withRecords ? "with records" : "new install"}: E never written`);
    assert.ok(existsSync(w.p.run(addDays(E, 1))), "E+1 is written as usual");
  }
});

test("3a · the core checks before EVERY day: processDay (also --force / dry-run) and a direct runNight call do nothing on an excluded day", async () => {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  const s = source({ [E]: [commit(E, 1)] });
  // E was collected earlier (before the author pressed the button), then excluded
  await processDay(p, E, s.src);
  assert.equal((await readJsonStrict<RunRecord>(p.run(E)))?.status, "collected");
  const before = await fs.readFile(p.run(E), "utf8");
  s.asked.length = 0;
  await writeJsonAtomic(p.config(), { enabled: true, skippedDays: [E] });
  for (const opts of [{}, { force: true }, { dryRun: true }]) assert.equal((await processDay(p, E, s.src, opts)).action, "excluded", JSON.stringify(opts));
  assert.deepEqual(s.asked, [], "nothing collected");
  let calls = 0;
  const call: ParseCall = (async () => { calls++; throw new Error("must not be called"); }) as any;
  assert.equal(await runNight(p, E, { call }), "excluded");
  assert.equal(await runNight(p, E, { call, force: true }), "excluded");
  assert.equal(calls, 0, "no model call");
  assert.equal(await fs.readFile(p.run(E), "utf8"), before, "the run record is untouched");
  // a config that can't be read: nothing is processed (fail closed), never "no day excluded"
  await fs.writeFile(p.config(), "{ broken");
  await assert.rejects(processDay(p, addDays(E, 1), s.src), /corrupt JSON/);
  await assert.rejects(runNight(p, E, { call }), /corrupt JSON/);
  await assert.rejects(nightDates(p, addDays(E, 1)), /corrupt JSON/);
  await writeJsonAtomic(p.config(), { enabled: true, skippedDays: "2026-12-01" });
  await assert.rejects(excludedDays(p), (e: Error) => e.message === SKIPPED_DAYS_BROKEN);
  assert.deepEqual(s.asked, []);
});

// ---- search ----
const at9 = (day: string) => new Date(`${day}T09:00:00`).toISOString();
async function searchWorld() {
  const dir = await tmp("ink4-search-");
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(path.join(dir, "consent.json"), {});
  const said = (day: string, text: string): Trace => ({ id: `chat:s_${day}:${at9(day)}`, source: "assistant", at: at9(day), text: `author said: ${text}`, untrusted: false, meta: { session: `s_${day}` } });
  const page = (date: string, text: string): DayReview => ({ date, summary: "", summarySources: [], items: [{ id: `i_${date}`, kind: "felt", text, sources: [said(date, text).id], verbatim: true }], observed: [], questions: [], answers: [], status: "done", created_at: `${date}T22:00:00Z` } as DayReview);
  for (const [d, t] of [[E, "SKIPPED-DAY 加需求"], [addDays(E, 1), "OPEN-DAY 加需求"]] as const) {
    await writeJsonAtomic(p.traces(d), { date: d, collectedAt: "", sources: [], traces: [said(d, t)] } satisfies DayTraces);
    await w.saveDay(page(d, t));
  }
  return { dir, w, p };
}

test("3a · search reads the excluded days from the config itself; a config it can't read → no daily text at all", async () => {
  const x = await searchWorld();
  const search = async () => JSON.stringify(await x.w.search("加需求", { today: addDays(E, 2), sendable: createDaySendable({ dataDir: x.dir }) }));
  const control = await search();
  assert.match(control, /SKIPPED-DAY/, "control: nothing excluded yet");
  assert.match(control, /OPEN-DAY/);
  await writeJsonAtomic(x.p.config(), { enabled: true, skippedDays: [E] });
  const s1 = await search();
  assert.doesNotMatch(s1, /SKIPPED-DAY/, "skippedDays from the config, no excludeDays passed");
  assert.match(s1, /OPEN-DAY/);
  await writeJsonAtomic(x.p.config(), { enabled: true, pausedUntil: E }); // paused before step 4 shipped
  assert.doesNotMatch(await search(), /SKIPPED-DAY/, "the current pausedUntil counts");
  await fs.writeFile(x.p.config(), "{ broken");
  const s2 = await search();
  assert.doesNotMatch(s2, /SKIPPED-DAY|OPEN-DAY/, "配置损坏时不送: no day's text");
  const ds = createDaySendable({ dataDir: x.dir });
  await ds.ready();
  assert.equal(ds.excluded(addDays(E, 1)), true);
  assert.equal(await ds.item(addDays(E, 1), { sources: [`chat:s_${addDays(E, 1)}:${at9(addDays(E, 1))}`] }), false);
  // skippedDays that is not a list: the same
  await writeJsonAtomic(x.p.config(), { enabled: true, skippedDays: E });
  assert.doesNotMatch(await search(), /SKIPPED-DAY|OPEN-DAY/);
});

// ---- weekly patterns ----
test("3a · the weekly patterns never send an excluded day's items", async () => {
  const dir = await tmp("ink4-week-");
  const p = new NightlyPaths(dir);
  const W = "2026-W15"; // 2026-04-06 … 2026-04-12
  await writeJsonAtomic(path.join(dir, "consent.json"), {});
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const day = (date: string, id: string, text: string): DayReview => ({ date, summary: "", items: [{ id, kind: "felt", text, sources: [`chat:${id}`], verbatim: true }], questions: [], answers: [], created_at: "" } as unknown as DayReview);
  for (const [d, id, t] of [["2026-04-07", "i_a", "DAY-A 好累"], ["2026-04-08", "i_x", "EXCLUDED-DAY 好累"], ["2026-04-10", "i_b", "DAY-B 好累"]] as const) {
    await wiki.saveDay(day(d, id, t));
    await writeJsonAtomic(p.traces(d), { date: d, collectedAt: "", sources: [], traces: [{ id: `chat:${id}`, source: "assistant", at: `${d}T10:00:00Z`, untrusted: false, text: `author said: ${t}` }] });
  }
  const sent: string[] = [];
  const call: ParseCall = (async ({ user }: { user: string }) => { sent.push(user); return { parsed: { patterns: [] }, usage: { input_tokens: 1, output_tokens: 1 } }; }) as any;
  await writeJsonAtomic(p.config(), { enabled: true, skippedDays: ["2026-04-08"] });
  const r = await runWeek(p, W, { today: "2026-04-12", call });
  assert.equal(sent.length, 1, `outcome ${r.outcome}`);
  assert.match(sent[0]!, /DAY-A/);
  assert.match(sent[0]!, /DAY-B/);
  assert.doesNotMatch(sent[0]!, /EXCLUDED-DAY/, "每周规律不送排除日");
});

// ---- the seed (从你以前的记录生成) ----
test("3a · the seed imports no commit of an excluded day; its options read the excluded days (unreadable → throws)", async () => {
  const dir = await tmp("ink4-seed-");
  const repo = path.join(dir, "repo");
  await fs.mkdir(repo, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args: string[], extra: Record<string, string> = {}) => execFileSync("git", ["-C", repo, "-c", "user.name=Fic", "-c", "user.email=fic@example.invalid", ...args], { stdio: "ignore", env: { ...env, ...extra } });
  git(["init", "-q"]);
  for (const [d, msg] of [["2026-04-07", "KEEP-COMMIT"], ["2026-04-08", "EXCLUDED-COMMIT"]] as const)
    git(["commit", "-q", "--allow-empty", "-m", msg], { GIT_AUTHOR_DATE: `${d}T12:00:00`, GIT_COMMITTER_DATE: `${d}T12:00:00` });
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  await seedWiki(wiki, { repos: [{ name: "fic-repo", path: repo }], excludeDays: new Set(["2026-04-08"]) });
  const pg = JSON.stringify(await wiki.listReadablePages());
  assert.match(pg, /KEEP-COMMIT/);
  assert.doesNotMatch(pg, /EXCLUDED-COMMIT/);
  const saved = process.env.SP_DATA_DIR;
  process.env.SP_DATA_DIR = path.join(dir, "data");
  try {
    const p = new NightlyPaths(process.env.SP_DATA_DIR);
    await writeJsonAtomic(p.config(), { enabled: true, skippedDays: ["2026-04-08"] });
    assert.deepEqual([...((await defaultSeedOptions()).excludeDays ?? [])], ["2026-04-08"]);
    await fs.writeFile(p.config(), "{ broken");
    await assert.rejects(defaultSeedOptions(), /corrupt JSON/);
  } finally {
    if (saved === undefined) delete process.env.SP_DATA_DIR; else process.env.SP_DATA_DIR = saved;
  }
});

// ---- lastPlainRun ----
test("lastPlainRun: merged into nightly/state.json — driveCheckedAt and other fields kept", async () => {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(nightStateFile(p), { driveCheckedAt: "2026-12-01T22:00:00.000Z", other: 1 });
  await plainRunDone(p, [E, addDays(E, 1)], new Date("2026-12-02T23:00:05Z"));
  assert.deepEqual(await readJsonStrict<NightState & { other: number }>(nightStateFile(p)), { driveCheckedAt: "2026-12-01T22:00:00.000Z", other: 1, lastPlainRun: { at: "2026-12-02T23:00:05.000Z", dates: [E, addDays(E, 1)] } });
});

// =============== the real CLI (src/nightly.ts) ===============
const ROOT = path.join(import.meta.dirname, "..");
async function cliWorld(cfg: NightlyConfig) {
  const dir = await tmp("ink4-cli-");
  const data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), cfg);
  const run = (args: string[], now: string) => execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/e2e/fixed_now.mjs", "src/nightly.ts", ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 50_000,
    // no ANTHROPIC_API_KEY (nothing inherited), no real HOME / Claude Code folder / Keychain / Google / mail
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TZ: "UTC", HOME: path.join(dir, "home"), SP_DATA_DIR: data, CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0", GOHAN_TEST_NOW: now },
  });
  /** the author said something on `day` (the assistant's log, data/assistant/<UTC day>.jsonl — TZ is UTC here) */
  const spoke = async (day: string, text: string) => {
    await fs.mkdir(path.join(data, "assistant"), { recursive: true });
    await fs.appendFile(path.join(data, "assistant", `${day}.jsonl`), JSON.stringify({ at: `${day}T10:00:00.000Z`, role: "user", conversationId: `s_${day}`, text }) + "\n");
  };
  return { dir, data, p: new NightlyPaths(data), run, spoke };
}
const daysIn = (out: string) => [...out.matchAll(/^ {2}(\d{4}-\d{2}-\d{2}) {2}/gm)].map((m) => m[1]);

test("CLI · plain run: next-morning wake after the switch-on day reads E and E+1 only; lastPlainRun recorded, state kept", async () => {
  const c = await cliWorld({ enabled: true, enabledOn: E });
  await writeJsonAtomic(nightStateFile(c.p), { driveCheckedAt: "2026-11-30T23:00:00.000Z" });
  const out = c.run([], `${addDays(E, 1)}T08:30:00Z`);
  assert.deepEqual(daysIn(out), [E, addDays(E, 1)]);
  const st = (await readJsonStrict<NightState>(nightStateFile(c.p)))!;
  assert.equal(st.driveCheckedAt, "2026-11-30T23:00:00.000Z");
  assert.deepEqual(st.lastPlainRun?.dates, [E, addDays(E, 1)]);
  assert.ok(Math.abs(Date.parse(st.lastPlainRun!.at) - Date.parse(`${addDays(E, 1)}T08:30:00Z`)) < 60_000);
});

test("CLI · --date / --backfill / --force on an excluded day: not processed, said so; no lastPlainRun from a manual run", async () => {
  const X = addDays(E, 1);
  const c = await cliWorld({ enabled: true, skippedDays: [X] });
  await c.spoke(X, "今天又被临时加需求，有点烦"); // X has words that WOULD be written
  await c.spoke(E, "control day"); // and so has E, which is not excluded
  for (const args of [["--date", X], ["--date", X, "--force"], ["--backfill", "3"]]) {
    const out = c.run(args, `${addDays(E, 2)}T12:00:00Z`);
    assert.match(out, new RegExp(`${X}  你说过这天先别写，没有整理（要改回：npm run nightly -- --unskip ${X}）`), args.join(" "));
    assert.equal(existsSync(c.p.run(X)), false);
    assert.equal(existsSync(c.p.traces(X)), false);
    if (args[0] === "--backfill") {
      assert.deepEqual(daysIn(out), [addDays(E, -1), E, X, addDays(E, 2)]);
      assert.equal((await readJsonStrict<RunRecord>(c.p.run(E)))?.status, "collected", "control: E is written by the same run");
    }
  }
  assert.equal((await readJsonStrict<NightState>(nightStateFile(c.p)))?.lastPlainRun, undefined, "manual runs leave no lastPlainRun");
});

test("CLI · --unskip D: D out of skippedDays (and pausedUntil when it is D); a day not excluded → nothing changes", async () => {
  const Y = addDays(E, -1);
  const c = await cliWorld({ enabled: true, skippedDays: [Y, E], pausedUntil: E, weeklyPatterns: false });
  await c.spoke(Y, "误点了先别写的那天");
  assert.match(c.run(["--date", Y], `${E}T12:00:00Z`), /你说过这天先别写/);
  assert.equal(existsSync(c.p.traces(Y)), false);
  assert.match(c.run(["--unskip", Y], `${E}T12:00:00Z`), new RegExp(`✓ ${Y}：这一天说的话可以写进日记了`));
  assert.deepEqual(await readConfig(c.p), { enabled: true, skippedDays: [E], pausedUntil: E, weeklyPatterns: false });
  c.run(["--unskip", E], `${E}T12:00:00Z`);
  assert.deepEqual(await readConfig(c.p), { enabled: true, skippedDays: [], weeklyPatterns: false });
  assert.match(c.run(["--unskip", Y], `${E}T12:00:00Z`), /本来就没有被排除，没有改动/);
  // and then the day is read again
  const out = c.run(["--date", Y], `${E}T12:00:00Z`);
  assert.deepEqual(daysIn(out), [Y]);
  assert.doesNotMatch(out, /先别写/);
  assert.equal((await readJsonStrict<RunRecord>(c.p.run(Y)))?.status, "collected", "after --unskip the day is written");
});
