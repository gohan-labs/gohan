import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import { addDays, answerTraceId, type DayTraces, type Trace } from "../src/core/traces";
import { purgeProject } from "../src/core/purge";
import { JsonWikiStore, PURGED_QUESTION, type DayReview } from "../src/core/wikiStore";
import { ANSWER_ALONE, createDaySendable, defaultReadLogDay, qaText } from "../src/core/daySendable";
import type { LogLine, ReadLogDay } from "../src/core/onceReplies";

// docs/gohan/61-ink-step1-brief §3 items 1/2/3/7/9 (B1): may a daily page's item, question or answer be sent to the
// conversation model now (src/core/daySendable.ts). Fictional data in temp folders only; no server, no model, no network.
// PROVES: per item, every source must be a stored record of that day that memoryOnly still sends today; a Gohan reply is
// judged again in the log by judgeLog (all lines of its (conversation, at), none = not sent); the author's own words are
// not looked up in the log; questions need sources that all pass; answers follow answerSendable; excludeDays; broken
// consent / stored records / log → not sent; each UTC log file read once per checker, reads bounded.
// DOES NOT PROVE: anything about search() wiring, ranking, caps, taint or what the model finally receives (B2), nor how many
// real items pass (no real data was looked at).

const D = "2026-11-20";
const D2 = "2026-11-21";
const at = (day: string, hh: number, mm = 0, ss = 0, ms = 0) =>
  new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(ms).padStart(3, "0")}`).toISOString();

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "daysendable-"));
  const p = new NightlyPaths(dir);
  const secret = `proj:${path.join(dir, "code", "quiet-heron")}`;
  const open = `proj:${path.join(dir, "code", "open-kite")}`;
  return { dir, p, secret, open };
}
type W = Awaited<ReturnType<typeof world>>;
async function consent(w: W, secret: "granted" | "revoked" | "memory-off") {
  await writeJsonAtomic(path.join(w.dir, "consent.json"), {
    [w.open]: { granted: true, at: "x", label: "open-kite", path: w.open.slice(5) },
    [w.secret]: { granted: secret !== "revoked", at: "x", label: "quiet-heron", path: w.secret.slice(5) },
    ...(secret === "memory-off" ? { [`memory:${w.secret}`]: { granted: false, at: "x", label: "quiet-heron", path: w.secret.slice(5) } } : {}),
  });
}
const traces = (w: W, day: string, ts: Trace[]) => writeJsonAtomic(w.p.traces(day), { date: day, collectedAt: "", sources: [], traces: ts } satisfies DayTraces);
async function log(w: W, lines: Record<string, unknown>[]) {
  const d = path.join(w.dir, "assistant");
  await fs.mkdir(d, { recursive: true });
  for (const e of lines) await fs.appendFile(path.join(d, `${String(e.at).slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
}
const said = (conv: string, when: string, text: string): Trace => ({ id: `chat:${conv}:${when}`, source: "assistant", at: when, text: `author said: ${text}`, untrusted: false, meta: { session: conv } });
const replied = (conv: string, when: string, text: string, read: string[] = []): Trace => ({ id: `chat:${conv}:${when}`, source: "assistant", at: when, text: `assistant replied: ${text}`, untrusted: false, meta: { session: conv, read } });
const cc = (w: W, id: string, when: string): Trace => ({ id, source: "claude-code", projectId: w.secret, at: when, text: "改了 quiet-heron 的登录", untrusted: true });
/** a counting log reader over the real files */
function counting(w: W) {
  const calls: string[] = [];
  const inner = defaultReadLogDay(path.join(w.dir, "assistant"));
  const read: ReadLogDay = (d) => { calls.push(d); return inner(d); };
  return { calls, read };
}

