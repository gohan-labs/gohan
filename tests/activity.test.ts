import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TZ = "Asia/Shanghai"; // the helper's golden fixture was written in +08:00

const {
  attributeChrome, controlState, dayBounds, daySummary, deleteActivity, interpret, parseLines,
  readControl, readDay, retention, setControl, summarize, timeShare,
} = await import("../src/core/activity");
const { classifyApp, classifySite, isChrome } = await import("../src/core/activityMap");

// RFC-007 P2: raw helper events → segments → buckets → the day's numbers. Synthetic data only.

const FIXTURE = path.join(import.meta.dirname, "fixtures", "activity-selftest");
const at = (hms: string, day = "2026-10-30") => new Date(`${day}T${hms}+08:00`).getTime();
const iso = (hms: string, day = "2026-10-30") => `${day}T${hms}.000+08:00`;
const NOW = at("12:00:00", "2026-11-05");
async function actDir(files: Record<string, string> = {}) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "actn-"));
  await fs.mkdir(path.join(d, "raw"));
  for (const [n, c] of Object.entries(files)) await fs.writeFile(path.join(d, "raw", n), c);
  return d;
}
const lines = (...evs: object[]) => evs.map((e) => JSON.stringify(e)).join("\n") + "\n";

test("contract: the Swift selftest output reads into the expected numbers", async () => {
  const d = await actDir();
  for (const f of await fs.readdir(FIXTURE)) await fs.copyFile(path.join(FIXTURE, f), path.join(d, "raw", f));
  const s = await daySummary(d, "2026-10-30", { now: NOW });
  // Notes 3 s · WeChat 7+5 s · Mail 60 (idle grace) +60 +10 +10 +65 +60 (end = last sign of life + 60 s)
  assert.equal(s.recordedSeconds, 280);
  assert.deepEqual(s.buckets.邮件, { seconds: 265, sessions: 4 });
  assert.deepEqual(s.buckets.回, { seconds: 12, sessions: 0 }); // two 7 s / 5 s visits < 10 s
  assert.deepEqual(s.buckets.记, { seconds: 3, sessions: 0 });
  assert.equal(s.pausedSeconds, 6700); // 10:08:25 → 12:00:05
  assert.equal(s.switches, 4);
  assert.equal(s.appsUsed, 1); // only Mail had a ≥ 10 s stretch
  assert.equal(s.warnings, 0);
  const d31 = await daySummary(d, "2026-10-31", { now: NOW }); // carry Mail 00:00 → WeChat 00:00:30
  assert.deepEqual([d31.buckets.邮件?.seconds, d31.buckets.回?.seconds], [30, 120]);
  const d01 = await daySummary(d, "2026-11-01", { now: NOW });
  assert.equal(d01.recordedSeconds, 3660);
  assert.equal(d01.iconHidden, false);
});

test("segments: idle ends 60 s after the last input, a crash ends at the last sign of life (R8)", () => {
  const r = interpret(parseLines(lines(
    { t: iso("09:00:00"), ev: "start", v: 1 },
    { t: iso("09:00:00"), ev: "front", app: "com.apple.Notes", name: "Notes" },
    { t: iso("09:10:00"), ev: "idle", since: iso("09:04:00") },
    { t: iso("09:20:00"), ev: "active" },
    { t: iso("09:20:00"), ev: "front", app: "com.apple.mail", name: "Mail" },
    { t: iso("09:21:00"), ev: "hb" },
    { t: iso("09:30:00"), ev: "start", v: 1 }, // crashed after 09:21; restarted 09:30
  ), []), at("23:00:00"));
  assert.deepEqual(r.segments.map((s) => [s.app, (s.end - s.start) / 1000]), [["com.apple.Notes", 300], ["com.apple.mail", 120]]);
});

test("segments: small clock steps are clamped, big backwards jumps skipped", () => {
  const r = interpret(parseLines(lines(
    { t: iso("09:00:00"), ev: "front", app: "a", name: "A" },
    { t: iso("08:59:59"), ev: "front", app: "b", name: "B" }, // −1 s: clamped
    { t: iso("08:00:00"), ev: "front", app: "c", name: "C" }, // −1 h: skipped
    { t: iso("09:01:00"), ev: "off" },
  ), []), at("23:00:00"));
  assert.deepEqual(r.segments.map((s) => s.app), ["b"]);
  assert.equal(r.warnings.length, 1);
});

test("a day without a carry line is seeded from the day before, only if the helper was alive at midnight (R2)", async () => {
  const prev = lines({ t: iso("23:50:00", "2026-10-29"), ev: "front", app: "com.apple.Notes", name: "Notes" }, { t: iso("23:59:30", "2026-10-29"), ev: "hb" });
  const d = await actDir({ "2026-10-29.jsonl": prev, "2026-10-30.jsonl": lines({ t: iso("00:00:20"), ev: "hb" }, { t: iso("00:01:00"), ev: "off" }) });
  const r = await readDay(d, "2026-10-30", NOW);
  assert.deepEqual(r.segments.map((s) => [s.app, (s.end - s.start) / 1000]), [["com.apple.Notes", 60]]);
  const dead = await actDir({ "2026-10-29.jsonl": lines({ t: iso("20:00:00", "2026-10-29"), ev: "front", app: "x", name: "X" }), "2026-10-30.jsonl": lines({ t: iso("08:00:00"), ev: "hb" }) });
  assert.equal((await readDay(dead, "2026-10-30", NOW)).segments.length, 0);
});

