import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";

// 32 §2 (WP-M round 2): the same-page routes against the REAL server (no mocks) — its own process on a free port (never
// 4321), a temp HOME and data folder with fictional data, no keys, agents / Google / mail off; requests as the page sends
// them (session cookie, same origin, JSON). Proves: GET /api/wiki gives a same-question both titles (its buttons name
// them); POST /api/wiki/same rejects a bad choice, 「不是」 / 「是，叫 B」 do what they say; an old link opens the merged
// page (redirectedFrom, merges with canUndo); POST /api/wiki/same/undo splits them again; no cookie / cross-site → refused
// and nothing changed. Does NOT prove the buttons' look (no browser here).

const ROOT = path.join(import.meta.dirname, "..");
let dir = "", url = "", cookie = "", proc: ChildProcess | null = null, data = "";
const today = new Date().toLocaleDateString("sv-SE");
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
const api = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: url, "sec-fetch-site": "same-origin" }) => {
  const r = await fetch(url + p, { method, headers: { ...headers, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
const pg = (slug: string, title: string, sources: string[]): WikiPage => ({ slug, title, type: "project", summary: "", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
  timeline: sources.map((s, n) => ({ id: `e_${slug}${n}`, date: `2026-05-0${n + 1}`, text: `${title} ${n}`, provenance: "inferred" as const, sources: [s] })) });

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-same-"));
  data = path.join(dir, "data");
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  const pages = path.join(data, "wiki", "pages");
  for (const p of [pg("官网", "官网", ["git:w:1", "git:w:2", "git:w:3"]), pg("gohan-网站", "Gohan 网站", ["git:w:1", "git:w:2"]), pg("甲", "甲", ["r:1"]), pg("乙", "乙", ["r:2"])]) await writeJsonAtomic(path.join(pages, `${p.slug}.json`), p);
  const wiki = new JsonWikiStore(path.join(data, "wiki"));
  await wiki.saveDay({ date: today, summary: "", items: [], answers: [], created_at: "", questions: [
    { id: "q_same", date: today, kind: "same", slug: "官网", other: "gohan-网站", text: "「官网」和「Gohan 网站」是不是同一件事？", sources: ["git:w:1"] },
    { id: "q_no", date: today, kind: "same", slug: "甲", other: "乙", text: "「甲」和「乙」是不是同一件事？", sources: ["r:1"] }] } as DayReview);
  // 33 §2: a project whose open 等我处理 looks done (its item on 2099-01-02), and one whose item is gone
  await writeJsonAtomic(path.join(pages, "tally.json"), { ...pg("tally", "tally", ["r:5", "r:6"]), summary: "账本工具", pending: [
    { id: "p_tz", date: "2099-01-01", text: "下周考虑换成带时区的类型", sources: ["r:5"], status: "open", addedAt: "", doneAsk: { at: "2099-01-02", origin: "nightly:2099-01-02", status: "open", item: { date: "2099-01-02", itemId: "i_sub" } } },
    { id: "p_gone", date: "2099-01-01", text: "别的", sources: ["r:5"], status: "open", addedAt: "", doneAsk: { at: "2099-01-02", origin: "nightly:2099-01-02", status: "open", item: { date: "2099-01-02", itemId: "i_nope" } } }] });
  // review r3-2: thin pages, one with an open conflict and one a question waits on — neither folded
  await writeJsonAtomic(path.join(pages, "丙.json"), { ...pg("丙", "丙", ["r:7"]), conflicts: [{ id: "c_1", target: "summary", was: "", now: "新", sources: ["r:7"], date: today, status: "open" }] });
  await writeJsonAtomic(path.join(pages, "丁.json"), pg("丁", "丁", ["r:8"]));
  await wiki.saveDay({ date: "2099-01-03", summary: "", items: [], answers: [], created_at: "", questions: [{ id: "q_tomb", date: "2099-01-03", kind: "tombstone", slug: "丁", text: "要恢复吗？", sources: ["r:8"] }] } as DayReview);
  // 33 §1: an open question a later day's item looks like the answer to (and one whose item is gone)
  await wiki.saveDay({ date: "2099-01-02", summary: "", items: [{ id: "i_sub", text: "向大会提交了投稿", kind: "did", sources: ["r:3"] }, { id: "i_wd", text: "撤回了 Pinecrest 的申请", kind: "decided", sources: ["r:3"] }], answers: [], created_at: "", questions: [] } as DayReview);
  await wiki.saveDay({ date: "2099-01-01", summary: "", items: [], answers: [], created_at: "", questions: [
    { id: "q_looks", date: "2099-01-01", kind: "open", text: "投稿交上了吗？", sources: ["r:3"], answeredBy: { date: "2099-01-02", itemId: "i_sub", origin: "nightly:2099-01-02", status: "open", at: "" } },
    { id: "q_gone", date: "2099-01-01", kind: "open", text: "别的问题？", sources: ["r:3"], answeredBy: { date: "2099-01-02", itemId: "i_nope", origin: "nightly:2099-01-02", status: "open", at: "" } },
    // 34 §1: a question whose premise is gone
    { id: "q_moot", date: "2099-01-01", kind: "open", text: "Pinecrest 二面的结果有消息了吗？", sources: ["r:3"], answeredBy: { date: "2099-01-02", itemId: "i_wd", origin: "nightly:2099-01-02", status: "open", at: "", kind: "moot" } }] } as DayReview);
  // 34 §3: a page whose summary (written 2099-01-01) is older than its records: an entry + a related pointer to the same
  // item (counted once), a related pointer of its own, one whose item is gone, and one on the summary's own day
  await writeJsonAtomic(path.join(pages, "作品集.json"), { ...pg("作品集", "作品集", []), type: "topic", summary: "再改第二个案例", summaryOrigin: "nightly:2099-01-01",
    timeline: [{ id: "e_w", date: "2099-01-02", text: "x", provenance: "inferred", sources: ["r:3"], itemRef: { date: "2099-01-02", itemId: "i_wd" } }, { id: "e_del", date: "2099-01-02", text: "y", provenance: "inferred", sources: ["r:3"], deleted: true }],
    related: [{ date: "2099-01-02", itemId: "i_wd" }, { date: "2099-01-02", itemId: "i_sub" }, { date: "2099-01-02", itemId: "i_nope" }, { date: "2099-01-01", itemId: "i_old" }] });
  // review S3-1: a page with one conflict question asked for two conflicts (one folded) — 「1 处待你决定」
  await writeJsonAtomic(path.join(pages, "跑步.json"), { ...pg("跑步", "跑步", ["r:9"]), summary: "想报半马", conflicts: [
    { id: "c_h", target: "summary", was: "想报半马", now: "只跑 10 公里", sources: ["r:9"], date: today, status: "open" },
    { id: "c_f", target: "e_跑步0", was: "跑步 0", now: "只跑 10 公里。", sources: ["r:9"], date: today, status: "open", foldedInto: "c_h" },
    { id: "c_done", target: "summary", was: "", now: "", sources: ["r:9"], date: today, status: "resolved" }] });
  await writeJsonAtomic(path.join(pages, "空现状.json"), { ...pg("空现状", "空现状", []), type: "topic", summary: "现状", summaryOrigin: "nightly:2099-01-02", related: [{ date: "2099-01-02", itemId: "i_sub" }] });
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

test("GET /api/wiki: a same-question carries both titles", async () => {
  const q = (await api("GET", "/api/wiki")).json.pending.questions.find((x: any) => x.id === "q_same");
  assert.deepEqual([q.kind, q.titleA, q.titleB], ["same", "官网", "Gohan 网站"]);
});

test("refused without the session cookie or cross-site — nothing changes", async () => {
  const none = await api("POST", "/api/wiki/same", { date: today, questionId: "q_same", choice: "a" }, { origin: url });
  const cross = await api("POST", "/api/wiki/same", { date: today, questionId: "q_same", choice: "a" }, { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.ok([401, 403].includes(none.status) && [401, 403].includes(cross.status), `${none.status} ${cross.status}`);
  assert.equal((await api("GET", `/api/wiki/page?slug=${encodeURIComponent("gohan-网站")}`)).json.slug, "gohan-网站");
});

test("POST /api/wiki/same: bad choice → 400; 「不是」 keeps both pages", async () => {
  assert.equal((await api("POST", "/api/wiki/same", { date: today, questionId: "q_same", choice: "maybe" })).status, 400);
  assert.equal((await api("POST", "/api/wiki/same", { date: today, questionId: "q_no", choice: "no" })).status, 200);
  assert.equal((await api("GET", "/api/wiki/page?slug=乙")).status, 200);
  const q = (await api("GET", "/api/wiki")).json.pending.questions.find((x: any) => x.id === "q_no");
  assert.deepEqual([q.answered, q.answer], [true, "不是同一件事"]);
});

test("「是，叫 Gohan 网站」 → one page; the old link opens it; undo splits them again", async () => {
  const r = await api("POST", "/api/wiki/same", { date: today, questionId: "q_same", choice: "b" });
  assert.deepEqual([r.status, r.json], [200, { into: "gohan-网站" }]);
  const old = await api("GET", `/api/wiki/page?slug=${encodeURIComponent("官网")}`);
  assert.deepEqual([old.status, old.json.slug, old.json.redirectedFrom, old.json.title], [200, "gohan-网站", "官网", "Gohan 网站"]);
  assert.equal(old.json.timeline.filter((e: any) => !e.deleted).length, 3, "one entry per fact (git:w:1, :2 shared; :3 moved)");
  const m = old.json.merges[0];
  assert.deepEqual([m.title, m.canUndo], ["官网", true]);
  assert.equal((await api("POST", "/api/wiki/same/undo", { id: "not-an-id" })).status >= 400, true);
  assert.equal((await api("POST", "/api/wiki/same/undo", { id: m.id })).status, 200);
  const back = await api("GET", `/api/wiki/page?slug=${encodeURIComponent("官网")}`);
  assert.deepEqual([back.status, back.json.slug, back.json.redirectedFrom], [200, "官网", undefined]);
  assert.equal((await api("GET", `/api/wiki/page?slug=${encodeURIComponent("gohan-网站")}`)).json.merges, undefined);
});

test("33 §1: GET /api/wiki shows 「看起来已有答案」 with the item's current words; 其实没有 keeps the question open", async () => {
  const qs = () => api("GET", "/api/wiki").then((r) => r.json.pending.questions as any[]);
  const q = (await qs()).find((x) => x.id === "q_looks");
  assert.deepEqual(q.looks, { date: "2099-01-02", text: "向大会提交了投稿" });
  assert.equal(q.answeredBy, undefined, "the stored pointer itself is not sent");
  assert.equal((await qs()).find((x) => x.id === "q_gone").looks, undefined, "its item is gone → no mark shown");
  assert.ok([401, 403].includes((await api("POST", "/api/wiki/answered/not", { date: "2099-01-01", questionId: "q_looks" }, {})).status), "no cookie → refused");
  assert.equal((await api("POST", "/api/wiki/answered/not", { date: "2099-01-01", questionId: "q_looks" })).status, 200);
  const after = (await qs()).find((x) => x.id === "q_looks");
  assert.deepEqual([after.looks, after.answered], [undefined, false], "still open, no mark");
});

test("33 §2: the card shows 「看起来已完成」 with the item's words; 其实没有 keeps it open; the list flags thin pages", async () => {
  const card = async () => (await api("GET", "/api/wiki/page?slug=tally")).json.card.pending as any[];
  const tz = (await card()).find((q) => q.id === "p_tz");
  assert.deepEqual(tz.looks, { date: "2099-01-02", text: "向大会提交了投稿" });
  assert.equal((await card()).find((q) => q.id === "p_gone").looks, undefined, "its item is gone → no mark");
  assert.equal((await api("POST", "/api/wiki/pending", { slug: "tally", pendingId: "p_tz", op: "bogus" })).status, 400);
  assert.equal((await api("POST", "/api/wiki/pending", { slug: "tally", pendingId: "p_tz", op: "notyet" })).status, 200);
  const after = (await card()).find((q) => q.id === "p_tz");
  assert.deepEqual([after.status, after.looks], ["open", undefined], "still open, no mark");
  const list = (await api("GET", "/api/wiki")).json.pages as any[];
  const thin = Object.fromEntries(list.map((p) => [p.slug, !!p.thin]));
  assert.equal(thin["甲"], true, "no summary, one record → folded");
  assert.equal(thin["官网"], false, "three records");
  assert.equal(thin["tally"], false, "has a summary and open 等我处理");
  assert.deepEqual([thin["丙"], thin["丁"]], [false, false], "review r3-2: an open conflict, or a question waiting on the page, is never folded");
});

test("34 §1: a moot mark is sent to the page as looks.kind = moot; 其实还要问 (the same route) keeps it open", async () => {
  const qs = () => api("GET", "/api/wiki").then((r) => r.json.pending.questions as any[]);
  assert.deepEqual((await qs()).find((x) => x.id === "q_moot").looks, { date: "2099-01-02", text: "撤回了 Pinecrest 的申请", kind: "moot" });
  assert.equal((await api("POST", "/api/wiki/answered/not", { date: "2099-01-01", questionId: "q_moot" })).status, 200);
  const after = (await qs()).find((x) => x.id === "q_moot");
  assert.deepEqual([after.looks, after.answered], [undefined, false]);
});

test("review S3-1: the list counts a folded conflict once (with the one asked)", async () => {
  const list = (await api("GET", "/api/wiki")).json.pages as any[];
  assert.equal(list.find((p) => p.slug === "跑步").conflicts, 1);
});

test("34 §3: the page carries summaryAfter — records newer than the summary, once per item; none → absent", async () => {
  const a = (await api("GET", `/api/wiki/page?slug=${encodeURIComponent("作品集")}`)).json;
  assert.deepEqual(a.summaryAfter, { since: "2099-01-01", after: 2 }, "i_wd (entry + pointer, once) and i_sub; not the deleted entry, the gone item, or the summary's own day");
  assert.equal((await api("GET", `/api/wiki/page?slug=${encodeURIComponent("空现状")}`)).json.summaryAfter, undefined, "nothing newer → no line");
  assert.equal((await api("GET", "/api/wiki/page?slug=甲")).json.summaryAfter, undefined, "no summary → no line");
});
