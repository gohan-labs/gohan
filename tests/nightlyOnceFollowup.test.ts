import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assistantSource, addDays } from "../src/core/traces";
import { onceHidden } from "../src/core/onceReplies";

// docs/gohan/50: the nightly no longer keeps the replies that FOLLOW a 「只这一次」 read in the same conversation
// (`read` is per turn, the history keeps what was read). Same rule as 「看文字」 (onceReplies.ts). Fictional data only.

const D = "2026-11-20";
// local times (the nightly's day is the local day; files are named by the UTC date, as assistant.ts writes them)
const at = (day: string, hh: number, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).toISOString();
async function logDir(entries: Record<string, unknown>[]) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "once-followup-"));
  for (const e of entries) await fs.appendFile(path.join(d, `${String(e.at).slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
  return d;
}
const texts = async (d: string, granted: string[], day = D) => (await assistantSource(d, new Set(granted)).collect(day)).traces.map((t) => t.text);

test("a follow-up after a one-time read is dropped; the author's words and another conversation stay", async () => {
  const d = await logDir([
    { at: at(D, 15), conversationId: "cx", role: "user", text: "读一下项目 X" },
    { at: at(D, 15, 1), conversationId: "cx", role: "assistant", text: "X 里写着 SECRET-ONE", read: ["proj:/x"] },
    { at: at(D, 15, 2), conversationId: "cx", role: "user", text: "第二点详细说说" },
    { at: at(D, 15, 3), conversationId: "cx", role: "assistant", text: "第二点是 SECRET-TWO", read: [] },
    { at: at(D, 15, 4), conversationId: "cy", role: "assistant", text: "另一段对话，照常", read: [] },
  ]);
  const t = await texts(d, []);
  assert.deepEqual(t, ["author said: 读一下项目 X", "author said: 第二点详细说说", "assistant replied: 另一段对话，照常"]);
  assert.ok(!t.join().includes("SECRET"));
});

test("a reply BEFORE the one-time read stays; only that one and the later ones go", async () => {
  const d = await logDir([
    { at: at(D, 9), conversationId: "c", role: "assistant", text: "早上的普通回复", read: [] },
    { at: at(D, 9, 5), conversationId: "c", role: "assistant", text: "SECRET-A", read: ["proj:/x"] },
    { at: at(D, 9, 6), conversationId: "c", role: "assistant", text: "SECRET-B", read: [] },
  ]);
  assert.deepEqual(await texts(d, []), ["assistant replied: 早上的普通回复"]);
});

test("a conversation that read a one-time project the day before still drops today's follow-up", async () => {
  const y = addDays(D, -1);
  const d = await logDir([
    { at: at(y, 23, 50), conversationId: "cz", role: "assistant", text: "昨晚的 SECRET-Y", read: ["proj:/x"] },
    { at: at(D, 0, 10), conversationId: "cz", role: "user", text: "接着说" },
    { at: at(D, 0, 11), conversationId: "cz", role: "assistant", text: "接着说 SECRET-Z", read: [] },
  ]);
  assert.deepEqual(await texts(d, []), ["author said: 接着说"]);
});

test("legacy: a reply with no `read` that put a note on screen is dropped, and so are its conversation's later replies", async () => {
  const d = await logDir([
    { at: at(D, 16), conversationId: "cn", role: "assistant", text: "便签里有 SECRET-N", note: { title: "x" } },
    { at: at(D, 16, 1), conversationId: "cn", role: "assistant", text: "接着 SECRET-N2" },
    { at: at(D, 16, 2), conversationId: "co", role: "assistant", text: "旧格式：没有便签" },
  ]);
  assert.deepEqual(await texts(d, []), ["assistant replied: 旧格式：没有便签"]);
});

test("a project allowed for good: the reply and its follow-up are kept", async () => {
  const d = await logDir([
    { at: at(D, 17), conversationId: "ca", role: "assistant", text: "项目 B 的进度", read: ["proj:/b"] },
    { at: at(D, 17, 1), conversationId: "ca", role: "assistant", text: "第二点也好", read: [] },
  ]);
  assert.deepEqual(await texts(d, ["proj:/b"]), ["assistant replied: 项目 B 的进度", "assistant replied: 第二点也好"]);
});

test("time order, not file order: a line appended out of order is judged by its time", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "once-followup-"));
  const f = path.join(d, `${at(D, 12).slice(0, 10)}.jsonl`);
  // the follow-up was written to the file BEFORE the one-time reply, but it came after it
  await fs.writeFile(f, [
    { at: at(D, 12, 2), conversationId: "c", role: "assistant", text: "SECRET-LATER", read: [] },
    { at: at(D, 12, 1), conversationId: "c", role: "assistant", text: "SECRET-FIRST", read: ["proj:/x"] },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.deepEqual(await texts(d, []), []);
});

test("onceHidden: one rule — the user's lines are never hidden; a reply without a conversation hides only itself", () => {
  const lines = [
    { role: "assistant", read: ["proj:/x"] },
    { role: "assistant", read: [] },
    { role: "user", conversationId: "c" },
    { role: "assistant", conversationId: "c", read: ["proj:/x"] },
    { role: "user", conversationId: "c" },
    { role: "assistant", conversationId: "c", read: [] },
    { role: "assistant", conversationId: "d" },
  ];
  assert.deepEqual(onceHidden(lines, new Set()), [true, false, false, true, false, true, false]);
});
