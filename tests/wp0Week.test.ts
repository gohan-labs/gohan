import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { weekStats, recordView, retentionWeekFor, pruneWeekChecks, readWeekCheck, ORIGINS, formatWeek, type WeekCheck } from "../src/core/week";

// PLAN_IMPROVE §11 0.7 — the weekly report (counts only) + the weekly 「这周的 5 件事」 check (free text stays local).
// docs/gohan/61 step 0: the home no longer asks for the check; records already on disk are still read, kept 12 weeks.
const REPO = "/Users/x/Code/speakingPractice";
const at = (day: string, hm: string) => new Date(`${day}T${hm}:00`).toISOString();
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0w-"));
  const log = (lines: any[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  await fs.mkdir(path.join(dir, "assistant"), { recursive: true });
  const L: any[] = [
    // Mon: c1 — a real job (查), two turns 2 min apart = ONE job
    { at: at("2026-11-02", "09:00"), conversationId: "c1", role: "user", text: "今天有什么安排？" },
    { at: at("2026-11-02", "09:02"), conversationId: "c1", role: "user", text: "那明天呢？" },
    { at: at("2026-11-02", "09:02"), conversationId: "c1", role: "assistant", text: "SECRET-REPLY" },
    // Mon: c2 — building Jarvis: it started a change task on THIS repo → excluded entirely
    { at: at("2026-11-02", "10:00"), conversationId: "c2", role: "user", text: "帮我改一下助理的按钮 SECRET-BUILD" },
    // Tue: c3 — a change task on ANOTHER repo is a real job (记 — note in the tracker)
    { at: at("2026-11-03", "11:00"), conversationId: "c3", role: "user", text: "帮我记一下 Contoso 的面试时间" },
    // Wed: only 其他 (practice) — not a job day
    { at: at("2026-11-04", "08:00"), conversationId: "c4", role: "user", text: "（练习结束：…）" },
    // Thu: c5 two jobs (gap > 5 min): 约 and 回
    { at: at("2026-11-05", "08:00"), conversationId: "c5", role: "user", text: "周六十点提醒我交房租" },
    { at: at("2026-11-05", "08:30"), conversationId: "c5", role: "user", text: "帮我回复 Acme 那封" },
    // outside the week
    { at: at("2026-10-20", "08:00"), conversationId: "c9", role: "user", text: "查一下" },
  ];
  for (const day of new Set(L.map((l) => l.at.slice(0, 10)))) await fs.writeFile(path.join(dir, "assistant", `${day}.jsonl`), log(L.filter((l) => l.at.slice(0, 10) === day)));
  await fs.mkdir(path.join(dir, "agents"), { recursive: true });
  await fs.writeFile(path.join(dir, "agents", "tasks.json"), JSON.stringify([
    { id: "t1", mode: "change", project: { id: "p", label: "speakingPractice", path: REPO + "/" }, conversationId: "c2", sessionId: "c2", question: "SECRET-Q", status: "done" },
    { id: "t2", mode: "change", project: { id: "q", label: "示例求职", path: "/Users/x/示例求职" }, conversationId: "c3", sessionId: "c3", question: "q", status: "done" },
    { id: "t3", mode: "read", project: { id: "p", label: "speakingPractice", path: REPO }, conversationId: "c1", sessionId: "c1", question: "q", status: "done" },
  ]));
  await fs.mkdir(path.join(dir, "actions"), { recursive: true });
  await fs.writeFile(path.join(dir, "actions", "log.jsonl"), [
    { at: at("2026-11-05", "08:01"), sessionId: "c5", action: "calendar_create", event: "executed" },
    { at: at("2026-11-02", "10:05"), sessionId: "c2", action: "agent_merge", event: "executed" }, // build → not counted
    { at: at("2026-11-05", "08:31"), sessionId: "c5", action: "mail_draft", event: "proposed" },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  await fs.mkdir(path.join(dir, "wiki", "days"), { recursive: true });
  await fs.writeFile(path.join(dir, "wiki", "days", "2026-11-01.json"), JSON.stringify({ date: "2026-11-01", summary: "", items: [], questions: [], created_at: "", answers: [{ question: "q1", answer: "SECRET-ANSWER", at: at("2026-11-03", "20:00") }, { question: "q0", answer: "old", at: at("2026-10-20", "20:00") }] }));
  await fs.writeFile(path.join(dir, "wiki", "audit.jsonl"), [{ at: at("2026-11-04", "21:00"), action: "conflict.resolve", slug: "x" }, { at: at("2026-11-04", "21:01"), action: "about.confirm", id: "a" }].map((l) => JSON.stringify(l)).join("\n") + "\n");
  return dir;
}

test("week: days with a non-build job, jobs by class (a conversation burst = one job), build conversations excluded and counted", async () => {
  const dir = await fixture();
  const w = await weekStats(dir, "2026-11-08", { repoRoot: REPO });
  assert.deepEqual(w.range, ["2026-11-02", "2026-11-08"]);
  assert.equal(w.jobDays, 3, "Mon (c1), Tue (c3), Thu (c5) — not Wed (practice only), not c2 (build)");
  assert.deepEqual(w.jobs, { 查: 1, 记: 1, 约: 1, 写: 0, 回: 1 });
  assert.equal(w.excludedConversations, 1);
  assert.deepEqual(w.actionsDone, { total: 1, byAction: { calendar_create: 1 } });
  assert.deepEqual(w.wikiAnswered, { dayQuestions: 1, conflicts: 1, aboutConfirmed: 1 });
});

test("wiki views: counts per route kind only (no slugs), per day", async () => {
  const dir = await fixture();
  await recordView(dir, "page", "2026-11-03");
  await recordView(dir, "page", "2026-11-03");
  await recordView(dir, "home", "2026-11-04");
  await recordView(dir, "day", "2026-11-04");
  await assert.rejects(recordView(dir, "secret-slug" as any, "2026-11-04"));
  const w = await weekStats(dir, "2026-11-08", { repoRoot: REPO });
  assert.deepEqual(w.wikiViews, { home: 1, page: 2, day: 1, story: 0, search: 0 });
  const raw = await fs.readFile(path.join(dir, "wiki", "views", "2026-11-03.json"), "utf8");
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["page"]);
});

test("the report text holds counts only — no conversation text, answers, slugs or ids", async () => {
  const dir = await fixture();
  const txt = formatWeek(await weekStats(dir, "2026-11-08", { repoRoot: REPO }));
  for (const w of ["SECRET", "c1", "c2", "Contoso", "Acme", "房租"]) assert.equal(txt.includes(w), false, w);
  assert.match(txt, /3 \/ 7/);
  assert.match(txt, /排除.*1/);
  assert.equal(/App|应用使用|Chrome/.test(txt), false, "no app-activity section");
});

test("weekly check (61 step 0): records already on disk are still read by the report — origins only, never the text", async () => {
  const dir = await fixture();
  const wd = path.join(dir, "wiki", "weeks");
  await fs.mkdir(wd, { recursive: true });
  const rec: WeekCheck = { week: "2026-11-02", created: at("2026-11-08", "10:00"), versions: [
    { at: at("2026-11-08", "10:01"), items: [{ text: "SECRET 查面试时间", origin: "jarvis" }, { text: "回 Contoso", origin: "jarvis" }, { text: "改简历", origin: "claude_code" }, { text: "订机票", origin: "browser" }, { text: "约牙医", origin: "phone" }] },
    { at: at("2026-11-09", "09:00"), items: [{ text: "x", origin: "jarvis" }, { text: "y", origin: "other" }, { text: "", origin: "other" }, { text: "", origin: "other" }, { text: "", origin: "other" }] },
  ] };
  await fs.writeFile(path.join(wd, "week-2026-11-02.json"), JSON.stringify(rec));
  assert.equal((await readWeekCheck(dir, "2026-11-02"))!.versions.length, 2, "both versions read back");
  const w = await weekStats(dir, "2026-11-08", { repoRoot: REPO });
  assert.deepEqual(w.weekCheck, { answered: true, fromJarvis: 1, origins: { jarvis: 1, claude_code: 0, browser: 0, phone: 0, other: 4 } }, "the latest version counts");
  assert.equal(JSON.stringify(w).includes("SECRET"), false, "free text never in the report");
  assert.match(formatWeek(w), /1 \/ 5 件从 Gohan 开始/);
  const none = formatWeek(await weekStats(dir, "2026-11-15", { repoRoot: REPO }));
  assert.match(none, /这周没有记录/);
  assert.equal(/打开维基|首页.*会出现/.test(none), false, "the CLI no longer sends anyone to the home to fill it in");
  assert.equal(ORIGINS.length, 5);
});

test("weekly check: kept 12 weeks — older records are removed (61 step 0: by the nightly, the same window as before)", async () => {
  const dir = await fixture();
  const wd = path.join(dir, "wiki", "weeks");
  await fs.mkdir(wd, { recursive: true });
  await fs.writeFile(path.join(wd, "week-2026-07-27.json"), "{}"); // 14 weeks before 2026-11-02
  await fs.writeFile(path.join(wd, "week-2026-08-17.json"), "{}"); // 11 weeks before
  await fs.writeFile(path.join(wd, "week-2026-11-02.json"), "{}"); // the week the home asked about on 2026-11-08 (it no longer creates it)
  await pruneWeekChecks(dir, "2026-11-08");
  const left = (await fs.readdir(wd)).sort();
  assert.deepEqual(left, ["week-2026-08-17.json", "week-2026-11-02.json"]);
});

test("weekly check retention (61 step 0): counted from the week the home last asked about — Sunday → this week, Monday–Saturday → last week", () => {
  assert.equal(retentionWeekFor("2026-11-08"), "2026-11-02", "Sunday → this week's Monday (as weekKeyFor did)");
  assert.equal(retentionWeekFor("2026-11-09"), "2026-11-02", "Monday → last week's Monday (as weekKeyFor did)");
  for (const d of ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"]) assert.equal(retentionWeekFor(d), "2026-11-02", d);
  assert.equal(retentionWeekFor("2026-11-15"), "2026-11-09", "the next Sunday moves it on");
});
