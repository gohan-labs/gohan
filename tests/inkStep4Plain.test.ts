import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CONSENT_UNREADABLE, NO_ANTHROPIC_KEY, NightlyPaths, nightStateFile, processDay, readJsonStrict, runNight, writeJsonAtomic, type RunRecord } from "../src/core/nightly";
import type { TraceSource } from "../src/core/traces";
import { RECOVERED, classifyError, nightlyPlain, readNightFacts, type NightFacts, type NightlyPlain } from "../src/core/nightlyPlain";
import { buildHealth, type HealthDeps } from "../src/core/healthChecks";
import { seedAvailable } from "../src/core/wikiSeed";
import { addDays } from "../src/core/traces";

// docs/gohan/61-ink-step4-brief §3 §4, B2: the plain state of the nightly (src/core/nightlyPlain.ts), the nightly health
// check, the seed's 「能导入」 and GET /api/nightly. FICTIONAL run records, day pages and errors in temp folders; the server
// and the nightly run as their own processes with a temp HOME and data folder, NO ANTHROPIC_API_KEY (nothing inherited),
// agents / Google / mail off, a fake launchd (GOHAN_FAKE_LAUNCHD, nothing installed), never port 4321. No model, no network.
// PROVES: for each case in 61 step 4 「验收」 and prereview §8 (first failure; an old day failed and today written; a source
// failing; an interrupted write, with the lock's process alive and gone; skipped; undone; no record; done without a page and a
// page whose record says failed; a day outside the retry window; a crash that left an old error; excluded days; an unreadable
// config) the lines BOTH pages show (wiki.js and connections.js render `plain.lines` as they are — 「详情」 goes to 设置 from
// the home) and what 设置 · 详情 adds; that the raw error never reaches either; that the health check doesn't call a quiet
// user late (S1-7) and doesn't say 「没能按时写」 when waiting days explain the exit code (S2-8); that the seed isn't offered
// when every commit is on an excluded day; that /api/nightly sends `plain` and no `lastRun`, and after a real night with no
// key says 「没找到 AI 密钥」.
// DOES NOT PROVE: the pages' drawing (tests/e2e/ink4_plain_ui.py), launchd waking the Mac, a real key, account or model.

