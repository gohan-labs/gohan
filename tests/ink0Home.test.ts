import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { ConsentStore } from "../src/core/sources";
import { JsonWikiStore } from "../src/core/wikiStore";
import { retentionWeekFor } from "../src/core/week";

// docs/gohan/61 step 0 (烂笔头首页收口), against the REAL entry points — each its own process, a temp HOME and data folder
// with fictional data, no keys, agents / Google / mail off, never port 4321:
//   1. the scheduled nightly (`src/nightly.ts --scheduled`, what launchd runs) removes 「这周的 5 件事」 records past 12 weeks
//      and keeps the rest — switched off in the config, so it stops before reading any source;
//   2. the server on a fixed Sunday and a fixed Monday (test-only clock, tests/e2e/fixed_now.mjs): opening the home creates
//      no weekly-check record and sends none; the removed routes (7-day line, weekly-check save, baseline tally) answer 404;
//      `seedable` says whether 「从你以前的记录生成」 would import anything, and is left out once a day page exists.
// DOES NOT PROVE: launchd really starting the job at 23:00, or the page drawing these (tests/e2e/ink0_home_ui.py).

const ROOT = path.join(import.meta.dirname, "..");
const procs: ChildProcess[] = [];
const dirs: string[] = [];
after(async () => {
  for (const p of procs) p.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ink0-"))); dirs.push(d); return d; };
const isoDay = (day: string, n: number) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const baseEnv = (dir: string, data: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), SP_DATA_DIR: data,
  CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" });

test("61 step 0: the scheduled nightly removes weekly-check records older than 12 weeks and keeps the 12 weeks", async () => {
  const dir = await tmp();
  const data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: false }); // stops before any source is read
  const today = new Date().toLocaleDateString("sv-SE");
  const ref = retentionWeekFor(today);
  const wd = path.join(data, "wiki", "weeks");
  await fs.mkdir(wd, { recursive: true });
  const name = (weeksBack: number) => `week-${isoDay(ref, -7 * weeksBack)}.json`;
  for (const n of [13, 12, 11, 0]) await fs.writeFile(path.join(wd, name(n)), "{}");
  await fs.writeFile(path.join(wd, "notes.txt"), "not a week record"); // only week-<date>.json is ever removed
  const out = execFileSync(process.execPath, ["--import", "tsx", "src/nightly.ts", "--scheduled"], { cwd: ROOT, env: baseEnv(dir, data), encoding: "utf8", timeout: 50_000 });
  assert.match(out, /scheduled run/);
  assert.match(out, /paused \(switched off\) — nothing read/, "switched off: nothing read");
  const left = (await fs.readdir(wd)).sort();
  assert.deepEqual(left, [name(11), name(0), "notes.txt"].sort(), "13 and 12 weeks back removed; 11 weeks back and this one kept");
});

test("61 post-review S3-1: a week record that can't be removed (a folder named like one) doesn't stop the scheduled night", async () => {
  const dir = await tmp();
  const data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: false });
  const wd = path.join(data, "wiki", "weeks");
  await fs.mkdir(path.join(wd, "week-2020-01-01.json"), { recursive: true }); // fs.rm without recursive → EISDIR
  await fs.writeFile(path.join(wd, "week-2020-01-06.json"), "{}");
  const out = execFileSync(process.execPath, ["--import", "tsx", "src/nightly.ts", "--scheduled"], { cwd: ROOT, env: baseEnv(dir, data), encoding: "utf8", timeout: 50_000 });
  assert.match(out, /scheduled run/);
  assert.match(out, /paused \(switched off\) — nothing read/, "the run went on past the housekeeping");
  assert.deepEqual((await fs.readdir(wd)).sort(), ["week-2020-01-01.json"], "the folder stays, the other old record still goes");
});

