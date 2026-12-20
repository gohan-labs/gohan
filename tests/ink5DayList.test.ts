import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

// docs/gohan/61 step 5: `dayList` on GET /api/wiki — the dates of the left column — against the REAL server: its own
// process, a temp HOME and data folder with fictional data, no keys, agents / Google / mail off, never port 4321.
// PROVES: eight days that are not next to each other are all listed (the 8th too), newest first; a day holding only the
// person's answers is not; a broken day file is not and the request still answers 200; every entry is a bare date (no
// state, count, source or exclusion); an unreadable nightly config doesn't change it; `seedable` is judged on every day.
// DOES NOT PROVE: the page drawing them (tests/e2e/ink5_three_col_ui.py).

const ROOT = path.join(import.meta.dirname, "..");
const procs: ChildProcess[] = [];
const dirs: string[] = [];
after(async () => {
  for (const p of procs) p.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ink5-"))); dirs.push(d); return d; };
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });

async function server() {
  const dir = await tmp();
  const data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  const port = await freePort();
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), SP_DATA_DIR: data, PORT: String(port),
    CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
  procs.push(spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: ROOT, env, stdio: "ignore" }));
  let cookie = "";
  for (let i = 0; i < 300 && !cookie; i++) {
    try { const r = await fetch(url + "/ink"); if (r.ok) cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; } catch {}
    if (!cookie) await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const get = async (p: string) => { const r = await fetch(url + p, { headers: { cookie, "sec-fetch-site": "same-origin" } }); return { status: r.status, json: (await r.json().catch(() => null)) as any }; };
  return { data, get, wiki: new JsonWikiStore(path.join(data, "wiki")) };
}
const day = (date: string, items = 1, answers: DayReview["answers"] = []): DayReview =>
  ({ date, summary: items ? `${date} 的一天` : "", items: Array.from({ length: items }, (_, i) => ({ id: `i_${date}_${i}`, kind: "did" as const, text: "看房", sources: [`chat:${date}:${i}`] })),
    questions: [], answers, created_at: `${date}T23:05:00`, status: "done" } as DayReview);

const EIGHT = ["2026-12-11", "2026-12-08", "2026-11-30", "2026-10-02", "2026-06-15", "2026-01-03", "2025-09-20", "2024-02-29"];

test("61 step 5: dayList has every written day (8 not next to each other), newest first, dates only; not an answers-only day or a broken file", async () => {
  const { data, get, wiki } = await server();
  for (const d of [...EIGHT].reverse()) await wiki.saveDay(day(d));
  await wiki.saveDay(day("2026-12-10", 0, [{ question: "周六几点看房？", answer: "上午十点", at: "2026-12-10T20:00:00" }]));
  await fs.writeFile(path.join(data, "wiki", "days", "2026-12-09.json"), "{ not json");
  const r = await get("/api/wiki");
  assert.equal(r.status, 200, "a broken day file doesn't take the home down");
  assert.deepEqual(r.json.dayList, EIGHT, "all eight, the 8th too, newest first; not the answers-only day, not the broken file");
  assert.equal(r.json.days.length, 7, "the full day pages sent stay the newest 7 (unchanged)");
  for (const e of r.json.dayList) assert.ok(typeof e === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e), `a bare date: ${JSON.stringify(e)}`);
});

test("61 step 5: an unreadable nightly config leaves dayList as it is; seedable is judged on every day", async () => {
  const { data, get, wiki } = await server();
  // the newest 7 days hold only answers; a real day is older than them
  await wiki.saveDay(day("2026-11-01"));
  for (let n = 1; n <= 7; n++) { const d = `2026-12-0${n}`; await wiki.saveDay(day(d, 0, [{ question: "q", answer: "a", at: `${d}T20:00:00` }])); }
  const before = await get("/api/wiki");
  assert.deepEqual(before.json.dayList, ["2026-11-01"]);
  assert.equal("seedable" in before.json, false, "a day to show (older than the newest 7) → the first-page offer isn't computed");
  await fs.writeFile(path.join(data, "nightly", "config.json"), "{ not json");
  const after = await get("/api/wiki");
  assert.equal(after.status, 200);
  assert.deepEqual(after.json.dayList, ["2026-11-01"], "the config isn't read for the list");
});