const ROOT = path.join(import.meta.dirname, "..");
const T = "2026-12-11"; // a Friday
const dirs: string[] = [];
const procs: ChildProcess[] = [];
after(async () => {
  for (const p of procs) p.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ink4b2-"))); dirs.push(d); return d; };

const rec = (date: string, status: RunRecord["status"], extra: Partial<RunRecord> = {}): RunRecord =>
  ({ date, runId: `run_${date}`, status, reason: "", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: `${date}T15:01:00.000Z`, ...extra });
const failedReview = (date: string, error: string, extra: Partial<RunRecord> = {}) =>
  rec(date, "collected", { review: { model: "m", fingerprint: "f", items: 0, dropped: 0, usd: 0, at: `${date}T15:02:00.000Z`, error }, ...extra });
const done = (date: string, items: number, at = `${date}T15:05:00.000Z`) =>
  rec(date, "done", { review: { model: "m", fingerprint: "f", items, dropped: 0, usd: 0.2, at } });
/** an ISO time for a LOCAL clock time on `day` (whatever TZ the test runs in) */
const local = (day: string, hm: string) => new Date(`${day}T${hm}:00`).toISOString();
const facts = (over: Partial<NightFacts> = {}): NightFacts =>
  ({ today: T, config: { enabled: true }, configBroken: false, runs: [], pages: {}, lastPlainRun: null, lockAlive: false, ...over });
/** what a page shows for one line: the text and its link's words ("详情" on the home leads to 设置 · 记忆) */
const shown = (pl: NightlyPlain) => pl.lines.map((l) => l.text + (l.link ? ` · ${l.link.label}` : ""));
/** the two pages, switched on: the home's 每晚帮你写日记 card and 设置 · 记忆 draw the same lines; 设置 adds 详情 */
const pages = (pl: NightlyPlain) => ({ home: shown(pl), settings: shown(pl), details: pl.details });
const RAW = [/\{/, /\/tmp/, /authentication_error/, /rate_limit/, /overloaded/, /corrupt JSON/, /x-api-key/];
const noRaw = (pl: NightlyPlain, tag: string) => {
  const all = [...pl.lines.map((l) => l.text), ...pl.details, pl.todayCause?.text ?? ""].join("\n");
  for (const r of RAW) assert.doesNotMatch(all, r, `${tag}: no raw error on either page (${r})`);
};

test("plain · first failure (no key tonight): both pages say why and where to fix it; today counts as failed", () => {
  const pl = nightlyPlain(facts({ runs: [failedReview(T, NO_ANTHROPIC_KEY)], lastPlainRun: { at: local(T, "23:03"), dates: [T] } }));
  const p = pages(pl);
  assert.deepEqual(p.home, ["今天的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接"]);
  assert.deepEqual(p.settings, p.home);
  assert.equal(pl.lines[0]!.link!.href, "/connections#keys");
  assert.deepEqual(p.details, [`${T}：没写成（没找到 AI 密钥），下次整理会再试。`]);
  assert.equal(pl.todayState, "failed");
  assert.equal(pl.todayCause?.text, "没找到 AI 密钥。连上以后，下次整理会补上。");
  noRaw(pl, "no key");
});

test("plain · the same night: an old day failed, today written — both parts show", () => {
  const Y = addDays(T, -2);
  const pl = nightlyPlain(facts({ runs: [failedReview(Y, `529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`), done(T, 5)], pages: { [T]: 5 } }));
  const p = pages(pl);
  assert.deepEqual(p.home, ["今天的日记写好了，写了 5 条 · 去看看", "周三的日记还没写成，下次整理会再试 · 详情"]);
  assert.deepEqual(p.settings, p.home);
  assert.equal(pl.lines[0]!.link!.href, `/ink#/d/${T}`);
  assert.equal(pl.lines[1]!.link!.href, "#details");
  assert.ok(p.details.includes(`${Y}：没写成（其他原因，HTTP 529），下次整理会再试。`), p.details.join("\n"));
  assert.ok(p.details.some((d) => d.includes(`--undo ${T}`)), "today written: 详情 says how to undo");
  assert.equal(pl.todayState, "written");
  noRaw(pl, "529");
});

test("plain · the latest day by DATE, and 「补上了」 when it was written more than a day later (decision 1)", () => {
  const D = addDays(T, -1), C = addDays(T, -4);
  // C was written last (a catch-up three days later), D is the newer day: D is the one named
  let pl = nightlyPlain(facts({ runs: [done(D, 3), done(C, 2, `${addDays(C, 3)}T12:00:00.000Z`)], pages: { [D]: 3, [C]: 2 } }));
  assert.deepEqual(shown(pl), ["昨天的日记写好了，写了 3 条 · 去看看"]);
  pl = nightlyPlain(facts({ runs: [done(C, 2, `${addDays(C, 3)}T12:00:00.000Z`)], pages: { [C]: 2 } }));
  assert.deepEqual(shown(pl), ["周一的日记补上了，写了 2 条 · 去看看"]);
  // an older day: its date, not a weekday
  pl = nightlyPlain(facts({ runs: [], pages: { "2026-11-20": 4 } }));
  assert.deepEqual(shown(pl), ["11 月 20 日的日记写好了，写了 4 条 · 去看看"]);
});

test("plain · the page decides: done without a page is not 「写好了」; a page whose record says failed is not waiting (S2-1)", () => {
  const A = addDays(T, -1), B = addDays(T, -2);
  const pl = nightlyPlain(facts({ runs: [done(A, 4), rec(B, "failed", { errors: ["calendar: helper exited 1"] })], pages: { [B]: 6 } }));
  assert.deepEqual(shown(pl), ["周三的日记写好了，写了 6 条 · 去看看"]);
  assert.deepEqual(pl.retry, []);
});

test("plain · a source failing: one line per source, several days in one sentence (S2-2)", () => {
  const ds = [1, 2, 3].map((n) => addDays(T, -n));
  const pl = nightlyPlain(facts({ runs: ds.map((d) => rec(d, "failed", { errors: ["calendar: helper exited 1 at /tmp/x/calendar-day"] })) }));
  assert.deepEqual(shown(pl), ["日历读不了，周二、周三、昨天的日记先没写，下次整理会再试 · 详情"]);
  assert.deepEqual(pl.details, ds.map((d) => `${d}：没写成（有记录读不了：日历），下次整理会再试。`));
  // eight days of the same source: still one line
  const eight = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => addDays(T, -n));
  const pl8 = nightlyPlain(facts({ runs: eight.map((d) => rec(d, "failed", { errors: ["git:搬家清单: git log failed"] })) }));
  assert.deepEqual(shown(pl8), ["「搬家清单」的项目提交读不了，12 月 4 日到今天这 8 天的日记先没写，下次整理会再试 · 详情"]);
  noRaw(pl, "source");
});

test("plain · an interrupted write: 「正在写」 only while the lock's process is alive; else 「没写完」 (S2-3)", () => {
  const W = addDays(T, -1);
  const run = rec(W, "writing");
  let pl = nightlyPlain(facts({ runs: [run], lockAlive: true }));
  assert.deepEqual(shown(pl), ["正在写日记，写好就会出现在这里"]);
  assert.equal(pl.running, true);
  pl = nightlyPlain(facts({ runs: [run], lockAlive: false }));
  assert.deepEqual(shown(pl), ["昨天的日记没写完，下次整理会重新写 · 详情"]);
  assert.deepEqual(pl.details, [`${W}：没写成（写到一半停了），下次整理会再试。`]);
});

test("plain · a crash that left an EARLIER error: the old error is not the cause now (S3-1)", () => {
  const W = addDays(T, -1);
  const r = failedReview(W, NO_ANTHROPIC_KEY, { reason: "recovered from an interrupted write" });
  const pl = nightlyPlain(facts({ runs: [r] }));
  assert.deepEqual(shown(pl), ["昨天的日记没写完，下次整理会重新写 · 详情"]);
  assert.doesNotMatch(JSON.stringify(pl), /密钥/);
});

test("plain · skipped, no record, a quiet night: nothing made up; today is 「没有要写的」 only when a run covered it", () => {
  let pl = nightlyPlain(facts({ runs: [rec(T, "skipped")] }));
  assert.deepEqual(shown(pl), []);
  assert.equal(pl.todayState, "empty");
  pl = nightlyPlain(facts());
  assert.deepEqual(shown(pl), []);
  assert.deepEqual(pl.details, []);
  assert.equal(pl.todayState, "pending", "no record, no run: nothing to say about tonight yet");
  pl = nightlyPlain(facts({ lastPlainRun: { at: local(T, "23:00"), dates: [T] } }));
  assert.equal(pl.todayState, "empty", "the run covered today and wrote no record: nothing to write");
  pl = nightlyPlain(facts({ lastPlainRun: { at: local(T, "10:00"), dates: [T] } }));
  assert.equal(pl.todayState, "pending", "postreview S3-1: a morning run isn't tonight's — the evening's words are still to come");
});

test("plain · undone: its own line, never 「写好了」", () => {
  const U = addDays(T, -3);
  const pl = nightlyPlain(facts({ runs: [rec(U, "undone"), done(addDays(T, -5), 2)], pages: { [addDays(T, -5)]: 2 } }));
  assert.deepEqual(shown(pl), ["周日的日记写好了，写了 2 条 · 去看看", "周二的日记已撤回"]);
});

test("plain · outside the retry window: 「不会再自动整理」, never 「下次再试」 (S1-4); 详情 gives the command", () => {
  const old = "2026-12-03"; // 8 days before T: tonight's run reads 12-04 … 12-11
  const pl = nightlyPlain(facts({ runs: [failedReview(old, `429 {"type":"error","error":{"type":"rate_limit_error"}}`)] }));
  assert.deepEqual(shown(pl), ["12 月 3 日的日记没写成，不会再自动整理了 · 详情"]);
  assert.deepEqual(pl.details, [`${old}：没写成（其他原因，HTTP 429），不会再自动整理。要补写，在终端运行：npm run nightly -- --date ${old} --review`]);
  assert.doesNotMatch(shown(pl).join(), /下次/);
  // tonight's run already happened: the next one starts from tomorrow, so 12-04 is out too
  const pl2 = nightlyPlain(facts({ runs: [failedReview("2026-12-04", "x")], lastPlainRun: { at: local(T, "23:05"), dates: [T] } }));
  assert.deepEqual(shown(pl2), ["12 月 4 日的日记没写成，不会再自动整理了 · 详情"]);
  const pl3 = nightlyPlain(facts({ runs: [failedReview("2026-12-04", "x")] }));
  assert.deepEqual(shown(pl3), ["12 月 4 日的日记还没写成，下次整理会再试 · 详情"]);
  // before the switch-on day: never read again
  const pl4 = nightlyPlain(facts({ config: { enabled: true, enabledOn: addDays(T, -1) }, runs: [failedReview(addDays(T, -2), "x")] }));
  assert.deepEqual(shown(pl4), ["周三的日记没写成，不会再自动整理了 · 详情"]);
  noRaw(pl, "429");
});

test("plain · excluded days: not 「没写成」; listed in 详情 with the way back (decision 3)", () => {
  const X = addDays(T, -2);
  const pl = nightlyPlain(facts({ config: { enabled: true, skippedDays: [X], pausedUntil: T }, runs: [failedReview(X, NO_ANTHROPIC_KEY)] }));
  assert.deepEqual(shown(pl), ["12 月 11 日说的话不写进日记"], "postreview S2-2: today excluded is said, by its date");
  assert.equal(pl.todayState, "excluded");
  assert.deepEqual(pl.excluded, [X, T]);
  assert.deepEqual(pl.details, [`你说过不写进日记的日子：${X}、${T}。要改回某一天，在终端运行：npm run nightly -- --unskip ${T}（换成那一天的日期）`]);
});

test("plain · the config can't be read: its own state, never 「no excluded days」 (brief §4)", () => {
  for (const f of [facts({ config: null, configBroken: true }), facts({ config: { enabled: true, skippedDays: "2026-12-01" as any }, runs: [failedReview(T, "x")] })]) {
    const pl = nightlyPlain(f);
    assert.deepEqual(shown(pl), ["整理设置读不了 · 详情"]);
    assert.equal(pl.configBroken, true);
    assert.equal(pl.todayState, "broken");
    assert.deepEqual(pl.details, ["整理设置（nightly/config.json）读不了。修好之前每晚不整理，搜索也不送日记。"]);
  }
});

test("plain · the four causes a person can act on, and everything else (prereview §3) — the raw string never shows", () => {
  const D = addDays(T, -1);
  const cases: [string, string, string | undefined][] = [
    [NO_ANTHROPIC_KEY, "昨天的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接", "没找到 AI 密钥"],
    [`401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`, "昨天的日记没写成：AI 密钥不能用了。重新连上以后，下次整理会补上 · 去连接", "AI 密钥不能用了，HTTP 401"],
    [`400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}`, "昨天的日记没写成：AI 账户余额不足。充值以后，下次整理会补上 · 去充值", "AI 账户余额不足，HTTP 400"],
    [`402 {"type":"error"}`, "昨天的日记没写成：AI 账户余额不足。充值以后，下次整理会补上 · 去充值", "AI 账户余额不足，HTTP 402"],
    [CONSENT_UNREADABLE, "昨天的日记没写成：授权记录读不了。修好以后，下次整理会补上 · 去修复", "授权记录读不了"],
    [`429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`, "昨天的日记还没写成，下次整理会再试 · 详情", "其他原因，HTTP 429"],
    [`529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`, "昨天的日记还没写成，下次整理会再试 · 详情", "其他原因，HTTP 529"],
    ["corrupt JSON: /tmp/x/wiki/pages/a.json", "昨天的日记还没写成，下次整理会再试 · 详情", "其他原因"],
    ["call budget (4) exhausted", "昨天的日记还没写成，下次整理会再试 · 详情", "其他原因"],
  ];
  for (const [err, line, kind] of cases) {
    const pl = nightlyPlain(facts({ runs: [failedReview(D, err)] }));
    assert.deepEqual(shown(pl), [line], err.slice(0, 40));
    assert.deepEqual(pl.details, [`${D}：没写成（${kind}），下次整理会再试。`], err.slice(0, 40));
    noRaw(pl, err.slice(0, 40));
  }
  assert.equal(classifyError(`403 {"type":"error","error":{"type":"permission_error"}}`).cause, "other");
  assert.equal(classifyError("credit balance is too low").cause, "credit");
});

test("plain · several reasons: one line each, at most 3, the rest as 「还有 N 天」; three no-key days are one line", () => {
  const d = (n: number) => addDays(T, -n);
  const pl = nightlyPlain(facts({ runs: [
    failedReview(d(1), NO_ANTHROPIC_KEY), failedReview(d(2), NO_ANTHROPIC_KEY), failedReview(d(3), NO_ANTHROPIC_KEY),
    rec(d(4), "failed", { errors: ["drive: 500"] }), rec(d(5), "writing"), failedReview(d(6), "529 x"),
  ] }));
  assert.deepEqual(shown(pl), [
    "周二、周三、昨天的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接",
    "团队文件读不了，周一的日记先没写，下次整理会再试 · 详情",
    "周日的日记没写完，下次整理会重新写 · 详情",
    "还有 1 天的日记还没写成，下次整理会再试 · 详情",
  ]);
});

test("plain · health: a job problem the lines don't explain is said once; waiting days are never also 「没能按时写」 (S2-8)", () => {
  const D = addDays(T, -1);
  const f = facts({ runs: [failedReview(D, "529 x")] });
  assert.deepEqual(shown(nightlyPlain(f, { ok: false, level: "error", cause: "retry" })), ["昨天的日记还没写成，下次整理会再试 · 详情"]);
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: false, level: "error", cause: "stale" })), ["最近没能按时写，记录都还在 · 详情"]);
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: false, level: "error", cause: "exit" })), ["最近没能按时写，记录都还在 · 详情"]);
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: false, level: "error", cause: "runtime" })), ["每晚整理现在启动不了，记录都还在 · 详情"], "never 「最近没能按时写」 for a job that hasn't had a night");
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: false, level: "error" })), ["每晚整理的检查没通过，记录都还在 · 详情"]);
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: false, level: "checking" })), []);
  assert.deepEqual(shown(nightlyPlain(facts(), { ok: true, level: "ok" })), []);
});