test("no sources → not sent; a source not stored that day → not sent; the author's own stored words → sent", async () => {
  const w = await world();
  await consent(w, "granted");
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "今天又被临时加需求，有点烦")]);
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, { sources: [] }), false, "empty sources");
  assert.equal(await s.item(D, {}), false, "no sources field");
  assert.equal(await s.item(D, { sources: [`chat:s_a:${at(D, 9, 1)}`] }), false, "not in the day's stored records");
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`, `chat:s_a:${at(D, 9, 1)}`] }), false, "one of two not stored");
  assert.equal(await s.item(D2, { sources: [`chat:s_a:${a1}`] }), false, "stored on another day only (no file for D2)");
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), true, "control: the author's words, stored");
});

test("revoked, records kept: an item citing the project is not sent; memory switched off (read on) too; granted: sent", async () => {
  const w = await world();
  await traces(w, D, [cc(w, "cc:heron-1", at(D, 10))]);
  await consent(w, "granted");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: ["cc:heron-1"] }), true, "control: memory on");
  await consent(w, "revoked");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: ["cc:heron-1"] }), false, "revoked, kept");
  await consent(w, "memory-off");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: ["cc:heron-1"] }), false, "read on, memory off");
});

test("mixed sources (the author's words + a revoked project): the whole item is not sent — kept, and after purge", async () => {
  const w = await world();
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "heron 那边弄完了"), cc(w, "cc:heron-1", at(D, 10))]);
  const day: DayReview = { date: D, summary: "", items: [
    { id: "i_mixed", text: "把 quiet-heron 的登录改完了", kind: "did", sources: [`chat:s_a:${a1}`, "cc:heron-1"] },
    { id: "i_own", text: "说 heron 那边弄完了", kind: "did", sources: [`chat:s_a:${a1}`] },
  ], questions: [], answers: [], created_at: at(D, 23) };
  await writeJsonAtomic(path.join(w.dir, "wiki", "days", `${D}.json`), day);
  await consent(w, "granted");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, day.items[0]!), true, "control: memory on");
  await consent(w, "revoked");
  let s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, day.items[0]!), false, "one good source can't vouch for the item");
  assert.equal(await s.item(D, day.items[1]!), true);
  await purgeProject(w.dir, { id: w.secret, label: "quiet-heron" });
  const after = (await new JsonWikiStore(path.join(w.dir, "wiki")).getDay(D))!;
  const mixed = after.items.find((i) => i.id === "i_mixed");
  assert.ok(mixed, "purge keeps a mixed item (and its purged source id) — the case this guards");
  assert.ok(mixed.sources.includes("cc:heron-1"));
  s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, mixed), false, "after purge: the record is gone → not found → not sent");
  assert.equal(await s.item(D, after.items.find((i) => i.id === "i_own")!), true);
});

test("50: a follow-up after a 「只这一次」 read, stored before the fix (read: []), is judged again in the log → not sent", async () => {
  const w = await world();
  await consent(w, "revoked"); // quiet-heron: no memory now (it was read once)
  const [u1, r1, u2, r2] = [at(D, 15), at(D, 15, 1), at(D, 15, 2), at(D, 15, 3)];
  const [v1, v2] = [at(D, 16), at(D, 16, 1)];
  await log(w, [
    { at: u1, conversationId: "s_once", role: "user", text: "读一下 heron" },
    { at: r1, conversationId: "s_once", role: "assistant", text: "heron 里写着 SECRET-ONE", read: [w.secret] },
    { at: u2, conversationId: "s_once", role: "user", text: "第二点详细说说" },
    { at: r2, conversationId: "s_once", role: "assistant", text: "第二点是 SECRET-TWO", read: [] },
    { at: v1, conversationId: "s_ok", role: "user", text: "今天好累" },
    { at: v2, conversationId: "s_ok", role: "assistant", text: "早点休息", read: [] },
  ]);
  // stored the way the nightly stored it before 50: the follow-up kept, `read: []` (memoryOnly lets it through)
  await traces(w, D, [said("s_once", u1, "读一下 heron"), said("s_once", u2, "第二点详细说说"), replied("s_once", r2, "第二点是 SECRET-TWO"), said("s_ok", v1, "今天好累"), replied("s_ok", v2, "早点休息")]);
  const c = counting(w);
  const s = createDaySendable({ dataDir: w.dir, readLogDay: c.read });
  assert.equal(await s.item(D, { sources: [`chat:s_once:${r2}`] }), false, "50 前追问：回日志重判后被遮");
  assert.equal(await s.item(D, { sources: [`chat:s_once:${u2}`, `chat:s_once:${r2}`] }), false);
  assert.equal(await s.item(D, { sources: [`chat:s_ok:${v1}`, `chat:s_ok:${v2}`] }), true, "control: a plain reply in another conversation");
  assert.equal(await s.item(D, { sources: [`chat:s_once:${u2}`] }), true, "the author's own words stay");
  assert.ok(c.calls.length > 0, "the log was read for the replies");
});

test("a reply whose (conversation, at) line is not in the log, or whose log file can't be read → not sent", async () => {
  const w = await world();
  await consent(w, "granted");
  const r = at(D, 11);
  await traces(w, D, [replied("s_x", r, "回复")]);
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [`chat:s_x:${r}`] }), false, "no log at all: 0 lines");
  await log(w, [{ at: at(D, 11, 5), conversationId: "s_x", role: "assistant", text: "另一行", read: [] }]);
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [`chat:s_x:${r}`] }), false, "other lines only");
  await log(w, [{ at: r, conversationId: "s_x", role: "assistant", text: "回复", read: [] }]);
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [`chat:s_x:${r}`] }), true, "control: found");
  const broken: ReadLogDay = async (d) => (d === r.slice(0, 10) ? null : []);
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: broken }).item(D, { sources: [`chat:s_x:${r}`] }), false, "file unreadable");
  const throws: ReadLogDay = async () => { throw new Error("EIO"); };
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: throws }).item(D, { sources: [`chat:s_x:${r}`] }), false, "reader throws");
});

test("post-review S2-1: a window file (D-1) that can't be read → the day is not judged → not sent (the 「只这一次」 line may be in it)", async () => {
  const w = await world();
  await consent(w, "revoked"); // quiet-heron: read once, no memory
  const prev = addDays(D, -1);
  // a conversation across UTC midnight: the 「只这一次」 reply is in file D-1, the follow-up it backs in file D
  const [u1, r1] = [`${prev}T23:29:00.000Z`, `${prev}T23:30:00.000Z`];
  const [u2, r2] = [at(D, 12), at(D, 12, 1)];
  const [v1, v2] = [at(D, 13), at(D, 13, 1)];
  const files: Record<string, LogLine[]> = {
    [prev]: [{ at: u1, conversationId: "s_x", role: "user" }, { at: r1, conversationId: "s_x", role: "assistant", read: [w.secret] }],
    [D]: [{ at: u2, conversationId: "s_x", role: "user" }, { at: r2, conversationId: "s_x", role: "assistant", read: [] },
      { at: v1, conversationId: "s_ok", role: "user" }, { at: v2, conversationId: "s_ok", role: "assistant", read: [] }],
  };
  await traces(w, D, [said("s_x", u2, "继续说"), replied("s_x", r2, "SECRET-FOLLOWUP"), said("s_ok", v1, "好累"), replied("s_ok", v2, "早点休息")]);
  const readable: ReadLogDay = async (d) => files[d] ?? [];
  const prevBroken: ReadLogDay = async (d) => (d === prev ? null : files[d] ?? []);
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: readable }).item(D, { sources: [`chat:s_x:${r2}`] }), false, "control: D-1 readable → the follow-up is hidden");
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: readable }).item(D, { sources: [`chat:s_ok:${v2}`] }), true, "control: a clean reply passes");
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: prevBroken }).item(D, { sources: [`chat:s_x:${r2}`] }), false, "D-1 unreadable → not sent");
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: prevBroken }).item(D, { sources: [`chat:s_ok:${v2}`] }), false, "the whole day can't be judged");
});

test("same millisecond: the author's line and a hidden reply share one id → not sent; the author's line alone → sent, no log read", async () => {
  const w = await world();
  await consent(w, "revoked");
  const r0 = at(D, 8);
  const t = at(D, 8, 30, 0, 123);
  await log(w, [
    { at: r0, conversationId: "s_m", role: "assistant", text: "heron SECRET", read: [w.secret] },
    { at: t, conversationId: "s_m", role: "user", text: "嗯" },
    { at: t, conversationId: "s_m", role: "assistant", text: "接着 SECRET", read: [] },
    { at: t, conversationId: "s_n", role: "user", text: "干净" },
    { at: t, conversationId: "s_n", role: "assistant", text: "干净的回复", read: [] },
  ]);
  const id = `chat:s_m:${t}`;
  await traces(w, D, [said("s_m", t, "嗯"), replied("s_m", t, "接着 SECRET"), said("s_n", t, "干净"), replied("s_n", t, "干净的回复")]);
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [id] }), false, "every line of (conversation, at) must pass");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [`chat:s_n:${t}`] }), true, "control: both lines pass");
  // stored after 50: the hidden reply was never stored, only the author's words under that id
  await traces(w, D2, [said("s_m", t, "嗯")]);
  const c = counting(w);
  assert.equal(await createDaySendable({ dataDir: w.dir, readLogDay: c.read }).item(D2, { sources: [id] }), true);
  assert.equal(c.calls.length, 0, "the author's words are not looked up in the log");
});

test("a broken consent file: nothing is sent (items, questions, answers)", async () => {
  const w = await world();
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "x")]);
  await fs.writeFile(path.join(w.dir, "consent.json"), "{ not json");
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.question(D, { text: "问", sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.answer(D, { sources: [`chat:s_a:${a1}`] }), false);
});

test("a broken stored-records file: that day sends nothing, another day still does; answers fail closed", async () => {
  const w = await world();
  await consent(w, "granted");
  const a1 = at(D, 9);
  const b1 = at(D2, 9);
  await traces(w, D2, [said("s_b", b1, "y")]);
  await fs.mkdir(path.dirname(w.p.traces(D)), { recursive: true });
  await fs.writeFile(w.p.traces(D), "{ broken");
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.item(D2, { sources: [`chat:s_b:${b1}`] }), true, "the other day is judged on its own records");
  assert.equal(await s.answer(D2, { sources: [`chat:s_b:${b1}`] }), false, "answerGuard can't read every stored file → held");
  assert.equal(await s.answer(D2, {}), false);
});

test("questions: sources required and all passing; purged stand-in and legacy strings never; answers by answerSendable", async () => {
  const w = await world();
  await consent(w, "revoked");
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "x"), cc(w, "cc:heron-1", at(D, 10))]);
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.question(D, { text: "为什么烦？" }), false, "no sources");
  assert.equal(await s.question(D, { text: "为什么烦？", sources: [] }), false);
  assert.equal(await s.question(D, "为什么烦？"), false, "legacy string row");
  assert.equal(await s.question(D, { text: PURGED_QUESTION, sources: [`chat:s_a:${a1}`] }), false, "purged stand-in");
  assert.equal(await s.question(D, { text: "heron 怎样了？", sources: [`chat:s_a:${a1}`, "cc:heron-1"] }), false, "one source revoked");
  assert.equal(await s.question(D, { text: "为什么烦？", sources: [`chat:s_a:${a1}`] }), true);
  // answers: exactly the nightly's answerSendable (32 §3)
  assert.equal(await s.answer(D, { sources: ["cc:heron-1"] }), false, "its question quoted a revoked project's kept record");
  assert.equal(await s.answer(D, { sources: ["cc:gone"] }), false, "a source no longer stored (purged)");
  assert.equal(await s.answer(D, { sources: [`chat:s_a:${a1}`] }), true);
  assert.equal(await s.answer(D, {}), false, "sourceless, asked on/after a revoked project's kept record: unprovable");
  assert.equal(await s.answer("2026-11-01", {}), true, "sourceless, asked before any held record, no purge: provable");
  // a day that only has its answer left: only the answer goes, behind a fixed label
  assert.equal(qaText("heron 怎样了？", false, "挺好", true), `${ANSWER_ALONE}挺好`);
  assert.equal(qaText("为什么烦？", true, "需求变了", true), "问：为什么烦？ 答：需求变了");
  assert.equal(qaText("为什么烦？", false, "需求变了", false), undefined);
});

test("answers while some project is read-only: sourceless never; with sources only when none is held", async () => {
  const w = await world();
  await consent(w, "memory-off");
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "x"), cc(w, "cc:heron-1", at(D, 10))]);
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.answer("2026-11-01", {}), false);
  assert.equal(await s.answer(D, { sources: ["cc:heron-1"] }), false);
  assert.equal(await s.answer(D, { sources: [`chat:s_a:${a1}`] }), true);
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), true);
});

test("a team-folder record (code-only, never sent by the nightly) can't vouch for an item", async () => {
  const w = await world();
  await consent(w, "granted");
  const a1 = at(D, 9);
  await traces(w, D, [said("s_a", a1, "x"), { id: `drive:f1:${at(D, 10)}`, source: "drive", projectId: "drive:f1", at: at(D, 10), text: "团队文件夹改动", untrusted: true }]);
  const s = createDaySendable({ dataDir: w.dir });
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`, `drive:f1:${at(D, 10)}`] }), false);
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), true);
});

