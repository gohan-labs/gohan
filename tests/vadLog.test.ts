import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { appendVadTurn, cleanVadTurn } from "../src/core/voiceDiag";

// docs/gohan/67 A2: the practice page's turn trace (data/vad-logs) holds numbers and fixed words, never what was said —
// whatever the page sends. Checked on the function and through the real server route (own process, temp HOME and data, no
// keys, never port 4321). What the page itself sends: tests/e2e/practice_vadlog_ui.py.

const SAID = "my private sentence about the purple lighthouse";
const ID = "ses_m1abcd2e0f1a2b3c";
const TRACE = [[0, 0.01, 0.12, 0, 0], [100, 0.61, 0.12, 1, 0]];
const GOOD = { phase: "Explain", conversation: true, signal: "ml", reason: "auto", wouldEndAtMs: null, draftChars: 47, draftMidClause: false, learnedPauseMs: 1200, trace: TRACE };
const KEPT = { signal: "ml", reason: "auto", phase: "Explain", conversation: true, draftMidClause: false, learnedPauseMs: 1200, draftChars: 47, trace: TRACE };
// text in every place it could ride along: unknown fields, known fields of the wrong kind, inside the trace
const HOSTILE = { ...GOOD, sessionId: ID, draft: SAID, transcript: SAID, at: SAID, nested: { text: SAID },
  trace: [...TRACE, [200, SAID, 0.1, 1, 0], [300, 0.5, 0.1, 1, 0, SAID], SAID, { text: SAID }] };

const procs: ChildProcess[] = [], dirs: string[] = [];
after(async () => {
  for (const p of procs) p.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vadlog-"))); dirs.push(d); return d; };

test("67 A2: the trace keeps its numbers and fixed words, and drops every piece of text", () => {
  assert.deepEqual(cleanVadTurn(HOSTILE), KEPT);
  const wrongKinds = cleanVadTurn({ phase: SAID, signal: SAID, reason: SAID, conversation: SAID, draftMidClause: SAID, wouldEndAtMs: SAID, learnedPauseMs: SAID, draftChars: SAID, trace: TRACE });
  assert.deepEqual(wrongKinds, { trace: TRACE }, "known names don't let text through");
  for (const bad of [null, SAID, [], {}, { draft: SAID }, { trace: SAID }, { trace: [SAID] }]) assert.equal(cleanVadTurn(bad), null);
});

test("67 A2: text in the session id reaches neither the file name nor the row", async () => {
  const dir = await tmp();
  assert.equal(await appendVadTurn(dir, { ...GOOD, sessionId: "my-private-sentence" }), true);
  assert.equal(await appendVadTurn(dir, { ...GOOD, sessionId: "../../escape" }), true);
  assert.deepEqual(await fs.readdir(path.join(dir, "vad-logs")), ["unknown.jsonl"]);
  assert.doesNotMatch(await fs.readFile(path.join(dir, "vad-logs", "unknown.jsonl"), "utf8"), /private|escape/);
});

test("67 A2: POST /api/vadlog on the real server stores no text, even from a page that still sends the draft", async () => {
  const dir = await tmp(), data = path.join(dir, "data");
  await fs.mkdir(path.join(dir, "home"), { recursive: true });
  const port = await new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  procs.push(spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: path.join(import.meta.dirname, ".."), stdio: "ignore",
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(dir, "home"), SP_DATA_DIR: data, CLAUDE_PROJECTS_DIR: path.join(dir, "cc"), PORT: String(port), SP_FAKE_PROVIDERS: "1", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" } }));
  let cookie = "";
  for (let i = 0; i < 300 && !cookie; i++) {
    try { const r = await fetch(url + "/practice"); if (r.ok) cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; } catch {}
    if (!cookie) await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const r = await fetch(url + "/api/vadlog", { method: "POST", headers: { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: JSON.stringify(HOSTILE) });
  assert.equal(r.status, 200);
  const raw = await fs.readFile(path.join(data, "vad-logs", `${ID}.jsonl`), "utf8");
  assert.doesNotMatch(raw, /lighthouse|private/, "nothing that was said is on disk");
  const { at, ...row } = JSON.parse(raw);
  assert.ok(Number.isFinite(Date.parse(at)), "the time is the server's own");
  assert.deepEqual(row, { sessionId: ID, ...KEPT }, "what diagnosis needs is still there");
});