// ---- the health check (healthChecks.ts) on files ----
async function healthWorld(now: number, sched: { lastExit?: string; installedAt?: number } = {}) {
  const dir = await tmp();
  await fs.mkdir(path.join(dir, "nightly"), { recursive: true });
  await fs.writeFile(path.join(dir, "nightly", "config.json"), JSON.stringify({ enabled: true }));
  const d: HealthDeps = { dataDir: dir, grant: () => null, notion: () => null, agentSaveError: () => null, recoveries: async () => [], now: () => now, agentsEnabled: false,
    schedule: async () => ({ installed: true, installedAt: sched.installedAt ?? now - 30 * 86400_000, plist: "/x", loaded: true, nodeExists: true, tsxExists: true, lastExit: sched.lastExit ?? "0", runs: "9", next: "" }) };
  const check = async () => { const h = buildHealth(d); await h.refresh(true, ["nightly"]); return h.snapshot().checks.find((c) => c.id === "nightly")!; };
  return { dir, check };
}

test("health · a quiet user isn't called late (S1-7): no record for days, but last night's plain run is on record", async () => {
  const now = Date.parse(`${T}T10:00:00`);
  const w = await healthWorld(now);
  await writeJsonAtomic(path.join(w.dir, "wiki", "runs", `${addDays(T, -5)}.json`), done(addDays(T, -5), 2, new Date(now - 5 * 86400_000).toISOString()));
  await writeJsonAtomic(nightStateFile(new NightlyPaths(w.dir)), { lastPlainRun: { at: new Date(now - 11 * 3600_000).toISOString(), dates: [addDays(T, -1)] } });
  const h = await w.check();
  assert.equal(h.ok, true, `安静用户不误报: ${h.line}`);
  assert.equal(h.line, "每晚整理运行正常");
  // and a job that really stopped: the last plain run 3 days ago → said
  await writeJsonAtomic(nightStateFile(new NightlyPaths(w.dir)), { lastPlainRun: { at: new Date(now - 3 * 86400_000).toISOString(), dates: [] } });
  const late = await w.check();
  assert.equal(late.ok, false);
  assert.match(late.line, /没有最近两天的运行记录/);
  assert.equal(late.cause, "stale");
});

