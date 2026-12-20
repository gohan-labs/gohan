import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexDay, headOf, listHeads, listSessionFiles, readFirstLine } from "../src/core/codexHistory";

// 16 方案 §13 B12 — Codex session logs → per-day records. Fixtures in tests/fixtures/codex-sessions are invented;
// their shape follows key names counted on a real Mac (Codex 0.153–0.166), no real content.
process.env.TZ = "Europe/London"; // November: local time = UTC, so the 23:40→00:10 session crosses midnight plainly

const FIXTURES = path.join(import.meta.dirname, "fixtures", "codex-sessions");
const acme = (cwd: string) => cwd === "/work/acme" || cwd.startsWith("/work/acme/");

/** A private copy whose file times match their last event (the day filter uses mtime). */
async function copy(): Promise<string> {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codex-hist-")), "sessions");
  await fs.cp(FIXTURES, dir, { recursive: true });
  for (const f of await listSessionFiles(dir)) {
    const last = (await fs.readFile(f, "utf8")).trim().split("\n").pop()!;
    const at = /"timestamp":"([^"]+)"/.exec(last)?.[1] ?? "2026-11-03T18:00:00Z";
    await fs.utimes(f, new Date(at), new Date(at));
  }
  return dir;
}
const all = (d: unknown) => JSON.stringify(d);
const reasonOf = (d: Awaited<ReturnType<typeof codexDay>>, id: string) => d.skipped.find((s) => path.basename(s.file).includes(id))?.reason;

test("a session crossing midnight is split by each event's own time", async () => {
  const dir = await copy();
  const d2 = await codexDay("2026-11-02", { dir, accept: acme });
  const d3 = await codexDay("2026-11-03", { dir, accept: acme });
  const a2 = d2.sessions.find((s) => s.head.sessionId.endsWith("0001"))!;
  const a3 = d3.sessions.find((s) => s.head.sessionId.endsWith("0001"))!;
  assert.deepEqual(a2.messages.map((m) => [m.role, m.text, m.phase]), [
    ["user", "Draft the release notes for v2", undefined],
    ["assistant", "Reading the changelog first.", "commentary"],
    ["assistant", "Release notes drafted in NOTES.md.", "final_answer"],
  ]);
  assert.deepEqual(a3.messages.map((m) => [m.role, m.text]), [["user", "Now shorten them"], ["assistant", "Shortened to five bullets."]]);
  assert.equal(a3.messages[0]!.images, 1);
  assert.equal(a3.messages[0]!.at, "2026-11-03T00:10:00.000Z");
  assert.equal(a2.start, "2026-11-02T23:50:00.000Z");
  assert.equal(a2.end, "2026-11-02T23:55:00.000Z");
  assert.equal(a2.head.cwd, "/work/acme");
  assert.equal(a2.head.source, "vscode");
  // ids are unique across days and stable on re-read
  const again = await codexDay("2026-11-03", { dir, accept: acme });
  assert.deepEqual(again.sessions.flatMap((s) => s.messages.map((m) => m.id)), d3.sessions.flatMap((s) => s.messages.map((m) => m.id)));
  assert.equal(new Set([...a2.messages, ...a3.messages].map((m) => m.id)).size, 5);
});

test("the day boundary follows the Mac's time zone", async () => {
  const dir = await copy();
  const tz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai"; // 23:50Z on the 2nd is 07:50 on the 3rd
  try {
    const d3 = await codexDay("2026-11-03", { dir, accept: acme });
    const a = d3.sessions.find((s) => s.head.sessionId.endsWith("0001"))!;
    assert.equal(a.messages.length, 5);
    assert.equal((await codexDay("2026-11-02", { dir, accept: acme })).sessions.length, 0);
  } finally {
    process.env.TZ = tz;
  }
});

test("injected context (AGENTS.md, environment, permissions) and tool output never become the user's words", async () => {
  const dir = await copy();
  const d = await codexDay("2026-11-02", { dir, accept: acme });
  assert.ok(d.sessions.length);
  assert.doesNotMatch(all(d), /INJECTED-MARKER|AGENTS\.md|environment_context/);
  const users = d.sessions.flatMap((s) => s.messages.filter((m) => m.role === "user"));
  assert.deepEqual(users.map((m) => m.text), ["Draft the release notes for v2"]); // not duplicated from response_item
});

test("subagent and `codex exec` sessions are excluded and reported", async () => {
  const dir = await copy();
  const d = await codexDay("2026-11-03", { dir, accept: acme });
  assert.doesNotMatch(all(d.sessions), /SUBAGENT-MARKER|EXEC-MARKER/);
  assert.equal(reasonOf(d, "cccc"), "excluded-subagent");
  assert.equal(reasonOf(d, "bbbb"), "excluded-exec");
  // a subagent is recognised by any of its markers, not only the source object
  const base = { type: "session_meta", payload: { id: "x", cwd: "/work/acme", timestamp: "2026-11-03T10:00:00Z", source: "vscode" } };
  for (const extra of [{ thread_source: "subagent" }, { parent_thread_id: "p" }]) {
    const r = headOf(JSON.stringify({ ...base, payload: { ...base.payload, ...extra } }), "f");
    assert.equal("skip" in r && r.skip.reason, "excluded-subagent");
  }
});

