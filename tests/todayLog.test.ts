import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readToday, ONCE_LINE, TODAY_MAX_TURNS } from "../src/core/todayLog";
import { addDays, localDay } from "../src/core/traces";

// docs/gohan/49 §1.4: 「看文字」 reads today's conversation from the assistant log — read only, today only, no internal fields.

async function dir() { return fs.mkdtemp(path.join(os.tmpdir(), "todaylog-")); }
const at = (day: string, hh: number, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).toISOString();
const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
async function write(d: string, entries: Record<string, unknown>[]) {
  // the writer names files by the UTC date of `at` (assistant.ts log())
  for (const e of entries) await fs.appendFile(path.join(d, `${String(e.at).slice(0, 10)}.jsonl`), line(e));
}

test("today only, in time order, only time / role / text / status", async () => {
  const d = await dir();
  const today = localDay(new Date());
  const yesterday = addDays(today, -1);
  await write(d, [
    { at: at(today, 9, 30), conversationId: "c1", role: "assistant", text: "早，今天怎么样？", read: [], mailSearch: [{ q: "x" }], tainted: true, taintReasons: ["web"] },
    { at: at(today, 9, 29), conversationId: "c1", role: "user", text: "早" },
    { at: at(yesterday, 22), conversationId: "c0", role: "user", text: "昨天的话" },
    { at: at(today, 10), role: "system", event: "boot" },
    { at: at(today, 11), conversationId: "c2", role: "assistant", text: "（超时，没做完）", timeout: "deadline" },
    { at: at(today, 11, 5), conversationId: "c2", role: "assistant", text: "（已停止）", stopped: true },
    { at: at(today, 11, 6), conversationId: "c2", role: "assistant", text: "（出错，没做完）", failed: true },
  ]);
  const before = await fs.readdir(d);
  const r = await readToday(d, today, new Set());
  assert.equal(r.date, today);
  assert.deepEqual(r.turns.map((t) => t.text), ["早", "早，今天怎么样？", "（超时，没做完）", "（已停止）", "（出错，没做完）"]);
  assert.deepEqual(r.turns.map((t) => t.status ?? null), [null, null, "timeout", "stopped", "failed"]);
  for (const t of r.turns) assert.deepEqual(Object.keys(t).filter((k) => k !== "status").sort(), ["at", "role", "text"]);
  assert.deepEqual(await fs.readdir(d), before, "nothing written");
});

test("a reply that read a project allowed only once is replaced by one line; an always-allowed project is shown", async () => {
  const d = await dir();
  const today = localDay(new Date());
  await write(d, [
    // three separate conversations (a one-time read also hides the LATER replies of its own conversation — test below)
    { at: at(today, 14), conversationId: "c1", role: "assistant", text: "项目 A 里写着秘密 X", read: ["proj:once"] },
    { at: at(today, 14, 1), conversationId: "c2", role: "assistant", text: "项目 B 的进度", read: ["proj:always"] },
    { at: at(today, 14, 2), conversationId: "c3", role: "assistant", text: "两个都读了", read: ["proj:always", "proj:once"] },
  ]);
  const r = await readToday(d, today, new Set(["proj:always"]));
  assert.deepEqual(r.turns.map((t) => t.text), [ONCE_LINE, "项目 B 的进度", ONCE_LINE]);
  assert.equal(r.turns[0]!.status, "once");
  assert.ok(!JSON.stringify(r).includes("秘密 X"));
});

test("missing folder, broken lines and the cap", async () => {
  const d = await dir();
  const today = localDay(new Date());
  assert.deepEqual((await readToday(path.join(d, "none"), today, new Set())).turns, []);
  const many = Array.from({ length: TODAY_MAX_TURNS + 5 }, (_, i) => ({ at: new Date(Date.parse(at(today, 8)) + i * 1000).toISOString(), role: "user", text: `第 ${i} 句` }));
  await write(d, many);
  await fs.appendFile(path.join(d, `${at(today, 8).slice(0, 10)}.jsonl`), "{not json\n");
  const r = await readToday(d, today, new Set());
  assert.equal(r.turns.length, TODAY_MAX_TURNS);
  assert.equal(r.turns.at(-1)!.text, `第 ${TODAY_MAX_TURNS + 4} 句`, "the newest are kept");
});

// independent review of 8018ea6 (1): `read` is per turn but the conversation keeps what it read — a follow-up reply
// with read: [] can repeat it. Every later assistant line of that conversation is hidden; other conversations aren't.
test("after a one-time reply, the later replies of THAT conversation are hidden too; the user's words and other conversations stay", async () => {
  const d = await dir();
  const today = localDay(new Date());
  await write(d, [
    { at: at(today, 15), conversationId: "cx", role: "user", text: "读一下项目 X" },
    { at: at(today, 15, 1), conversationId: "cx", role: "assistant", text: "X 里写着 SECRET-ONE", read: ["proj:once"] },
    { at: at(today, 15, 2), conversationId: "cx", role: "user", text: "第二点详细说说" },
    { at: at(today, 15, 3), conversationId: "cx", role: "assistant", text: "第二点是 SECRET-TWO", read: [] },
    { at: at(today, 15, 4), conversationId: "cy", role: "assistant", text: "另一段对话，正常显示", read: [] },
  ]);
  const r = await readToday(d, today, new Set());
  assert.deepEqual(r.turns.map((t) => t.text), ["读一下项目 X", ONCE_LINE, "第二点详细说说", ONCE_LINE, "另一段对话，正常显示"]);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
});

test("a conversation that read a one-time project YESTERDAY still hides today's follow-up", async () => {
  const d = await dir();
  const today = localDay(new Date());
  const y = addDays(today, -1);
  await write(d, [
    { at: at(y, 23, 50), conversationId: "cz", role: "assistant", text: "昨晚的 SECRET-Y", read: ["proj:once"] },
    { at: at(today, 0, 10), conversationId: "cz", role: "assistant", text: "接着说 SECRET-Z", read: [] },
  ]);
  const r = await readToday(d, today, new Set());
  assert.deepEqual(r.turns.map((t) => t.text), [ONCE_LINE]);
});

// (3) the nightly's legacy rule: no `read` field but a note on screen → hidden (the note may hold project content)
test("a reply logged before `read` existed that put a note on screen is hidden; one without a note is shown", async () => {
  const d = await dir();
  const today = localDay(new Date());
  await write(d, [
    { at: at(today, 16), conversationId: "cn", role: "assistant", text: "旧格式：便签里有 SECRET-N", note: { title: "x" } },
    { at: at(today, 16, 1), conversationId: "co", role: "assistant", text: "旧格式：没有便签" },
  ]);
  const r = await readToday(d, today, new Set());
  assert.deepEqual(r.turns.map((t) => t.text), [ONCE_LINE, "旧格式：没有便签"]);
});