test("health · a failed exit explained by days waiting for a retry is said as those days, not 「上次异常退出」 (S2-8)", async () => {
  const now = Date.parse(`${T}T10:00:00`);
  const w = await healthWorld(now, { lastExit: "1" });
  await writeJsonAtomic(nightStateFile(new NightlyPaths(w.dir)), { lastPlainRun: { at: new Date(now - 11 * 3600_000).toISOString(), dates: [addDays(T, -1)] } });
  let h = await w.check();
  // postreview S3-3: the nights do run (last plain run 11 h ago) and nothing waits → part of a night didn't finish (e.g. the
  // weekly patterns): neutral words, not 「没能按时写」
  assert.equal(h.cause, "partial", "nothing waiting, the nights do run");
  assert.match(h.line, /有一部分没完成/);
  assert.deepEqual(shown(nightlyPlain(await readNightFacts(w.dir, new Date(now)), h)), ["上次整理有一部分没完成，记录都还在 · 详情"]);
  await writeJsonAtomic(path.join(w.dir, "wiki", "runs", `${addDays(T, -1)}.json`), failedReview(addDays(T, -1), NO_ANTHROPIC_KEY));
  h = await w.check();
  assert.equal(h.cause, "retry");
  assert.doesNotMatch(h.line, /异常退出|没能按时/);
  const pl = nightlyPlain(await readNightFacts(w.dir, new Date(now)), h);
  assert.deepEqual(shown(pl), ["昨天的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接"], "the page: the day and its cause, no 「最近没能按时写」");
});