test("an item citing a stored answer record is judged by the answer rule", async () => {
  const w = await world();
  await consent(w, "revoked");
  const q = answerTraceId("2026-11-19", "heron 怎样了？");
  await traces(w, D, [{ id: q, source: "answer", at: at(D, 7), text: "Q: heron 怎样了？ — author answered: 好", untrusted: false, meta: { sources: ["cc:heron-0"] } }]);
  await traces(w, "2026-11-19", [cc(w, "cc:heron-0", at("2026-11-19", 10))]);
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [q] }), false);
  await consent(w, "granted");
  assert.equal(await createDaySendable({ dataDir: w.dir }).item(D, { sources: [q] }), true, "control");
});

test("excludeDays: an excluded day sends nothing (items, questions, answers); other days unaffected; default empty", async () => {
  const w = await world();
  await consent(w, "granted");
  const a1 = at(D, 9);
  const b1 = at(D2, 9);
  await traces(w, D, [said("s_a", a1, "x")]);
  await traces(w, D2, [said("s_b", b1, "y")]);
  const plain = createDaySendable({ dataDir: w.dir });
  await plain.ready(); assert.equal(plain.excluded(D), false, "no day excluded in the config"); // 61 step 4 postreview S3-4: was plain.excludeDays.size === 0
  assert.equal(await plain.item(D, { sources: [`chat:s_a:${a1}`] }), true);
  const s = createDaySendable({ dataDir: w.dir, excludeDays: new Set([D]) });
  assert.equal(s.excluded(D), true);
  assert.equal(s.excluded(D2), false);
  assert.equal(await s.item(D, { sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.question(D, { text: "q", sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.answer(D, { sources: [`chat:s_a:${a1}`] }), false);
  assert.equal(await s.item(D2, { sources: [`chat:s_b:${b1}`] }), true);
});

test("the author's own words are never looked up in the log (count)", async () => {
  const w = await world();
  await consent(w, "granted");
  const ts = Array.from({ length: 12 }, (_, i) => said("s_a", at(D, 9, i), `第 ${i} 句`));
  await traces(w, D, ts);
  const c = counting(w);
  const s = createDaySendable({ dataDir: w.dir, readLogDay: c.read });
  for (const t of ts) assert.equal(await s.item(D, { sources: [t.id] }), true);
  assert.equal(c.calls.length, 0);
  assert.equal(s.stats.logReads, 0);
  assert.equal(s.stats.judgeLogs, 0);
  assert.equal(s.stats.traceReads, 1, "one read of the day's stored records");
});

test("performance: 90 fictional days — each UTC log file read once, reads bounded, every day's records read once", async (t) => {
  const w = await world(); // no consent file: nothing granted, nothing read-only
  const first = "2026-08-01";
  const days = Array.from({ length: 90 }, (_, i) => addDays(first, i));
  const files = new Map<string, LogLine[]>();
  const stored = new Map<string, DayTraces>();
  const items: { day: string; sources: string[] }[] = [];
  const put = (e: LogLine & { text: string }) => { const k = String(e.at).slice(0, 10); (files.get(k) ?? files.set(k, []).get(k)!).push(e); };
  days.forEach((day, n) => {
    const ts: Trace[] = [];
    for (let i = 0; i < 100; i++) { // 200 lines a day: 100 turns
      const u = at(day, 8 + Math.floor(i / 30), (i * 2) % 60);
      const r = at(day, 8 + Math.floor(i / 30), (i * 2) % 60, 30);
      put({ at: u, conversationId: `s_${day}`, role: "user", text: `u${i}` });
      put({ at: r, conversationId: `s_${day}`, role: "assistant", text: `r${i}`, read: [] });
      ts.push(said(`s_${day}`, u, `u${i}`), replied(`s_${day}`, r, `r${i}`));
    }
    // three conversations that go on for days (judgeLog looks back for them)
    for (const [conv, from, to] of [["s_long1", 10, 40], ["s_long2", 30, 60], ["s_long3", 55, 89]] as const)
      if (n >= from && n <= to) put({ at: at(day, 21), conversationId: conv, role: "assistant", text: "长对话", read: [] });
    stored.set(day, { date: day, collectedAt: "", sources: [], traces: ts });
    for (let k = 0; k < 12; k++) { // 12 items a day, 2–3 sources, about half of them Gohan replies
      const i = k * 8;
      items.push({ day, sources: [ts[2 * i]!.id, ts[2 * i + 1]!.id, ...(k % 2 ? [ts[2 * i + 2]!.id] : [])] });
    }
  });
  const reads = new Map<string, number>();
  const readLogDay: ReadLogDay = async (d) => { reads.set(d, (reads.get(d) ?? 0) + 1); return files.get(d) ?? []; };
  let traceReads = 0;
  const readTraces = async (d: string) => { traceReads++; return stored.get(d) ?? null; };
  const s = createDaySendable({ dataDir: w.dir, readLogDay, readTraces });
  const t0 = performance.now();
  let ok = 0;
  for (const it of items) if (await s.item(it.day, it)) ok++;
  const ms = performance.now() - t0;
  t.diagnostic(`90 days × 12 items (${items.length}), ${[...files.values()].reduce((a, x) => a + x.length, 0)} log lines: ${ms.toFixed(0)} ms, ${[...reads.values()].reduce((a, b) => a + b, 0)} log reads, ${traceReads} record reads`);
  assert.equal(ok, items.length, "all clean: none held (not a vacuous pass)");
  for (const [d, n] of reads) assert.equal(n, 1, `UTC file ${d} read ${n} times`);
  assert.ok(reads.size <= days.length + 3, `${reads.size} files read (bound: days + window + one look-back step)`);
  assert.ok(reads.size <= days.length * (3 + 30), "the generic bound");
  assert.equal(traceReads, days.length);
  assert.equal(s.stats.judgeLogs, days.length);
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
});