test("days are DST-safe (London 2026-03-29 has 23 hours)", () => {
  const tz = process.env.TZ;
  process.env.TZ = "Europe/London";
  try {
    const [a, b] = dayBounds("2026-03-29");
    assert.equal((b - a) / 3600_000, 23);
  } finally {
    process.env.TZ = tz;
  }
});

test("Chrome: a visit made while paused never classifies time after resume (R3)", () => {
  const segs = [
    { app: "com.google.Chrome", name: "Chrome", start: at("10:00:00"), end: at("10:10:00") },
    { app: "com.google.Chrome", name: "Chrome", start: at("11:00:00"), end: at("11:10:00") },
  ];
  const paused = { t: at("10:30:00"), bucket: "邮件" as const };
  const p1 = attributeChrome(segs, [paused]);
  assert.deepEqual(p1.map((p) => p.bucket), ["Chrome 未分类", "Chrome 未分类"]);
  const p2 = attributeChrome(segs, [{ t: at("10:05:00"), bucket: "查" }, paused, { t: at("11:04:00"), bucket: "Jarvis" }]);
  assert.deepEqual(p2.map((p) => [p.bucket, (p.end - p.start) / 60000]), [["Chrome 未分类", 5], ["查", 5], ["查", 4], ["Jarvis", 6]]);
});


test("map: exact host or dot-bounded suffix, Jarvis by port, never javascript:", () => {
  assert.equal(classifySite("https://www.notion.so/page"), "记");
  assert.equal(classifySite("https://notion.so.evil.com/"), "其他网站");
  assert.equal(classifySite("https://evilnotion.so/"), "其他网站");
  assert.equal(classifySite("https://www.google.co.uk/search?q=x"), "查");
  assert.equal(classifySite("https://www.google.com/"), "其他网站");
  assert.equal(classifySite("https://google.com.evil.io/search"), "其他网站");
  assert.equal(classifySite("https://outlook.live.com/mail/0/"), "邮件");
  assert.equal(classifySite("https://outlook.live.com/calendar/0/"), "约");
  assert.equal(classifySite("http://localhost:4321/wiki"), "Jarvis");
  assert.equal(classifySite("http://localhost:3000/"), "其他网站");
  assert.equal(classifySite("javascript:alert(1)"), "其他网站");
  assert.equal(classifyApp("com.tencent.xinWeChat"), "回");
  assert.equal(classifyApp("com.apple.finder"), "系统");
  assert.equal(classifyApp("com.unknown.app"), "其他");
  assert.ok(isChrome("com.google.Chrome.app.abcdef") && !isChrome("com.google.Chromecast"));
});

test("summary: system UI not counted as apps; Chrome web apps count as Chrome and their names aren't kept (R11, R12)", () => {
  const seg = (app: string, name: string, a: string, b: string) => ({ app, name, start: at(a), end: at(b) });
  const r = { segments: [
    seg("com.apple.finder", "Finder", "09:00:00", "09:05:00"),
    seg("com.google.Chrome.app.xyz", "My Bank Web App", "09:05:00", "09:06:00"),
    seg("com.google.Chrome", "Google Chrome", "09:06:00", "09:07:00"),
    seg("com.apple.Notes", "Notes", "09:07:00", "09:07:01"), // 1 s fly-through: not a switch
    seg("com.google.Chrome", "Google Chrome", "09:07:01", "09:08:00"),
  ], paused: [], iconHidden: null, warnings: [], final: { kind: "off" as const, lastSeen: 0 }, exists: true };
  const s = summarize("2026-10-30", r, { visits: [], status: "ok" });
  assert.equal(s.appsUsed, 1);
  assert.deepEqual(s.apps!.map((a) => a.name), ["Google Chrome", "Notes"]);
  assert.ok(!JSON.stringify(s).includes("Bank"));
  assert.equal(s.switches, 1); // Finder → Chrome
  assert.equal(s.buckets["Chrome 未分类"]?.seconds, 179);
});