test("facts · read from disk: pages decide written, the lock's pid decides running, a broken config is its own state", async () => {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(p.config(), { enabled: true });
  await writeJsonAtomic(p.run(addDays(T, -1)), done(addDays(T, -1), 3));
  await writeJsonAtomic(path.join(dir, "wiki", "days", `${addDays(T, -1)}.json`), { date: addDays(T, -1), summary: "s", items: [{}, {}, {}] });
  await writeJsonAtomic(path.join(dir, "wiki", "days", `${addDays(T, -2)}.json`), { date: addDays(T, -2), summary: "", items: [], answers: [{ question: "q", answer: "a" }] }); // answers only: not a written day
  await writeJsonAtomic(p.run(T), rec(T, "writing"));
  await fs.writeFile(p.lock(), JSON.stringify({ pid: 999999 }));
  const now = new Date(`${T}T12:00:00`);
  let f = await readNightFacts(dir, now, { alive: () => false });
  assert.deepEqual(f.pages, { [addDays(T, -1)]: 3 });
  assert.equal(f.lockAlive, false);
  assert.deepEqual(shown(nightlyPlain(f)), ["昨天的日记写好了，写了 3 条 · 去看看", "今天的日记没写完，下次整理会重新写 · 详情"]);
  f = await readNightFacts(dir, now, { alive: (pid) => pid === 999999 });
  assert.deepEqual(shown(nightlyPlain(f)), ["正在写日记，写好就会出现在这里", "昨天的日记写好了，写了 3 条 · 去看看"]);
  await fs.writeFile(p.config(), "{not json");
  f = await readNightFacts(dir, now);
  assert.equal(f.configBroken, true);
  assert.deepEqual(shown(nightlyPlain(f)), ["整理设置读不了 · 详情"]);
});