const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
async function server(now: string, extra: NodeJS.ProcessEnv = {}) {
  const dir = await tmp();
  const data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  const port = await freePort();
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/e2e/fixed_now.mjs", "src/server/index.ts"], { cwd: ROOT, env: { ...baseEnv(dir, data), PORT: String(port), GOHAN_TEST_NOW: now, ...extra }, stdio: "ignore" });
  procs.push(proc);
  let cookie = "";
  for (let i = 0; i < 300 && !cookie; i++) {
    try { const r = await fetch(url + "/ink"); if (r.ok) cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; } catch {}
    if (!cookie) await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const api = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(url + p, { method, headers: { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as any };
  };
  return { dir, data, api };
}

for (const [label, now] of [["Sunday", "2026-12-13T10:00:00"], ["Monday", "2026-12-14T10:00:00"]] as const) {
  test(`61 step 0: on a ${label} opening the home creates no weekly-check record and sends none; removed routes are 404`, async () => {
    const { data, api } = await server(now);
    const home = await api("GET", "/api/wiki");
    assert.equal(home.status, 200);
    assert.equal("weekCheck" in home.json, false, "no 「这周的 5 件事」 in the home data");
    assert.equal("weekOrigins" in home.json, false);
    assert.equal(await fs.stat(path.join(data, "wiki", "weeks")).then(() => true, () => false), false, "no wiki/weeks record created");
    assert.equal((await api("GET", "/api/wiki/habit")).status, 404, "the 7-day line's route is gone");
    assert.equal((await api("POST", "/api/wiki/week", { week: "2026-12-07", items: [] })).status, 404, "the weekly-check save is gone");
    assert.equal((await api("GET", "/api/baseline")).status, 404, "the baseline tally's route is gone");
    assert.equal(await fs.stat(path.join(data, "wiki", "weeks")).then(() => true, () => false), false, "still nothing written");
  });
}

test("61 step 0: `seedable` is true only when the seed would import something, and is left out once a day page exists", async () => {
  const outside = await tmp();
  const repo = path.join(outside, "repo");
  const { data, api } = await server("2026-12-11T10:00:00", { WIKI_REPOS: `搬家清单=${repo}` });
  assert.equal((await api("GET", "/api/wiki")).json.seedable, false, "nothing linked, no practice → false");
  await fs.mkdir(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: outside, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  await fs.writeFile(path.join(repo, "a.txt"), "x\n");
  git("add", "a.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "first");
  assert.equal((await api("GET", "/api/wiki")).json.seedable, false, "a repo with commits that isn't linked → false (consent first)");
  await new ConsentStore(data).decideOne(`proj:${path.resolve(repo)}`, "搬家清单", true);
  assert.equal((await api("GET", "/api/wiki")).json.seedable, true, "linked and has commits → true");
  await new JsonWikiStore(path.join(data, "wiki")).saveDay({ date: "2026-12-10", summary: "", items: [], questions: [], created_at: "", answers: [{ question: "q", answer: "a", at: "2026-12-10T20:00:00" }] });
  assert.equal((await api("GET", "/api/wiki")).json.seedable, true, "a day holding only answers is not a day to show");
  await new JsonWikiStore(path.join(data, "wiki")).upsertPage({ title: "搬家", type: "topic", summary: "找房子" }, "fixture");
  assert.equal("seedable" in (await api("GET", "/api/wiki")).json, false, "a topic page already there → not computed (post-review S3-4)");
  await fs.rm(path.join(data, "wiki", "pages"), { recursive: true, force: true });
  assert.equal((await api("GET", "/api/wiki")).json.seedable, true, "topic page gone → computed again");
  await new JsonWikiStore(path.join(data, "wiki")).saveDay({ date: "2026-12-10", summary: "", items: [{ id: "i1", kind: "did", text: "看房", sources: ["chat:1"] }], questions: [], created_at: "", answers: [] });
  assert.equal("seedable" in (await api("GET", "/api/wiki")).json, false, "a day to show → not computed");
});
