import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assistantSource, addDays } from "../src/core/traces";
import { readToday, ONCE_LINE } from "../src/core/todayLog";
import { ONCE_LOOKBACK_DAYS } from "../src/core/onceReplies";

// docs/gohan/50 review I1: a conversation is a session that ends only after 6 idle hours, so it can run for days and its
// 「只这一次」 read can sit in a file before D-1. The nightly and 「看文字」 read back to where it began. Fictional data.
process.env.TZ = "Asia/Shanghai"; // the reviewer's case: UTC+8, nothing said at night

async function logDir(entries: Record<string, unknown>[]) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "once-long-"));
  // the writer names files by the UTC date of `at` (assistant.ts log())
  for (const e of entries) await fs.appendFile(path.join(d, `${String(e.at).slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
  return d;
}
const sh = (local: string) => new Date(`${local}+08:00`).toISOString(); // a Shanghai wall-clock time

test("I1: read once at 07:30 the day before (in the UTC file two days back), follow-ups through the day — none leaks on the next day", async () => {
  const d = await logDir([
    { at: sh("2026-11-19T07:30:00"), conversationId: "s", role: "user", text: "读一下项目 X" },
    { at: sh("2026-11-19T07:30:30"), conversationId: "s", role: "assistant", text: "X 里写着 SECRET-0", read: ["proj:/x"] },
    { at: sh("2026-11-19T12:00:00"), conversationId: "s", role: "assistant", text: "SECRET-1", read: [] },
    { at: sh("2026-11-19T17:00:00"), conversationId: "s", role: "assistant", text: "SECRET-2", read: [] },
    { at: sh("2026-11-19T22:30:00"), conversationId: "s", role: "assistant", text: "SECRET-3", read: [] },
    { at: sh("2026-11-20T02:00:00"), conversationId: "s", role: "user", text: "再说说" },
    { at: sh("2026-11-20T02:00:30"), conversationId: "s", role: "assistant", text: "SECRET-4", read: [] },
  ]);
  assert.equal(sh("2026-11-19T07:30:30").slice(0, 10), "2026-11-18", "the one-time read is in the UTC file before D-1");
  const t = (await assistantSource(d, new Set()).collect("2026-11-20")).traces.map((x) => x.text);
  assert.deepEqual(t, ["author said: 再说说"]);
  const r = await readToday(d, "2026-11-20", new Set());
  assert.deepEqual(r.turns.map((x) => x.text), ["再说说", ONCE_LINE]);
  assert.ok(!JSON.stringify(r).includes("SECRET") && !t.join().includes("SECRET"));
});

test("a long conversation with no one-time read is kept as it is, and reading back stops where it began", async () => {
  const lines: Record<string, unknown>[] = [];
  for (let i = 5; i >= 0; i--) lines.push({ at: sh(`${addDays("2026-11-20", -i)}T12:00:00`), conversationId: "long", role: "assistant", text: `第 ${i} 天`, read: [] });
  const d = await logDir(lines);
  await fs.mkdir(path.join(d, `${addDays("2026-11-20", -8)}.jsonl`)); // unreadable, but before the conversation began: never read
  const r = await assistantSource(d, new Set()).collect("2026-11-20");
  assert.deepEqual(r.traces.map((x) => x.text), ["assistant replied: 第 0 天"]);
  assert.deepEqual(r.errors, []);
});

test("fail closed: still going after ONCE_LOOKBACK_DAYS files — that conversation's replies are hidden; the author's words and others stay", async () => {
  const D = "2026-11-20";
  const lines: Record<string, unknown>[] = [];
  for (let i = ONCE_LOOKBACK_DAYS + 5; i >= 0; i--) lines.push({ at: sh(`${addDays(D, -i)}T12:00:00`), conversationId: "endless", role: "assistant", text: `REPLY-${i}`, read: [] });
  lines.push({ at: sh(`${D}T12:00:10`), conversationId: "endless", role: "user", text: "我说的话" });
  lines.push({ at: sh(`${D}T13:00:00`), conversationId: "other", role: "assistant", text: "另一段对话", read: [] });
  const d = await logDir(lines);
  assert.deepEqual((await assistantSource(d, new Set()).collect(D)).traces.map((x) => x.text), ["author said: 我说的话", "assistant replied: 另一段对话"]);
  assert.deepEqual((await readToday(d, D, new Set())).turns.map((x) => x.text), [ONCE_LINE, "我说的话", "另一段对话"]);
});

test("fail closed: an earlier file of a running conversation can't be read — its replies are hidden and the error is reported", async () => {
  const D = "2026-11-20";
  const d = await logDir([
    { at: sh(`${addDays(D, -1)}T12:00:00`), conversationId: "c", role: "assistant", text: "REPLY-Y", read: [] },
    { at: sh(`${D}T12:00:00`), conversationId: "c", role: "assistant", text: "REPLY-T", read: [] },
  ]);
  await fs.mkdir(path.join(d, `${addDays(D, -2)}.jsonl`)); // EISDIR
  const r = await assistantSource(d, new Set()).collect(D);
  assert.deepEqual(r.traces, []);
  assert.equal(r.errors.length, 1);
});

test("M3: a one-time reply with no text still marks its conversation (nightly and 看文字)", async () => {
  const D = "2026-11-20";
  const d = await logDir([
    { at: sh(`${D}T10:00:00`), conversationId: "e", role: "assistant", text: "", read: ["proj:/x"] },
    { at: sh(`${D}T10:01:00`), conversationId: "e", role: "assistant", text: "SECRET-E", read: [] },
  ]);
  assert.deepEqual((await assistantSource(d, new Set()).collect(D)).traces, []);
  assert.deepEqual((await readToday(d, D, new Set())).turns.map((x) => x.text), [ONCE_LINE]);
});