test("seed · 「从你以前的记录生成」 isn't offered when every commit is on an excluded day (brief §4)", async () => {
  const dir = await tmp();
  const repo = path.join(dir, "repo");
  await fs.mkdir(repo);
  const git = (args: string[], date?: string) => execFileSync("git", ["-C", repo, ...args], { env: { PATH: process.env.PATH, HOME: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  git(["init", "-q"]);
  await fs.writeFile(path.join(repo, "a.txt"), "搬家清单");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "fictional"], "2026-12-05T12:00:00");
  const repos = [{ name: "repo", path: repo }];
  assert.equal(await seedAvailable({ repos }), true);
  assert.equal(await seedAvailable({ repos, excludeDays: new Set(["2026-12-05"]) }), false, "the only commit is on an excluded day");
  assert.equal(await seedAvailable({ repos, excludeDays: new Set(["2026-12-06"]) }), true);
});

// ---- the real chain: the nightly with no key, then GET /api/nightly ----
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const pt = (s.address() as net.AddressInfo).port; s.close(() => ok(pt)); }); });

// The night runs with TZ=UTC (the assistant's log is named by UTC day), the server in a fixed local zone; both on the
// test-only clock. Two instants: one where the local and UTC dates differ (00:00–08:00 in UTC+8 — the run reviews the UTC
// day, a day before the local one) and one where they agree. enabledOn = the EARLIER of the two dates, so the day the night
// reviews is never "before the switch-on day" (it was: enabledOn was the local date, the night's day the UTC one).
const LOCAL_TZ = "Asia/Shanghai";
for (const [tag, now] of [["local date ≠ UTC date (01:17 CST)", "2026-12-11T17:17:00.000Z"], ["local date = UTC date (14:00 CST)", "2026-12-11T06:00:00.000Z"]] as const) {
test(`real chain · a night with no key (fake launchd, temp HOME, no ANTHROPIC_API_KEY): /api/nightly says 「没找到 AI 密钥」, no lastRun — ${tag}`, async () => {
  const dir = await tmp();
  const data = path.join(dir, "data"), fake = path.join(dir, "launchd");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await fs.mkdir(path.join(fake, "LaunchAgents"), { recursive: true });
  // a plist naming a node and tsx that exist (what status() reads): else the health check says "runtime gone" once it has
  // run, and the line drops its 「下次整理会补上」 — depending on whether the check finished before the request
  await fs.writeFile(path.join(fake, "LaunchAgents", "com.speakingpractice.nightly.plist"), `<plist><array><string>${process.execPath}</string><string>${path.join(ROOT, "node_modules/tsx/dist/cli.mjs")}</string></array></plist>`);
  await fs.writeFile(path.join(fake, "loaded.json"), '["com.speakingpractice.nightly"]');
  const at = new Date(now);
  const localDate = at.toLocaleDateString("sv-SE", { timeZone: LOCAL_TZ });
  const utcDate = at.toISOString().slice(0, 10); // the night's "today" (TZ=UTC)
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true, enabledOn: utcDate < localDate ? utcDate : localDate });
  // the person said something (fictional; the assistant's log is by UTC day — TZ=UTC for the night below)
  await fs.mkdir(path.join(data, "assistant"), { recursive: true });
  await fs.appendFile(path.join(data, "assistant", `${utcDate}.jsonl`), JSON.stringify({ at: now, role: "user", conversationId: "s1", text: "今天又被临时加需求，有点烦。明天要把搬家清单整理完。" }) + "\n");
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), SP_DATA_DIR: data, CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0", GOHAN_FAKE_LAUNCHD: fake, ANTHROPIC_API_KEY: "", GOHAN_TEST_NOW: now };
  let out = "";
  try { out = execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/e2e/fixed_now.mjs", "src/nightly.ts", "--review", "--scheduled"], { cwd: ROOT, env: { ...env, TZ: "UTC" }, encoding: "utf8", timeout: 50_000 }); }
  catch (e: any) { out = String(e.stdout ?? ""); assert.equal(e.status, 1, "a failed night exits 1 (launchd shows it)"); }
  assert.match(out, /keys: anthropic 没有/, "no key reached the night");
  assert.match(out, new RegExp(`^  ${utcDate}  written   collected`, "m"), `the night reviewed ${utcDate}`);
  const port = await freePort();
  assert.notEqual(port, 4321);
  const proc = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/e2e/fixed_now.mjs", "src/server/index.ts"], { cwd: ROOT, env: { ...env, TZ: LOCAL_TZ, PORT: String(port) }, stdio: "ignore" });
  procs.push(proc);
  const url = `http://127.0.0.1:${port}`;
  let cookie = "";
  for (let i = 0; i < 300 && !cookie; i++) {
    try { const r = await fetch(url + "/ink"); if (r.ok) cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; } catch {}
    if (!cookie) await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const j = await (await fetch(`${url}/api/nightly`, { headers: { cookie, origin: url, "sec-fetch-site": "same-origin" } })).json() as any;
  assert.equal(j.today, localDate, "the server's clock and zone are the fixed ones");
  assert.equal("lastRun" in j, false, "lastRun is gone (decision 6)");
  assert.equal(j.on, true);
  const words = shown(j.plain);
  const label = utcDate === localDate ? "今天" : "昨天";
  assert.deepEqual(words, [`${label}的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接`], JSON.stringify(j.plain));
  assert.doesNotMatch(JSON.stringify(j.plain), /Anthropic 密钥（\.env/, "the stored error string itself is not sent");
});
}