test("finished days are cached as aggregates only — no URLs, no timestamps", async () => {
  const d = await actDir({ "2026-10-30.jsonl": lines(
    { t: iso("10:00:00"), ev: "start", v: 1 }, { t: iso("10:00:00"), ev: "front", app: "com.google.Chrome", name: "Google Chrome" }, { t: iso("10:10:00"), ev: "off" },
  ) });
  const chrome = async () => ({ visits: [{ t: at("10:00:00"), bucket: "查" as const }], status: "ok" as const });
  const s = await daySummary(d, "2026-10-30", { now: NOW, chrome });
  assert.deepEqual(s.buckets.查, { seconds: 600, sessions: 1 });
  const cached = await fs.readFile(path.join(d, "days", "2026-10-30.json"), "utf8");
  assert.ok(!/http|T\d\d:\d\d/.test(cached));
  assert.equal((await fs.stat(path.join(d, "days", "2026-10-30.json"))).mode & 0o777, 0o600);
});

test("retention: raw > 30 days deleted, old summaries keep buckets but lose the app list; delete day / all", async () => {
  const d = await actDir({ "2026-09-01.jsonl": "{}\n", "2026-10-20.jsonl": "{}\n" });
  await fs.mkdir(path.join(d, "days"));
  await fs.writeFile(path.join(d, "days", "2026-09-01.json"), JSON.stringify({ v: 1, buckets: { 查: { seconds: 5, sessions: 0 } }, apps: [{ id: "x", name: "X", seconds: 5 }] }));
  await retention(d, NOW);
  assert.deepEqual(await fs.readdir(path.join(d, "raw")), ["2026-10-20.jsonl"]);
  const old = JSON.parse(await fs.readFile(path.join(d, "days", "2026-09-01.json"), "utf8"));
  assert.equal(old.apps, undefined);
  assert.deepEqual(old.buckets, { 查: { seconds: 5, sessions: 0 } });
  await deleteActivity(d, "2026-10-20");
  assert.deepEqual(await fs.readdir(path.join(d, "raw")), []);
  await deleteActivity(d, "all");
  assert.deepEqual(await fs.readdir(path.join(d, "days")), []);
  await assert.rejects(deleteActivity(d, "../x"), /bad day/);
});

test("control: invalid = off, pause today ends at local midnight", async () => {
  const d = await actDir();
  assert.equal(controlState(await readControl(d)), "off");
  await fs.writeFile(path.join(d, "control.json"), "{oops");
  assert.equal(controlState(await readControl(d)), "off");
  const now = at("15:00:00");
  await setControl(d, "pauseToday", "cli", now);
  const c = await readControl(d);
  assert.equal(Date.parse(c.pausedUntil!), at("00:00:00", "2026-10-31"));
  assert.equal(controlState(c, now), "paused");
  assert.equal(controlState(c, at("00:00:01", "2026-10-31")), "on");
  assert.equal((await fs.stat(path.join(d, "control.json"))).mode & 0o777, 0o600);
});

test("time share (R1): Jarvis-in-front vs job apps elsewhere, a separate metric", () => {
  const day = (b: object) => ({ buckets: b }) as any;
  assert.deepEqual(timeShare([day({ Jarvis: { seconds: 600, sessions: 1 }, 邮件: { seconds: 900, sessions: 2 }, 编程: { seconds: 9999, sessions: 1 } })]), { jarvis: 600, elsewhere: 900, pct: 40 });
});

test("install (stubbed launchctl): plist keys + absolute paths, recording switched on, waits for the helper; uninstall cleans up", async () => {
  const { install, uninstall, plistXml, plistPath, agentStatus } = await import("../src/core/activityInstall");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "inst-"));
  const p = { binDir: path.join(root, "bin & co"), actDir: path.join(root, "activity"), agentsDir: path.join(root, "LaunchAgents"), uid: 501 };
  const calls: string[][] = [];
  const launchctl = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "bootstrap") { // pretend launchd started the helper
      const day = new Date().toLocaleDateString("sv-SE");
      await fs.writeFile(path.join(p.actDir, "raw", `${day}.jsonl`), lines({ t: new Date().toISOString(), ev: "start", v: 1 }));
    }
    return { ok: args[0] !== "print", out: "" };
  };
  assert.deepEqual(await install(p, launchctl, { build: false }), { ok: true });
  const x = await fs.readFile(plistPath(p), "utf8");
  assert.equal(x, plistXml(p));
  assert.ok(x.includes("bin &amp; co/AppActivity.app/Contents/MacOS/app-activity"));
  assert.ok(x.includes("<key>LimitLoadToSessionType</key><string>Aqua</string>") && x.includes("<key>ThrottleInterval</key><integer>30</integer>"));
  assert.ok(!x.includes("ProcessType")); // R15
  assert.deepEqual(calls.map((c) => c[0]), ["bootout", "bootstrap"]);
  assert.equal(controlState(await readControl(p.actDir)), "on");
  assert.deepEqual(await agentStatus(p, launchctl), { loaded: false });
  await uninstall(p, launchctl, { deleteData: true });
  await assert.rejects(fs.stat(plistPath(p)));
  assert.equal(controlState(await readControl(p.actDir)), "off");
  assert.deepEqual(await fs.readdir(path.join(p.actDir, "raw")), []);
  assert.throws(() => plistXml({ ...p, actDir: "relative" }), /absolute/);
});
