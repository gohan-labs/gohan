import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { JsonWikiStore, pendingId, type DayReview, type WikiPage } from "../src/core/wikiStore";
import { weekDays, weekOf } from "../src/core/weeklyPatterns";

// Merge review S3 (11-24): the new wiki / nightly routes against the REAL server (no mocks) — its own process on a free
// port (never 4321), a temp HOME and data folder with fictional data, no keys, agents / Google / mail off. Requests go as
// the page sends them: session cookie from /wiki, same origin, JSON. Proves: /api/wiki/pattern (keep, reject, undo, bad
// input → 400), /api/wiki/close by slug, /api/wiki/pending-done, the two /api/nightly switches, the weekly card hiding a
// pattern whose evidence is gone, and 心情和生活 appearing only once chosen — with only the quoted words. 61 step 7: GET
// /api/wiki/week (no-store, its field list, a rejected line without words, off) and no feeling pattern while weekly is off.

const ROOT = path.join(import.meta.dirname, "..");
let dir = "", url = "", cookie = "", proc: ChildProcess | null = null;
const today = new Date().toLocaleDateString("sv-SE");
const addDays = (n: number) => { const d = new Date(`${today}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const lastWeek = weekOf(addDays(-7));
const [mon, , wed] = weekDays(lastWeek);

const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
const api = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(url + p, { method, headers: { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-api-"));
  const data = path.join(dir, "data");
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  const wiki = new JsonWikiStore(path.join(data, "wiki"));
  // two days of last week, a felt line quoted with “”, a story with an open close question, a project with an asked 等我处理
  const item = (id: string, text: string, kind: DayReview["items"][number]["kind"], extra = {}) => ({ id, text, kind, sources: ["chat:1"], ...extra });
  await wiki.saveDay({ date: mon!, summary: "", answers: [], questions: [], created_at: "", items: [item("i_a", "作者面试后很沮丧，觉得自己不行，说“好累”", "felt", { verbatim: true })] } as DayReview);
  await wiki.saveDay({ date: wed!, summary: "", answers: [], questions: [], created_at: "", items: [item("i_b", "作者说「又累了」", "felt", { verbatim: true })] } as DayReview);
  await wiki.saveDay({ date: addDays(-1), summary: "", answers: [], questions: [], created_at: "", items: [item("i_y", "作者面试后很沮丧，觉得自己不行，说“好累”", "felt", { verbatim: true })] } as DayReview); // within 7 days, “” quotes
  await wiki.upsertPage({ title: "求职", type: "project", origin: "seed", pending: [{ date: mon!, text: "补完作品集", sources: ["chat:1"] }] }, "fixture");
  const pid = pendingId("求职", "补完作品集");
  await wiki.askPendingDone("求职", pid, today, `nightly:${today}`);
  const story: WikiPage = { slug: "搬家", title: "搬家", type: "story", status: "active", summary: "", summaryProvenance: "inferred", summarySources: [], timeline: [], links: [], created_at: "", updated_at: "",
    beats: [{ id: "b1", date: mon!, itemId: "i_a", text: "看房", sources: ["chat:1"], provenance: "inferred" }] };
  await writeJsonAtomic(path.join(data, "wiki", "pages", "搬家.json"), story);
  await wiki.proposeClose("搬家", { kind: "dormant", reason: "21 天没有新进展", items: [], proposedAt: today, status: "open", origin: `nightly:${today}` });
  await wiki.saveDay({ date: today, summary: "", items: [], answers: [], created_at: "", questions: [
    { id: "q_close", date: today, kind: "close", slug: "搬家", text: "「搬家」21 天没有新进展。要把这条故事线收起来吗？", expiresAt: addDays(7) },
    { id: "q_pend", date: today, kind: "pending", slug: "求职", pendingId: pid, text: "「求职」的待办「补完作品集」看起来已经完成了。要关掉吗？", expiresAt: addDays(7) }] } as DayReview);
  // 61 step 7: the weekly card checks each item against the day's stored records (the author's own line here)
  for (const date of [mon!, wed!]) await writeJsonAtomic(path.join(data, "wiki", "traces", `${date}.json`), { date, collectedAt: "", sources: [], traces: [{ id: "chat:1", source: "assistant", at: `${date}T10:00:00Z`, text: "author said: 好累", untrusted: false }] });
  const pt = (id: string, kind: string, ev: string[]) => ({ id, kind, text: id, evidence: ev.map((x, n) => ({ date: n ? wed! : mon!, itemId: x })), provenance: "inferred", status: "open", origin: `weekly:${lastWeek}` });
  await writeJsonAtomic(path.join(data, "wiki", "patterns", `${lastWeek}.json`), { week: lastWeek, status: "done", attempts: 1, runId: "r", model: "m", created_at: "",
    patterns: [pt("FEELING", "recurring-feeling", ["i_a", "i_b"]), pt("OTHER", "other", ["i_a", "i_b"]), pt("GONE-EVIDENCE", "other", ["i_a", "i_gone"])] });

  const port = await freePort();
  assert.notEqual(port, 4321);
  url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), PORT: String(port), SP_DATA_DIR: data,
    CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
  await fs.mkdir(env.HOME!, { recursive: true });
  proc = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: ROOT, env, stdio: "ignore" });
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(url + "/wiki"); cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; if (r.ok && cookie) break; } catch {}
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
});
after(async () => {
  proc?.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  await fs.rm(dir, { recursive: true, force: true });
});

test("weekly card: a pattern whose evidence is gone is not shown", async () => {
  const w = (await api("GET", "/api/wiki")).json.weekly.weeks.find((x: any) => x.week === lastWeek);
  assert.deepEqual(w.patterns.map((p: any) => p.id), ["FEELING", "OTHER"]);
});

test("/api/wiki/pattern: bad input → 400; keep; reject then undo", async () => {
  assert.equal((await api("POST", "/api/wiki/pattern", { week: "W1", id: "OTHER", answer: "keep" })).status, 400);
  assert.equal((await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "OTHER", answer: "maybe" })).status, 400);
  const kept = await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "FEELING", answer: "keep" });
  assert.equal(kept.json.patterns.find((p: any) => p.id === "FEELING").status, "kept");
  assert.equal((await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "OTHER", answer: "reject" })).json.patterns.find((p: any) => p.id === "OTHER").status, "rejected");
  assert.equal((await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "OTHER", answer: "undo" })).json.patterns.find((p: any) => p.id === "OTHER").status, "open");
});

test("/api/wiki/close by slug puts the story away and answers its question; /api/wiki/pending-done closes the 等我处理", async () => {
  const closed = await api("POST", "/api/wiki/close", { slug: "搬家", accept: true });
  assert.equal(closed.json.status, "done");
  const pend = await api("POST", "/api/wiki/pending-done", { date: today, questionId: "q_pend", accept: true });
  assert.equal(pend.json.pending.find((q: any) => q.text === "补完作品集").status, "done");
  const day = (await api("GET", `/api/wiki/day?date=${today}`)).json;
  assert.deepEqual(day.answers.map((a: any) => [a.questionId, a.answer]).sort(), [["q_close", "收起"], ["q_pend", "已完成"]]);
});

test("/api/nightly switches: weekly off / on; 心情和生活 only once chosen, quoted words only", async () => {
  assert.equal((await api("POST", "/api/nightly", { action: "weekly_off" })).status, 200);
  assert.equal((await api("GET", "/api/nightly")).json.weeklyPatterns, false);
  await api("POST", "/api/nightly", { action: "weekly_on" });
  assert.equal((await api("GET", "/api/nightly")).json.weeklyPatterns, true);
  assert.equal((await api("GET", "/api/wiki")).json.lifeSide, undefined); // not chosen yet
  await api("POST", "/api/nightly", { action: "home_mood_on" });
  const life = (await api("GET", "/api/wiki")).json.lifeSide;
  assert.ok(life.felt.some((f: any) => f.text === "「好累」"), JSON.stringify(life.felt)); // never the review's 沮丧 framing
  assert.ok(!JSON.stringify(life).includes("沮丧"));
  await api("POST", "/api/nightly", { action: "home_mood_off" });
  assert.equal((await api("GET", "/api/wiki")).json.lifeSide, undefined);
});

test("re-review S3-5: the new routes refuse a request without the session cookie, and a cross-site one", async () => {
  const post = (headers: Record<string, string>) => fetch(url + "/api/wiki/pattern", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ week: lastWeek, id: "OTHER", answer: "reject" }) });
  const refused = (st: number) => st === 401 || st === 403;
  assert.ok(refused((await post({ origin: url, "sec-fetch-site": "same-origin" })).status)); // no cookie
  assert.ok(refused((await post({ cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status));
  for (const p of ["/api/wiki/close", "/api/wiki/pending-done", "/api/nightly"]) {
    const r = await fetch(url + p, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ slug: "搬家", accept: true, action: "weekly_off" }) });
    assert.ok(refused(r.status), `${p}: ${r.status}`);
  }
  // nothing changed by the refused requests
  assert.notEqual((await api("GET", "/api/wiki")).json.weekly.weeks.find((x: any) => x.week === lastWeek).patterns.find((p: any) => p.id === "OTHER").status, "rejected");
  assert.equal((await api("GET", "/api/nightly")).json.weeklyPatterns, true);
});

test("re-review S3-5: a date that is not YYYY-MM-DD never reaches the file system (no path escape, nothing written)", async () => {
  const outside = path.join(dir, "data", "outside.json");
  await fs.writeFile(outside, JSON.stringify({ date: "x", items: [], questions: [{ id: "q_x", kind: "pending", slug: "求职", pendingId: "p" }], answers: [] }));
  // days live in <data>/wiki/days — "../../outside" would be <data>/outside.json (the decoy above)
  for (const date of ["../../outside", "2026-01-01/../../../outside", "../outside", "%2e%2e%2f%2e%2e%2foutside"]) {
    const r1 = await api("POST", "/api/wiki/pending-done", { date, questionId: "q_x", accept: true });
    const r2 = await api("POST", "/api/wiki/close", { date, questionId: "q_x", accept: true });
    const r3 = await api("GET", `/api/wiki/day?date=${encodeURIComponent(date)}`);
    for (const r of [r1, r2]) assert.ok(r.status >= 400, `${date}: ${r.status}`);
    assert.ok(r3.status >= 400 || r3.json === null || !JSON.stringify(r3.json).includes("q_x"), `${date}: day read ${r3.status}`);
  }
  assert.ok(!(await fs.readFile(outside, "utf8")).includes("answers\":[{"), "the outside file was not answered into");
});

test("61 step 7: GET /api/wiki/week — no-store, only the listed fields, a rejected line without words; weekly off → off, and 心情和生活 has no pattern", async () => {
  const get = async () => { const r = await fetch(url + "/api/wiki/week", { headers: { cookie } }); return { cc: r.headers.get("cache-control"), status: r.status, json: await r.json() as any }; };
  let r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.cc, "no-store");
  assert.deepEqual(Object.keys(r.json).sort(), ["from", "lines", "state", "to", "week"], "ready: no say");
  assert.deepEqual([r.json.week, r.json.state, r.json.from, r.json.to], [lastWeek, "ready", mon, weekDays(lastWeek)[6]]);
  assert.deepEqual(r.json.lines, [{ text: "FEELING", days: [mon, wed], pid: "FEELING" }, { text: "OTHER", days: [mon, wed], pid: "OTHER" }]); // GONE-EVIDENCE: its item is gone
  await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "OTHER", answer: "reject" });
  r = await get();
  assert.deepEqual(r.json.lines[1], { text: "", days: [], pid: "OTHER", undoable: true });
  await api("POST", "/api/wiki/pattern", { week: lastWeek, id: "OTHER", answer: "undo" });
  // security S2-4: weekly off while 心情和生活 is chosen → no feeling pattern there, and the block says off
  await api("POST", "/api/nightly", { action: "home_mood_on" });
  assert.ok((await api("GET", "/api/wiki")).json.lifeSide.patterns.some((p: any) => p.text === "FEELING"), "on: the feeling pattern is there");
  await api("POST", "/api/nightly", { action: "weekly_off" });
  assert.deepEqual((await api("GET", "/api/wiki")).json.lifeSide.patterns, []);
  r = await get();
  assert.deepEqual([r.json.state, r.json.say, r.json.lines], ["off", "每周找规律关着（设置 · 记忆）。", []], "B3 §6.3/§6.7: off carries its sentence");
  assert.deepEqual(Object.keys(r.json).sort(), ["from", "lines", "say", "state", "to", "week"]);
  await api("POST", "/api/nightly", { action: "weekly_on" });
  await api("POST", "/api/nightly", { action: "home_mood_off" });
  assert.equal((await get()).json.state, "ready");
});