test("postreview S2-3: a failed exit with days waiting, but no plain run for 3 days → stale / exit, never 「会再试」", async () => {
  const now = Date.parse(`${T}T10:00:00`);
  const w = await healthWorld(now, { lastExit: "1" });
  await writeJsonAtomic(nightStateFile(new NightlyPaths(w.dir)), { lastPlainRun: { at: new Date(now - 3 * 86400_000).toISOString(), dates: [addDays(T, -3)] } });
  await writeJsonAtomic(path.join(w.dir, "wiki", "runs", `${addDays(T, -1)}.json`), failedReview(addDays(T, -1), "529 x"));
  const h = await w.check();
  assert.ok(h.cause === "stale" || h.cause === "exit", `cause ${h.cause}: ${h.line}`);
  assert.notEqual(h.cause, "retry");
  const words = shown(nightlyPlain(await readNightFacts(w.dir, new Date(now)), h));
  assert.ok(words.includes("最近没能按时写，记录都还在 · 详情"), words.join(" | "));
});

test("postreview S3-1: paused tonight → the next run is tomorrow's; a catch-up run this morning isn't tonight's", () => {
  const old = addDays(T, -7); // in tonight's window, out of tomorrow's
  const r = [failedReview(old, "529 x")];
  assert.deepEqual(shown(nightlyPlain(facts({ runs: r }))), ["12 月 4 日的日记还没写成，下次整理会再试 · 详情"]);
  assert.deepEqual(shown(nightlyPlain(facts({ runs: r, config: { enabled: true, pausedUntil: T, skippedDays: [T] } }))).filter((x) => !x.includes("不写进日记")),
    ["12 月 4 日的日记没写成，不会再自动整理了 · 详情"], "paused tonight: no run tonight, tomorrow's window starts at 12-05");
  assert.deepEqual(shown(nightlyPlain(facts({ runs: r, lastPlainRun: { at: local(T, "01:00"), dates: [addDays(T, -1), T] } }))),
    ["12 月 4 日的日记还没写成，下次整理会再试 · 详情"], "a 01:00 catch-up: tonight's 23:00 run still reads 12-04");
  assert.deepEqual(shown(nightlyPlain(facts({ runs: r, lastPlainRun: { at: local(T, "22:40"), dates: [T] }, nightAt: "22:30" }))),
    ["12 月 4 日的日记没写成，不会再自动整理了 · 详情"], "the nightly's own hour (22:30) counts, not a fixed 23:00");
});

test("postreview S3-6: a job that can't start makes no 「下次会再试」 promise", () => {
  const pl = nightlyPlain(facts({ runs: [failedReview(addDays(T, -1), NO_ANTHROPIC_KEY), failedReview(addDays(T, -2), "529 x")] }), { ok: false, level: "error", cause: "runtime" });
  assert.deepEqual(shown(pl), ["昨天的日记没写成：没找到 AI 密钥 · 去连接", "周三的日记还没写成 · 详情", "每晚整理现在启动不了，记录都还在 · 详情"]);
  assert.doesNotMatch([...shown(pl), ...pl.details].join("\n"), /下次/);
});

