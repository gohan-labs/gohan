import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSources, ConsentStore, readClaudeCodeDay } from "../src/core/sources";

// A fake ~/.claude/projects with two projects (one a git repo) + one memory-only folder.
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "src-"));
  const repo = path.join(root, "code", "tidewell-core");
  const docs = path.join(root, "docs", "trip-plan");
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.mkdir(docs, { recursive: true });
  const cc = path.join(root, "cc");
  const day = "2026-10-29T14:00:00"; // local time, so the local-day test is timezone-proof
  const at = (h: number) => new Date(`2026-10-29T${String(h).padStart(2, "0")}:00:00`).toISOString();
  const lines = (cwd: string) => [
    { type: "ai-title", aiTitle: "修复上传端口", sessionId: "s1" },
    { type: "user", cwd, timestamp: at(14), message: { role: "user", content: "上传链接在手机上打不开，帮我查一下" } },
    { type: "assistant", cwd, timestamp: at(14), message: { content: [{ type: "thinking", thinking: "secret reasoning" }, { type: "text", text: "原因是代理继承了内部端口。" }] } },
    { type: "assistant", cwd, timestamp: at(15), message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(cwd, "app/services/uploads.py") } }] } },
    { type: "user", cwd, timestamp: at(15), message: { content: [{ type: "tool_result", content: "ok" }] } },
    { type: "user", cwd, timestamp: at(15), isSidechain: true, message: { content: "subagent chatter" } },
    { type: "user", cwd, timestamp: new Date("2026-10-27T10:00:00").toISOString(), message: { content: "an older day" } },
  ].map((l) => JSON.stringify(l)).join("\n");
  await fs.mkdir(path.join(cc, "-x-tidewell-core"), { recursive: true });
  await fs.writeFile(path.join(cc, "-x-tidewell-core", "s1.jsonl"), lines(repo));
  await fs.mkdir(path.join(cc, "-x-trip-plan"), { recursive: true });
  await fs.writeFile(path.join(cc, "-x-trip-plan", "s2.jsonl"), lines(docs));
  await fs.mkdir(path.join(cc, "-x-memory-only", "memory"), { recursive: true });
  return { root, cc, repo, docs, day };
}

test("discovery finds every project with sessions, by its REAL path (from cwd), marks git repos", async () => {
  const { cc, repo, docs } = await fixture();
  const found = await discoverSources([], cc);
  assert.deepEqual(found.map((s) => s.path).sort(), [docs, repo].sort());
  const g = found.find((s) => s.path === repo)!;
  assert.equal(g.git, true);
  assert.equal(g.sessions, 1);
  assert.equal(g.label, "tidewell-core");
  assert.ok(g.lastActive);
});

test("a configured repo with no Claude Code sessions is still offered (and merged, not duplicated)", async () => {
  const { cc, repo, root } = await fixture();
  const other = path.join(root, "code", "speakingPractice");
  await fs.mkdir(other, { recursive: true });
  const found = await discoverSources([repo, other], cc);
  assert.equal(found.filter((s) => s.path === repo).length, 1);
  assert.equal(found.find((s) => s.path === other)!.sessions, 0);
});

test("CONSENT: new projects are undecided and NOT readable until the author allows them", async () => {
  const { cc, root } = await fixture();
  const found = await discoverSources([], cc);
  const consent = new ConsentStore(path.join(root, "data"));
  assert.equal(await consent.decision(found[0]!.id), "undecided");
  assert.deepEqual(await consent.granted(found), []);
  await consent.decide([found[0]!], true);
  await consent.decide([found[1]!], false);
  assert.deepEqual((await consent.granted(found)).map((s) => s.id), [found[0]!.id]);
  assert.equal(await consent.decision(found[1]!.id), "denied");
  // revocable
  await consent.decide([found[0]!], false);
  assert.deepEqual(await consent.granted(found), []);
  const audit = (await fs.readFile(path.join(root, "data", "consent-audit.jsonl"), "utf8")).trim().split("\n");
  assert.equal(audit.length, 3);
});

test("a day's digest: the author's asks, Claude's text replies, files changed — no thinking, no tool noise, no subagents, no other days", async () => {
  const { cc, repo } = await fixture();
  const src = (await discoverSources([], cc)).find((s) => s.path === repo)!;
  const [d] = await readClaudeCodeDay(src, "2026-10-29");
  assert.equal(d!.title, "修复上传端口");
  assert.deepEqual(d!.asks, ["上传链接在手机上打不开，帮我查一下"]);
  assert.deepEqual(d!.replies, ["原因是代理继承了内部端口。"]);
  assert.deepEqual(d!.filesChanged, ["app/services/uploads.py"]);
  assert.doesNotMatch(JSON.stringify(d), /secret reasoning|subagent chatter|an older day/);
  assert.deepEqual(await readClaudeCodeDay(src, "2026-10-28"), []);
});

test("a transcript that opens with >64KB before any cwd is still discovered (regression)", async () => {
  const { cc, root } = await fixture();
  const big = path.join(root, "docs", "示例求职");
  await fs.mkdir(big, { recursive: true });
  await fs.mkdir(path.join(cc, "-x-big"), { recursive: true });
  const filler = JSON.stringify({ type: "attachment", data: "x".repeat(100 * 1024) });
  const ts = new Date("2026-08-24T10:00:00Z").toISOString();
  await fs.writeFile(path.join(cc, "-x-big", "s.jsonl"), filler + "\n" + JSON.stringify({ type: "user", cwd: big, timestamp: ts, message: { content: "hi" } }));
  const found = await discoverSources([], cc);
  const s = found.find((x) => x.path === big);
  assert.ok(s, "big project found");
  assert.equal(s!.lastActive, ts, "last activity comes from the content, not the file mtime");
});
