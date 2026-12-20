// docs/gohan/61 §3 step 6 (6a), 61-ink-step6-brief §3 「读取」「来源跳转」: 「那天你说的话」 (src/core/dayWords.ts) and the
// GET /api/wiki/words route, on FICTIONAL logs in temp folders. Runs in Asia/Shanghai (UTC+8) so a local day spans two
// UTC-named log files. The server part starts the real server on a free port (never 4321), temp HOME and data, no keys.
// PROVES: only the author's own lines (no Gohan reply, no 「只这一次」 stand-in, no page-written sentence, no example —
// and every fixed sentence the page sends through ask( is in the prefix table); a local day across the UTC line; an
// old-format `note` reply; masks (email, phone) in the API response; more than 200 lines all reachable by paging; an
// excluded day (today too) and an unreadable config give nothing; any of D-1/D/D+1 unreadable → the whole day
// 「读不了」; no conversation id, chat: id or path in the response; a fresh read per request; the source marks
// {own, shown, why}; authorLineAt (B2's reader); a timing on 2000 lines × 3 files.
// DOES NOT PROVE: the author's real logs, the page (tests/e2e/ink6_words_ui.py), or B2's quote tool.
process.env.TZ = "Asia/Shanghai";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { authorLineAt, chatSourceIds, readDayWords, sourceMarks, WORDS_PAGE } from "../src/core/dayWords";
import { GENERATED_AUTHOR_PREFIXES, MAX_TEXT } from "../src/core/traces";
import { ONCE_LINE } from "../src/core/todayLog";
import { EXAMPLES } from "../src/core/examples";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

const ROOT = path.join(import.meta.dirname, "..");
const D = "2026-12-10"; // local (UTC+8): 2026-12-09T16:00Z … 2026-12-10T16:00Z
const NONE = new Set<string>();

type L = Record<string, unknown>;
const u = (conv: string, at: string, text: string, extra: L = {}): L => ({ role: "user", conversationId: conv, at, text, ...extra });
const a = (conv: string, at: string, text: string, extra: L = {}): L => ({ role: "assistant", conversationId: conv, at, text, ...extra });