test("unknown formats are skipped and reported, never guessed at", async () => {
  const dir = await copy();
  const d = await codexDay("2026-11-03", { dir, accept: acme });
  assert.doesNotMatch(all(d.sessions), /LEGACY-MARKER|FUTURE-MARKER|SHAPE-MARKER|MCP-MARKER|rich_text/);
  assert.equal(reasonOf(d, "dddd"), "unrecognised-first-line"); // an older log without session_meta
  assert.equal(reasonOf(d, "eeee"), "unrecognised-messages"); // a newer version: the model replied, but in events we don't parse
  assert.equal(reasonOf(d, "ffff"), "unrecognised-messages"); // known event, unknown content shape
  assert.equal(reasonOf(d, "1111"), "unknown-source"); // not guessed to be an interactive session
  assert.equal(d.skipped.find((s) => path.basename(s.file).includes("1111"))?.detail, "mcp");
  for (const bad of ["not json", "[]", '{"type":"session_meta","payload":{"id":"x","cwd":"relative","timestamp":"2026-11-03T00:00:00Z","source":"vscode"}}'])
    assert.ok("skip" in headOf(bad, "f"), bad);
});

test("a partly unknown session keeps what it recognises and warns about the rest", async () => {
  const dir = await copy();
  const d = await codexDay("2026-11-03", { dir, accept: acme });
  const s = d.sessions.find((x) => x.head.sessionId.endsWith("0009"))!;
  assert.equal(s.head.source, "cli");
  assert.equal(s.head.cwd, "/work/acme/api");
  assert.deepEqual(s.messages.map((m) => m.text), ["Add a health endpoint", "Added GET /health."]);
  assert.ok(d.warnings.some((w) => w.includes("0009") && /not JSON/.test(w)), d.warnings.join("|"));
  assert.ok(d.warnings.some((w) => w.includes("0009") && /unknown shape/.test(w)), d.warnings.join("|"));
});

test("a session outside the accepted folders is decided on its first line and never read further", async () => {
  const dir = await copy();
  const d = await codexDay("2026-11-03", { dir, accept: acme });
  assert.doesNotMatch(all(d), /OTHER-PROJECT-MARKER/);
  assert.ok(!d.warnings.some((w) => w.includes("0007")) && !d.skipped.some((s) => path.basename(s.file).includes("0007"))); // its broken body would warn if opened
  const other = await codexDay("2026-11-03", { dir, accept: (c) => c === "/work/other" });
  assert.equal(other.sessions.length, 1);
  assert.ok(other.warnings.some((w) => w.includes("0007")));
});

test("files last written before the day are not opened; a missing folder is an empty day", async () => {
  const dir = await copy();
  const [a] = (await listSessionFiles(dir)).filter((f) => f.includes("aaaa"));
  await fs.utimes(a!, new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
  assert.equal((await codexDay("2026-11-03", { dir, accept: acme })).sessions.some((s) => s.head.sessionId.endsWith("0001")), false);
  const none = await codexDay("2026-11-03", { dir: path.join(dir, "nope"), accept: acme });
  assert.deepEqual([none.sessions, none.skipped, none.warnings], [[], [], []]);
});

test("project discovery reads first lines only and lists the user's own sessions", async () => {
  const dir = await copy();
  const { heads, skipped } = await listHeads(dir);
  assert.deepEqual(heads.map((h) => h.cwd).sort(), ["/work/acme", "/work/acme", "/work/acme", "/work/acme/api", "/work/other"]);
  assert.deepEqual(skipped.map((s) => s.reason).sort(), ["excluded-exec", "excluded-subagent", "unknown-source", "unrecognised-first-line"]);
  // a symlinked file is not followed
  await fs.symlink(path.join(dir, "2026", "11", "02"), path.join(dir, "linked"));
  assert.equal((await listHeads(dir)).heads.length, 5);
});

test("the first line is read without loading the whole (possibly huge) file", async () => {
  const f = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codex-head-")), "big.jsonl");
  const head = JSON.stringify({ type: "session_meta", payload: { id: "x", cwd: "/w", timestamp: "2026-11-03T00:00:00Z", source: "vscode", base_instructions: { text: "y".repeat(200_000) } } });
  await fs.writeFile(f, head + "\n" + "z".repeat(1_000_000) + "\n");
  assert.equal(await readFirstLine(f), head);
  await assert.rejects(readFirstLine(f, 100_000), /over 100000 bytes/);
});
