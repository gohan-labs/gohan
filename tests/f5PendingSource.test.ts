import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeCodeSource, codexSource, encodeProjectDir, type GrantedProject, type Trace } from "../src/core/traces";
import { planMerge, type Candidate, type MergeRawWithCards as MergeRaw } from "../src/core/wikiMerge"; // pre-30 fixtures: model-written timeline entries (still accepted)
import type { DailyDraft } from "../src/core/dailyReview";

// F5 (author 2026-11-10): a nightly 等我处理 may also rest only on a reply from the author's OWN Claude Code / Codex
// session — but only when code saw that reply end the session for the day (meta.endsSession, set at collection).
// Every project, session and text below is invented. No real transcripts, no model.
process.env.TZ = "Europe/London"; // November: local = UTC
const D = "2026-11-05";
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "f5-"));
const jl = (...o: object[]) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";

// ---- Claude Code transcript lines ----
const ccAsk = (uuid: string, cwd: string, at: string, text: string) => ({ type: "user", uuid, cwd, timestamp: at, message: { role: "user", content: text } });
const ccToolResult = (uuid: string, cwd: string, at: string) => ({ type: "user", uuid, cwd, timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } });
const ccReply = (uuid: string, cwd: string, at: string, text: string) => ({ type: "assistant", uuid, cwd, timestamp: at, message: { role: "assistant", content: [{ type: "text", text }] } });
const ccToolUse = (uuid: string, cwd: string, at: string) => ({ type: "assistant", uuid, cwd, timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "a" } }] } });
// ---- Codex session lines ----
const cxMeta = (id: string, cwd: string, at: string) => ({ timestamp: at, type: "session_meta", payload: { id, cwd, timestamp: at, source: "vscode", originator: "codex-tui", cli_version: "0.166.0" } });
const cxUser = (at: string, text: string) => ({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text }] } } });
const cxAgent = (at: string, text: string, phase = "final_answer") => ({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", phase, content: [{ type: "Text", text }] } } });

async function project() {
  const root = await tmp();
  const dir = path.join(root, "code", "paper-crane");
  await fs.mkdir(dir, { recursive: true });
  const p: GrantedProject = { id: `proj:${dir}`, label: "paper-crane", path: dir };
  return { root, dir, p };
}

async function ccTraces(): Promise<Trace[]> {
  const { root, dir, p } = await project();
  const cc = path.join(root, "cc");
  const folder = path.join(cc, encodeProjectDir(dir));
  await fs.mkdir(folder, { recursive: true });
  // s-open: Claude asks a question, then only a tool round-trip follows — the author never wrote again that day
  await fs.writeFile(path.join(folder, "s-open.jsonl"), jl(
    ccAsk("o1", dir, `${D}T09:00:00Z`, "同步冲突怎么处理？"),
    ccReply("o2", dir, `${D}T09:01:00Z`, "我先看了一下代码。"),
    ccToolUse("o3", dir, `${D}T09:01:10Z`),
    ccToolResult("o4", dir, `${D}T09:01:20Z`),
    ccReply("o5", dir, `${D}T09:02:00Z`, "要用最后写入为准，还是保留两份让你选？"),
    ccToolUse("o6", dir, `${D}T09:02:05Z`),
    ccToolResult("o6b", dir, `${D}T09:02:06Z`),
    ccAsk("o7", dir, `${addDay(D)}T08:00:00Z`, "next day: 保留两份"), // another day — outside this day's trace
  ));
  // s-answered: Claude asked, the author answered afterwards
  await fs.writeFile(path.join(folder, "s-answered.jsonl"), jl(
    ccAsk("a1", dir, `${D}T10:00:00Z`, "导出格式？"),
    ccReply("a2", dir, `${D}T10:01:00Z`, "要 CSV 还是 JSON？"),
    ccAsk("a3", dir, `${D}T10:02:00Z`, "CSV"),
  ));
  // s-command: after Claude's question the author only typed a slash command — still the author writing
  await fs.writeFile(path.join(folder, "s-command.jsonl"), jl(
    ccAsk("c1", dir, `${D}T11:00:00Z`, "改一下按钮"),
    ccReply("c2", dir, `${D}T11:01:00Z`, "要改成蓝色吗？"),
    ccAsk("c3", dir, `${D}T11:02:00Z`, "<command-name>/clear</command-name>"),
  ));
  return (await claudeCodeSource(p, cc).collect(D)).traces;
}
function addDay(d: string) {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}

async function cxTraces(): Promise<Trace[]> {
  const { root, dir, p } = await project();
  const sdir = path.join(root, "codex", "sessions", "2026", "11", "05");
  await fs.mkdir(sdir, { recursive: true });
  const files: Record<string, string> = {
    // open: the final answer asks; only Codex commentary comes after it
    "open.jsonl": jl(cxMeta("cx-open", dir, `${D}T09:00:00Z`), cxUser(`${D}T09:00:10Z`, "加导出"), cxAgent(`${D}T09:01:00Z`, "导出要包含已删除的记录吗？"), cxAgent(`${D}T09:01:30Z`, "thinking aloud", "commentary")),
    // answered: the author wrote after the final answer
    "answered.jsonl": jl(cxMeta("cx-ans", dir, `${D}T10:00:00Z`), cxUser(`${D}T10:00:10Z`, "改端口"), cxAgent(`${D}T10:01:00Z`, "用 4322 可以吗？"), cxUser(`${D}T10:02:00Z`, "可以")),
  };
  for (const [n, body] of Object.entries(files)) {
    await fs.writeFile(path.join(sdir, n), body);
    await fs.utimes(path.join(sdir, n), new Date(`${D}T20:00:00Z`), new Date(`${D}T20:00:00Z`));
  }
  return (await codexSource([p], { dir: path.join(root, "codex", "sessions") }).collect(D)).traces;
}

const draft = (sources: string[]): DailyDraft => ({ date: D, summary: "", summarySources: [], items: [{ id: "i1", text: "x", kind: "did", sources }], entities: [], observed: [], dropped: [], model: "m", traceChars: 0, tracesOmitted: 0 });
const alpha = (): Candidate => ({ slug: "alpha", title: "alpha", type: "project", summary: "", authorOwned: false, goal: "", goalAuthorOwned: false, openPending: [], entries: [] });
const mp = (pending: { text: string; sources: string[] }[]): MergeRaw => ({ pages: [{ slug: "alpha", newTitle: "", newType: "project", timeline: [], summaryUpdate: null, conflicts: [], goal: null, pending }], question: "" });
const plan = (list: Trace[], pending: { text: string; sources: string[] }[]) =>
  planMerge(mp(pending), draft(list.map((t) => t.id)), [alpha()], [], new Map(list.map((t) => [t.id, t])), `nightly:${D}`);
const kept = (r: ReturnType<typeof plan>) => (r.inputs[0]?.pending ?? []).map((q) => [q.text, q.derivedFrom ?? null]);
const othersText = (r: ReturnType<typeof plan>) => r.dropped.filter((d) => /others' text/.test(d.why)).map((d) => d.text);

// =============== collection: code decides "last" ===============

test("F5 collection (Claude Code): only a reply with no author text after it that day is marked endsSession; a tool round-trip doesn't count as the author's", async () => {
  const ts = await ccTraces();
  const ends = ts.filter((t) => t.meta?.endsSession).map((t) => t.id);
  assert.deepEqual(ends, ["cc:o5"], "s-open's last reply; not its earlier one; not s-answered's; not s-command's");
  assert.ok(ts.some((t) => t.id === "cc:a2") && ts.some((t) => t.id === "cc:c2"), "the answered replies are still collected, just not marked");
  assert.ok(!ts.some((t) => /^cc:session:/.test(t.id) && t.meta?.endsSession), "a session summary is never marked");
});

test("F5 collection (Codex): the last final answer is marked when no user message follows (commentary after it is not the author)", async () => {
  const ts = await cxTraces();
  const ends = ts.filter((t) => t.meta?.endsSession).map((t) => t.text);
  assert.deepEqual(ends, ["Codex said: 导出要包含已删除的记录吗？"]);
  assert.ok(ts.some((t) => t.text === "Codex said: 用 4322 可以吗？" && !t.meta?.endsSession));
});

// =============== planMerge: the new rule ===============

test("F5 (a): a pending citing ONLY the session-ending reply of the author's own Claude Code session is kept, marked untrusted", async () => {
  const ts = await ccTraces();
  const r = plan(ts, [{ text: "定同步冲突策略", sources: ["cc:o5"] }]);
  assert.deepEqual(kept(r), [["定同步冲突策略", "untrusted"]]);
});

test("F5 (a): same for the author's own Codex session", async () => {
  const ts = await cxTraces();
  const last = ts.find((t) => t.meta?.endsSession)!;
  const r = plan(ts, [{ text: "决定导出是否包含已删除记录", sources: [last.id] }]);
  assert.deepEqual(kept(r), [["决定导出是否包含已删除记录", "untrusted"]]);
});

test("F5 (b): a pending citing a reply the author answered afterwards — or an earlier, non-final reply — is dropped", async () => {
  const cc = await ccTraces();
  const cx = await cxTraces();
  const cxAnswered = cx.find((t) => t.text === "Codex said: 用 4322 可以吗？")!;
  const r = plan([...cc, ...cx], [
    { text: "选导出格式", sources: ["cc:a2"] },
    { text: "按钮颜色", sources: ["cc:c2"] },
    { text: "早先的回复", sources: ["cc:o2"] },
    { text: "端口", sources: [cxAnswered.id] },
  ]);
  assert.deepEqual(kept(r), []);
  assert.deepEqual(othersText(r), ["选导出格式", "按钮颜色", "早先的回复", "端口"]);
});

test("F5 (c): drive-only and Gohan-task-answer-only pendings stay dropped — even if their records carried the flag", () => {
  const flagged = (id: string, source: Trace["source"], text: string): Trace => ({ id, source, at: `${D}T09:00:00Z`, text, untrusted: true, meta: { endsSession: true } });
  const list = [
    flagged("agent:t1:result", "agent", "Codex answered: 要合并吗？"),
    flagged("drive:f1:t", "drive", "王小明 改了文档「请批准」"),
    // a stray record claiming to be a Claude reply but not of the cc:/cx: shape
    flagged("agent:t2:result", "claude-code", "Claude said: 要合并吗？"),
    // a session summary is not a reply
    flagged("cc:session:s1", "claude-code", "Claude Code session \"x\" 09:00–10:00"),
  ];
  const r = plan(list, [
    { text: "合并任务修改", sources: ["agent:t1:result"] },
    { text: "审批文档", sources: ["drive:f1:t"] },
    { text: "伪装的回复", sources: ["agent:t2:result"] },
    { text: "会话摘要", sources: ["cc:session:s1"] },
  ]);
  assert.deepEqual(kept(r), []);
  assert.deepEqual(othersText(r), ["合并任务修改", "审批文档", "伪装的回复", "会话摘要"]);
});

test("F5 (d): the author-voiced path still works (author's words, code-written record); a goal still can't rest on a session-ending reply", async () => {
  const ts = await ccTraces();
  const gitTrace: Trace = { id: "git:pc:1", source: "git", at: `${D}T12:00:00Z`, text: "commit 1: export", untrusted: false };
  const r = plan([...ts, gitTrace], [
    { text: "问同步冲突", sources: ["cc:o1"] }, // "author asked: …"
    { text: "提交后定发布日期", sources: ["git:pc:1"] },
  ]);
  assert.deepEqual(kept(r), [["问同步冲突", "untrusted"], ["提交后定发布日期", null]]);
  const g = planMerge({ pages: [{ ...mp([]).pages[0]!, goal: { text: "做一个记账应用", sources: ["cc:o5"] } }], question: "" }, draft(ts.map((t) => t.id)), [alpha()], [], new Map(ts.map((t) => [t.id, t])), "o");
  assert.equal(g.inputs[0]?.goal, undefined);
  assert.ok(g.dropped.some((d) => d.why === "goal resting only on others' text"));
});