async function tmpData(files: Record<string, L[]>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink6-words-"));
  await fs.mkdir(path.join(dir, "assistant"), { recursive: true });
  for (const [utc, lines] of Object.entries(files)) await fs.writeFile(path.join(dir, "assistant", `${utc}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return dir;
}
const dirs: string[] = [];
const mk = async (files: Record<string, L[]>) => { const d = await tmpData(files); dirs.push(d); return d; };
after(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });

test("a local day across the UTC line: D's early hours from the D-1 file, its late UTC hours of D belong to D+1", async () => {
  const dir = await mk({
    "2026-12-09": [u("c1", "2026-12-09T15:59:00.000Z", "前一天晚上"), u("c1", "2026-12-09T17:05:00.000Z", "凌晨一点还没睡")],
    "2026-12-10": [u("c1", "2026-12-10T02:00:00.000Z", "上午十点开会"), u("c2", "2026-12-10T16:30:00.000Z", "已经是第二天了")],
  });
  const w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.deepEqual(w.lines.map((l) => l.text), ["凌晨一点还没睡", "上午十点开会"]);
  assert.deepEqual(w.lines.map((l) => [l.time, l.anchor]), [["01:05", "010500"], ["10:00", "100000"]]);
  assert.equal(w.total, 2);
  assert.equal(w.state, undefined);
});

test("only the author's own lines: no Gohan reply, no 「只这一次」 stand-in, an old-format note reply hides nothing of hers", async () => {
  const dir = await mk({ [D]: [
    u("c1", "2026-12-10T01:00:00.000Z", "我想把搬家的事理一下"),
    a("c1", "2026-12-10T01:00:05.000Z", "GOHAN-REPLY-A 好的", { note: "旧格式的笔记" }), // logged before `read` existed
    u("c1", "2026-12-10T01:01:00.000Z", "先列个清单"),
    a("c1", "2026-12-10T01:01:05.000Z", "GOHAN-REPLY-B", { read: ["proj:/x/secret"] }), // a 「只这一次」 read
    a("c1", "2026-12-10T01:02:05.000Z", ONCE_LINE),
    u("c1", "2026-12-10T01:03:00.000Z", "   "), // no words
    { role: "user", conversationId: "c1", at: "2026-12-10T01:04:00.000Z" }, // no text field
  ] });
  const w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.deepEqual(w.lines.map((l) => l.text), ["我想把搬家的事理一下", "先列个清单"]);
  const json = JSON.stringify(w);
  for (const s of ["GOHAN-REPLY", ONCE_LINE, "旧格式的笔记", "proj:", "c1"]) assert.ok(!json.includes(s), `${s} must not leave`);
});

test("page-written sentences and home-page examples are not the author's", async () => {
  const dir = await mk({ [D]: [
    ...GENERATED_AUTHOR_PREFIXES.map((g, i) => u("c1", `2026-12-10T02:0${i}:00.000Z`, `${g}后面的字）`)),
    u("c1", "2026-12-10T03:00:00.000Z", EXAMPLES.chat, { example: "chat" }),
    u("c1", "2026-12-10T03:01:00.000Z", "这句是我自己说的"),
  ] });
  const w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.deepEqual(w.lines.map((l) => l.text), ["这句是我自己说的"]);
});

test("every fixed sentence src/web/assistant.js sends through ask( starts with a GENERATED_AUTHOR_PREFIXES entry", () => {
  const src = readFileSync(path.join(ROOT, "src/web/assistant.js"), "utf8");
  // the first argument of each ask( call, up to the first top-level comma or the closing parenthesis
  const args: string[] = [];
  for (let i = src.indexOf("ask("); i >= 0; i = src.indexOf("ask(", i + 4)) {
    if (/[\w$.]/.test(src[i - 1] ?? "")) continue; // task(, .ask( — another function
    if (/function\s+$/.test(src.slice(Math.max(0, i - 12), i))) continue; // the definition
    let depth = 0, j = i + 4, q: string | null = null;
    for (; j < src.length; j++) {
      const c = src[j]!;
      if (q) { if (c === "\\") { j++; continue; } if (c === q) q = null; else if (q === "`" && c === "$" && src[j + 1] === "{") { /* inside a template: skip to its } */ let k = j + 2, dd = 1; while (k < src.length && dd) { if (src[k] === "{") dd++; else if (src[k] === "}") dd--; k++; } j = k - 1; } continue; }
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") { if (!depth) break; depth--; }
      else if (c === "," && !depth) break;
    }
    args.push(src.slice(i + 4, j));
  }
  // the string / template literals inside those arguments, each up to its first ${
  const fixed: string[] = [];
  for (const arg of args) for (const m of arg.matchAll(/`([^`]*)`|"((?:[^"\\]|\\.)*)"/g)) {
    const lit = (m[1] ?? m[2] ?? "").split("${")[0]!;
    if (lit.startsWith("（")) fixed.push(lit);
    else if (lit.trim() && !/^(deny|once)$/.test(lit)) assert.fail(`an ask( sentence that is not a page sentence in parentheses: ${lit}`);
  }
  assert.ok(fixed.length >= 4, `found the fixed sentences (${fixed.join(" | ")})`);
  for (const f of fixed) assert.ok(GENERATED_AUTHOR_PREFIXES.some((g) => f.startsWith(g)), `${f} is not in GENERATED_AUTHOR_PREFIXES`);
});

test("masks: an invented email and phone number are masked with the nightly's clean()", async () => {
  const dir = await mk({ [D]: [u("c1", "2026-12-10T04:00:00.000Z", "发到 lin.test@example.com 或者打 +86 138 0013 8000")] });
  const w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.equal(w.lines[0]!.text, "发到 «email» 或者打 «phone»");
});

test("more than 200 lines: every line reachable through `next`, in order, no cap", async () => {
  const lines = Array.from({ length: 250 }, (_, i) => u("c1", new Date(Date.parse("2026-12-10T00:00:00.000Z") + i * 61_000).toISOString(), `第${i}句`));
  const dir = await mk({ [D]: lines });
  const got: string[] = [];
  let w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.equal(w.total, 250);
  assert.equal(w.lines.length, WORDS_PAGE);
  got.push(...w.lines.map((l) => l.text));
  for (let n = 0; w.next && n < 20; n++) { w = await readDayWords(dir, D, { excludeDays: NONE, after: w.next }); got.push(...w.lines.map((l) => l.text)); }
  assert.equal(w.next, undefined);
  assert.deepEqual(got, lines.map((l) => l.text));
  // around: from the first line through the page that holds the anchor
  const all = await readDayWords(dir, D, { excludeDays: NONE, limit: 500 });
  const target = all.lines[123]!.anchor;
  const ar = await readDayWords(dir, D, { excludeDays: NONE, around: target });
  assert.equal(ar.lines.length, 150);
  assert.ok(ar.lines.some((l) => l.anchor === target));
  assert.equal(ar.next, all.lines[149]!.anchor);
});

test("anchors: two lines in the same second get -2; an unknown `after` gives no lines", async () => {
  const dir = await mk({ [D]: [u("c1", "2026-12-10T06:03:12.100Z", "一"), u("c2", "2026-12-10T06:03:12.900Z", "二"), u("c1", "2026-12-10T06:04:00.000Z", "三")] });
  const w = await readDayWords(dir, D, { excludeDays: NONE });
  assert.deepEqual(w.lines.map((l) => l.anchor), ["140312", "140312-2", "140400"]);
  assert.deepEqual((await readDayWords(dir, D, { excludeDays: NONE, after: "999999" })).lines, []);
});

test("an excluded day (today too) gives nothing; an unreadable or broken nightly config counts as every day excluded", async () => {
  const today = new Date().toLocaleDateString("sv-SE");
  const utcToday = new Date().toISOString().slice(0, 10);
  const dir = await mk({ [D]: [u("c1", "2026-12-10T04:00:00.000Z", "那天的话")], [utcToday]: [u("c1", new Date().toISOString(), "今天的话")] });
  assert.equal((await readDayWords(dir, D)).lines.length, 1, "no config: nothing excluded");
  await writeJsonAtomic(path.join(dir, "nightly", "config.json"), { enabled: true, skippedDays: [D, today] });
  for (const day of [D, today]) assert.deepEqual(await readDayWords(dir, day), { date: day, total: 0, lines: [], state: "excluded" });
  await writeJsonAtomic(path.join(dir, "nightly", "config.json"), { enabled: true, pausedUntil: D });
  assert.equal((await readDayWords(dir, D)).state, "excluded", "pausedUntil counts as excluded");
  await writeJsonAtomic(path.join(dir, "nightly", "config.json"), { enabled: true, skippedDays: "oops" });
  assert.equal((await readDayWords(dir, D)).state, "excluded", "a skippedDays that isn't a list");
  await fs.writeFile(path.join(dir, "nightly", "config.json"), "{ not json");
  assert.equal((await readDayWords(dir, D)).state, "excluded", "an unreadable config");
  assert.equal(await authorLineAt(dir, D, "c1", "2026-12-10T04:00:00.000Z"), null, "authorLineAt asks too");
  await writeJsonAtomic(path.join(dir, "nightly", "config.json"), { enabled: true, skippedDays: [] });
  assert.equal((await readDayWords(dir, D)).lines.length, 1, "un-excluded: back at once (no cache)");
});

test("any of D-1 / D / D+1 unreadable → the whole day 「读不了」; none of them there → 「不在本机」", async () => {
  for (const bad of ["2026-12-09", D, "2026-12-11"]) {
    const dir = await mk({ [D]: [u("c1", "2026-12-10T04:00:00.000Z", "那天的话")] });
    const f = path.join(dir, "assistant", `${bad}.jsonl`);
    await fs.rm(f, { force: true });
    await fs.mkdir(f); // reading a folder fails with EISDIR: not "missing"
    assert.deepEqual(await readDayWords(dir, D, { excludeDays: NONE }), { date: D, total: 0, lines: [], state: "unreadable" }, bad);
    assert.equal(await authorLineAt(dir, D, "c1", "2026-12-10T04:00:00.000Z", { excludeDays: NONE }), null);
  }
  const empty = await mk({});
  assert.equal((await readDayWords(empty, D, { excludeDays: NONE })).state, "gone");
  const quiet = await mk({ [D]: [a("c1", "2026-12-10T04:00:00.000Z", "只有回复")] });
  assert.deepEqual(await readDayWords(quiet, D, { excludeDays: NONE }), { date: D, total: 0, lines: [] }, "a day with only replies: no lines, no state");
  await assert.rejects(readDayWords(quiet, "2026-12-1", { excludeDays: NONE }), /bad date/);
});

test("authorLineAt (B2): exactly one author line at that instant, her own words, cut at 600", async () => {
  const long = "长".repeat(MAX_TEXT + 50);
  const dir = await mk({ [D]: [
    u("c1", "2026-12-10T05:00:00.000Z", "有点烦 lin.test@example.com"),
    u("c1", "2026-12-10T05:01:00.000Z", long),
    u("c1", "2026-12-10T05:02:00.000Z", "同一刻两句"), u("c1", "2026-12-10T05:02:00.000Z", "同一刻两句"),
    u("c1", "2026-12-10T05:03:00.000Z", "同一刻还有回复"), a("c1", "2026-12-10T05:03:00.000Z", "回复"),
    a("c1", "2026-12-10T05:04:00.000Z", "只是回复"),
    u("c1", "2026-12-10T05:05:00.000Z", EXAMPLES.task, { example: "task" }),
    u("c1", "2026-12-10T05:06:00.000Z", "（我确认了这次搜索）"),
  ] });
  const o = { excludeDays: NONE };
  assert.deepEqual(await authorLineAt(dir, D, "c1", "2026-12-10T05:00:00.000Z", o), { anchor: "130000", time: "13:00", text: "有点烦 «email»" });
  assert.equal((await authorLineAt(dir, D, "c1", "2026-12-10T05:01:00.000Z", o))!.text, "长".repeat(MAX_TEXT) + "…");
  for (const at of ["05:02", "05:03", "05:04", "05:05", "05:06", "05:07"]) assert.equal(await authorLineAt(dir, D, "c1", `2026-12-10T${at}:00.000Z`, o), null, at);
  assert.equal(await authorLineAt(dir, D, "c2", "2026-12-10T05:00:00.000Z", o), null, "another conversation");
  assert.equal(await authorLineAt(dir, "2026-12-11", "c1", "2026-12-10T05:00:00.000Z", o), null, "another day");
});

test("source marks {own, shown, why}: hers, Gohan's, page-written, example, excluded day, unreadable log, gone", async () => {
  const dir = await mk({ [D]: [
    u("conv-SECRET", "2026-12-10T06:00:00.000Z", "我自己说的"),
    a("conv-SECRET", "2026-12-10T06:00:30.000Z", "Gohan 的回答"),
    u("conv-SECRET", "2026-12-10T06:01:00.000Z", "（我确认了这次搜索）"),
    u("conv-SECRET", "2026-12-10T06:02:00.000Z", EXAMPLES.chat, { example: "chat" }),
  ] });
  const id = (at: string) => `chat:conv-SECRET:2026-12-10T${at}.000Z`;
  const ids = [id("06:00:00"), id("06:00:30"), id("06:01:00"), id("06:02:00"), id("07:00:00"), id("07:00:01"), "cc:x", "chat:x:1"];
  // the stored records of that night (for lines no longer in the log)
  await writeJsonAtomic(path.join(dir, "wiki", "traces", `${D}.json`), { date: D, collectedAt: "", sources: [], traces: [
    { id: id("07:00:00"), source: "assistant", at: "2026-12-10T07:00:00.000Z", text: "author said: 早就清理掉的一句", untrusted: false },
    { id: id("07:00:01"), source: "assistant", at: "2026-12-10T07:00:01.000Z", text: "assistant replied: 清理掉的回答", untrusted: false },
  ] });
  const m = await sourceMarks(dir, ids, { excludeDays: NONE });
  assert.deepEqual(m[id("06:00:00")], { own: true, shown: true, date: D, anchor: "140000", time: "14:00" });
  assert.deepEqual(m[id("06:00:30")], { own: false, shown: false, why: "gohan" });
  assert.deepEqual(m[id("06:01:00")], { own: false, shown: false, why: "notyours" });
  assert.deepEqual(m[id("06:02:00")], { own: false, shown: false, why: "notyours" });
  // B4 (design F1): the day's log is here, only this line is no longer in it → missing (not 「整天不在」)
  assert.deepEqual(m[id("07:00:00")], { own: true, shown: false, why: "missing", date: D });
  assert.deepEqual(m[id("07:00:01")], { own: false, shown: false, why: "gohan" });
  assert.equal(m["cc:x"], undefined); assert.equal(m["chat:x:1"], undefined);
  assert.ok(!JSON.stringify(Object.values(m)).includes("conv-SECRET"), "no conversation id inside a mark");
  // the anchor is the one 「那天你说的话」 gives that line
  assert.equal((await readDayWords(dir, D, { excludeDays: NONE })).lines.find((l) => l.text === "我自己说的")!.anchor, m[id("06:00:00")]!.anchor);
  // excluded day: hers, not shown
  const ex = await sourceMarks(dir, ids, { excludeDays: new Set([D]) });
  assert.deepEqual(ex[id("06:00:00")], { own: true, shown: false, why: "excluded", date: D });
  assert.deepEqual(ex[id("07:00:00")], { own: true, shown: false, why: "excluded", date: D });
  // unreadable window: the stored record says whose it was; nothing is shown
  const f = path.join(dir, "assistant", "2026-12-11.jsonl");
  await fs.mkdir(f);
  const un = await sourceMarks(dir, ids, { excludeDays: NONE });
  assert.deepEqual(un[id("07:00:00")], { own: true, shown: false, why: "unreadable", date: D });
  assert.deepEqual(un[id("06:00:00")], { own: false, shown: false, why: "unreadable" }, "no stored record for it: not claimed as hers");
  await fs.rmdir(f);
  // B4 (design F1): no log file of that day at all (D-1, D, D+1) → gone
  const far = "2026-11-02", farId = `chat:conv-SECRET:${far}T07:00:00.000Z`;
  await writeJsonAtomic(path.join(dir, "wiki", "traces", `${far}.json`), { date: far, collectedAt: "", sources: [], traces: [
    { id: farId, source: "assistant", at: `${far}T07:00:00.000Z`, text: "author said: 很久以前的一句", untrusted: false }] });
  assert.deepEqual((await sourceMarks(dir, [farId], { excludeDays: NONE }))[farId], { own: true, shown: false, why: "gone", date: far });
  // chatSourceIds finds every chat: source of a day / page response
  assert.deepEqual([...chatSourceIds({ items: [{ sources: ["chat:a:1", "cc:b"] }], timeline: [{ sources: ["chat:c:2"] }], summarySources: ["chat:d:3"], card: { pending: [{ sources: ["chat:a:1"] }] } })].sort(), ["chat:a:1", "chat:c:2", "chat:d:3"]);
});

test("timing: 2000 lines × 3 files (D-1, D, D+1)", async () => {
  const files: Record<string, L[]> = {};
  for (const [k, day] of [["2026-12-09", "2026-12-09"], [D, D], ["2026-12-11", "2026-12-11"]] as const) {
    const t0 = Date.parse(`${day}T00:00:00.000Z`);
    files[k] = Array.from({ length: 2000 }, (_, i) => (i % 2 ? a : u)(`c${i % 7}`, new Date(t0 + i * 43_000).toISOString(), `虚构的第 ${i} 句话，写得稍微长一点，像平时说话那样，有标点也有数字 ${i * 7}。`));
  }
  const dir = await mk(files);
  const runs: number[] = [];
  let w = await readDayWords(dir, D, { excludeDays: NONE });
  for (let n = 0; n < 5; n++) { const t = performance.now(); w = await readDayWords(dir, D, { excludeDays: NONE }); runs.push(performance.now() - t); }
  const sizes = await Promise.all(Object.keys(files).map(async (k) => (await fs.stat(path.join(dir, "assistant", `${k}.jsonl`))).size));
  console.log(`# ink6 timing: 2000 lines × 3 files (${sizes.map((s) => (s / 1024).toFixed(0) + " KB").join(", ")}), ${w.total} author lines on the day; readDayWords ms: ${runs.map((r) => r.toFixed(1)).join(", ")}`);
  assert.ok(w.total > 900, String(w.total));
  assert.ok(Math.min(...runs) < 2000, "well under 2 s on the test machine");
});

// ---- the route, against the real server ----
let sdir = "", url = "", cookie = "", proc: ChildProcess | null = null;
const S = "2026-12-08"; // a day with a page and words
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
const get = async (p: string) => {
  const r = await fetch(url + p, { headers: { cookie, origin: url, "sec-fetch-site": "same-origin" } });
  return { status: r.status, cache: r.headers.get("cache-control"), text: await r.text() };
};

before(async () => {
  sdir = await fs.mkdtemp(path.join(os.tmpdir(), "ink6-server-"));
  const data = path.join(sdir, "data");
  await writeJsonAtomic(path.join(data, "nightly", "config.json"), { enabled: true });
  await fs.mkdir(path.join(data, "assistant"), { recursive: true });
  const lines = [
    u("conv-SERVER-ID", "2026-12-08T02:00:00.000Z", "给 lin.test@example.com 发邮件，电话 13800138000"),
    a("conv-SERVER-ID", "2026-12-08T02:00:10.000Z", "SERVER-GOHAN-REPLY"),
    u("conv-SERVER-ID", "2026-12-08T02:05:00.000Z", "下午去看房"),
  ];
  await fs.writeFile(path.join(data, "assistant", `${S}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const wiki = new JsonWikiStore(path.join(data, "wiki"));
  await wiki.saveDay({ date: S, summary: "看房的一天", questions: [], answers: [], created_at: "", status: "done",
    items: [{ id: "i_1", kind: "did", text: "下午去看房", sources: ["chat:conv-SERVER-ID:2026-12-08T02:05:00.000Z", "chat:conv-SERVER-ID:2026-12-08T02:00:10.000Z"] }] } as DayReview);
  const port = await freePort();
  assert.notEqual(port, 4321);
  url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TZ: "Asia/Shanghai", HOME: path.join(sdir, "home"), PORT: String(port), SP_DATA_DIR: data,
    CLAUDE_PROJECTS_DIR: path.join(sdir, "cc"), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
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
  await fs.rm(sdir, { recursive: true, force: true });
});

test("GET /api/wiki/words: only the whitelisted fields, masked, no-store, no conversation id / chat: / path", async () => {
  const r = await get(`/api/wiki/words?date=${S}`);
  assert.equal(r.status, 200);
  assert.equal(r.cache, "no-store");
  const j = JSON.parse(r.text);
  assert.deepEqual(Object.keys(j).sort(), ["date", "lines", "total"]);
  assert.deepEqual(j.lines, [{ anchor: "100000", time: "10:00", text: "给 «email» 发邮件，电话 «phone»" }, { anchor: "100500", time: "10:05", text: "下午去看房" }]);
  for (const s of ["conv-SERVER-ID", "chat:", sdir, "SERVER-GOHAN-REPLY", "lin.test", "13800138000", "/assistant/"]) assert.ok(!r.text.includes(s), `${s} must not be in the response`);
  // paging and bad input
  assert.equal(JSON.parse((await get(`/api/wiki/words?date=${S}&after=100000`)).text).lines[0].text, "下午去看房");
  for (const q of ["date=2026-12-8", "date=x", `date=${S}&after=../x`, `date=${S}&around=chat:conv`]) assert.equal((await get(`/api/wiki/words?${q}`)).status, 400, q);
  // without the session cookie the guard says no
  assert.notEqual((await fetch(url + `/api/wiki/words?date=${S}`)).status, 200);
});

test("GET /api/wiki/words: a fresh read per request — excluding the day (and today) takes effect at once", async () => {
  const cfg = path.join(sdir, "data", "nightly", "config.json");
  const today = new Date().toLocaleDateString("sv-SE");
  await writeJsonAtomic(cfg, { enabled: true, skippedDays: [S, today] });
  for (const d of [S, today]) assert.deepEqual(JSON.parse((await get(`/api/wiki/words?date=${d}`)).text), { date: d, total: 0, lines: [], state: "excluded" });
  await fs.writeFile(cfg, "{ broken");
  assert.equal(JSON.parse((await get(`/api/wiki/words?date=${S}`)).text).state, "excluded");
  await writeJsonAtomic(cfg, { enabled: true });
  assert.equal(JSON.parse((await get(`/api/wiki/words?date=${S}`)).text).total, 2);
});

test("GET /api/wiki/day carries the source marks: hers → day + anchor, Gohan's → gohan; no conversation id inside a mark", async () => {
  const r = JSON.parse((await get(`/api/wiki/day?date=${S}`)).text);
  assert.deepEqual(r.marks["chat:conv-SERVER-ID:2026-12-08T02:05:00.000Z"], { own: true, shown: true, date: S, anchor: "100500", time: "10:05" });
  assert.deepEqual(r.marks["chat:conv-SERVER-ID:2026-12-08T02:00:10.000Z"], { own: false, shown: false, why: "gohan" });
  assert.ok(!JSON.stringify(Object.values(r.marks)).includes("conv-SERVER-ID"));
});

test("B4 (post-review S3-16): sourceMarks reads each log file once per call, never across calls", async () => {
  const dir = await mk({ [D]: [u("c1", "2026-12-10T06:00:00.000Z", "第一句"), u("c1", "2026-12-11T06:00:00.000Z", "第二天一句")], "2026-12-11": [u("c1", "2026-12-11T06:00:00.000Z", "第二天一句")] });
  const ids = ["chat:c1:2026-12-10T06:00:00.000Z", "chat:c1:2026-12-11T06:00:00.000Z", "chat:c1:2026-12-12T06:00:00.000Z"];
  const real = fs.readFile;
  const reads: string[] = [];
  (fs as any).readFile = (f: any, ...rest: any[]) => { if (String(f).endsWith(".jsonl")) reads.push(path.basename(String(f))); return (real as any).call(fs, f, ...rest); };
  try {
    await sourceMarks(dir, ids, { excludeDays: NONE });
    const once = reads.length;
    assert.equal(new Set(reads).size, once, `each file once in a call: ${reads.join(",")}`);
    assert.equal(once, 5, "three days in a row share files: 12-09 … 12-13 is five files");
    await sourceMarks(dir, ids, { excludeDays: NONE });
    assert.equal(reads.length, once * 2, "a second call reads them again (no cache across calls)");
  } finally { (fs as any).readFile = real; }
});

test("B4 (post-review, security S3): GET /api/wiki/day and /api/wiki/page are no-store (200 and 404)", async () => {
  const day = await get(`/api/wiki/day?date=${S}`);
  assert.equal(day.status, 200);
  assert.equal(day.cache, "no-store");
  const noDay = await get(`/api/wiki/day?date=2026-01-01`);
  assert.equal(noDay.status, 404);
  assert.equal(noDay.cache, "no-store");
  const pg = await new JsonWikiStore(path.join(sdir, "data", "wiki")).upsertPage({ title: "看房", type: "topic", summary: "虚构", timeline: [{ date: S, text: "下午去看房", provenance: "inferred", sources: ["chat:conv-SERVER-ID:2026-12-08T02:05:00.000Z"] }] } as any, "fixture");
  const page = await get(`/api/wiki/page?slug=${encodeURIComponent(pg.slug)}`);
  assert.equal(page.status, 200);
  assert.equal(page.cache, "no-store");
  assert.ok(JSON.parse(page.text).marks, "the page still carries its marks");
  const noPage = await get(`/api/wiki/page?slug=no-such-page`);
  assert.equal(noPage.status, 404);
  assert.equal(noPage.cache, "no-store");
});