test("postreview S3-2: a review that fails after a crash recovery names its cause (the recovery mark is cleared)", async () => {
  const dir = await tmp();
  const p = new NightlyPaths(dir);
  const D = addDays(T, -1);
  const src: TraceSource = { name: "fake", collect: async (day) => ({ traces: day === D ? [{ id: `git:fic:${D}:1`, source: "git", at: `${D}T15:00:00Z`, text: "fictional commit: 搬家清单", untrusted: false }] : [], truncated: 0, errors: [] }) };
  await processDay(p, D, { sources: [src], granted: new Set<string>() });
  const r0 = (await readJsonStrict<RunRecord>(p.run(D)))!;
  assert.equal(r0.status, "collected");
  await writeJsonAtomic(p.run(D), { ...r0, reason: RECOVERED, review: { model: "m", fingerprint: "f", items: 0, dropped: 0, usd: 0, at: "2026-12-01T00:00:00.000Z", error: "529 old" } });
  assert.deepEqual(shown(nightlyPlain(facts({ runs: [(await readJsonStrict<RunRecord>(p.run(D)))!] }))), ["昨天的日记没写完，下次整理会重新写 · 详情"]);
  assert.equal(await runNight(p, D, { env: {} }), "failed"); // no key: fails before any model call
  const r1 = (await readJsonStrict<RunRecord>(p.run(D)))!;
  assert.notEqual(r1.reason, RECOVERED);
  assert.deepEqual(shown(nightlyPlain(facts({ runs: [r1] }))), ["昨天的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接"]);
});

// ---- postreview S2-1: POST /api/nightly checks the day the page showed, and refuses 今晚先别写 once today is written ----
test("postreview S2-1: the button's day must be the server's today (409 past midnight); 今晚先别写 refused once today is written", async () => {
  const dir = await tmp();
  const data = path.join(dir, "data"), fake = path.join(dir, "launchd");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await fs.mkdir(path.join(fake, "LaunchAgents"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  const port = await freePort();
  assert.notEqual(port, 4321);
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), SP_DATA_DIR: data, CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0", GOHAN_FAKE_LAUNCHD: fake, ANTHROPIC_API_KEY: "", PORT: String(port), GOHAN_TEST_NOW: `${T}T10:00:00` };
  const proc = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/e2e/fixed_now.mjs", "src/server/index.ts"], { cwd: ROOT, env, stdio: "ignore" });
  procs.push(proc);
  const url = `http://127.0.0.1:${port}`;
  let cookie = "";
  for (let i = 0; i < 300 && !cookie; i++) {
    try { const r = await fetch(url + "/ink"); if (r.ok) cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; } catch {}
    if (!cookie) await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const post = async (body: unknown) => { const r = await fetch(`${url}/api/nightly`, { method: "POST", headers: { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() as any }; };
  const cfg = () => fs.readFile(path.join(data, "nightly", "config.json"), "utf8");
  const before = await cfg();
  // the page was opened yesterday (12-10), the click lands on 12-11 → refused, nothing written
  let r = await post({ action: "skip_tonight", day: addDays(T, -1) });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, "已经过了 0 点，页面已刷新，请再点一次");
  r = await post({ action: "resume", day: addDays(T, -1) });
  assert.equal(r.status, 409);
  assert.equal((await post({ action: "skip_tonight" })).status, 400, "no day → refused");
  assert.equal(await cfg(), before, "config untouched");
  // the right day → done; the server's answer carries the day it acted on
  r = await post({ action: "skip_tonight", day: T });
  assert.equal(r.status, 200);
  assert.equal(r.json.plain.todayLabel, "12 月 11 日");
  assert.deepEqual(JSON.parse(await cfg()).skippedDays, [T]);
  r = await post({ action: "resume", day: T });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(await cfg()).skippedDays, []);
  // today's page is written → 今晚先别写 refused (resume is still allowed)
  await writeJsonAtomic(path.join(data, "wiki", "days", `${T}.json`), { date: T, summary: "虚构的一天", items: [{ id: "i1", kind: "did", text: "交了新房的定金", sources: [] }], questions: [], answers: [], created_at: `${T}T23:05:00`, status: "done" });
  const mid = await cfg();
  r = await post({ action: "skip_tonight", day: T });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, "今天的日记已经写好了。要撤回，见详情");
  assert.equal(await cfg(), mid, "nothing written");
  // the other actions need no day
  assert.equal((await post({ action: "weekly_off" })).status, 200);
});
