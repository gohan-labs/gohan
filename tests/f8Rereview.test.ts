import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NightlyPaths, TEAM_FOLDERS_BROKEN, buildSources, driveCardUpdates, gohanPromptOpenings, gohanSessions, processDay, readJsonStrict, readTeamFolders, type TeamFolder,
} from "../src/core/nightly";
import { claudeCodeSource, encodeProjectDir, type DayTraces, type DriveCheck, type GrantedProject, type Trace } from "../src/core/traces";
import { JsonWikiStore } from "../src/core/wikiStore";
import { AgentService, buildAskPrompt, type AgentTask } from "../src/core/agents";

// F8 (docs/gohan/19 「F6、F7 复审」 S3-1..S3-4). Every project, session, task, folder, file and person below is invented.
// No real transcripts, no Keychain, no Google, no model. The stop test runs a fake `claude` that ignores SIGINT/SIGTERM.
process.env.TZ = "Europe/London"; // November: local = UTC
const D = "2026-11-05";
const jl = (...o: object[]) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";
const tmp = (p: string) => fs.mkdtemp(path.join(os.tmpdir(), p));
const noTasks = { tasks: async () => [] as AgentTask[], fullResult: async () => null };

// =============== S3-1: a broken team-folders.json is not "no bindings" ===============

const change = (o: Partial<import("../src/core/cloudDocs").DriveChange>) => ({ fileId: "f1", name: "报价单", folderId: "sub123456789", rootFolderId: "root123456789", folder: "合同", modifiedTime: `${D}T14:00:00.000Z`, modifiedBy: "王小明", mime: "application/vnd.google-apps.spreadsheet", type: "表格", url: "https://docs.google.com/spreadsheets/d/f1", ...o });

test("F8 S3-1: a broken team-folders.json keeps the stored drive:* records and the card's team-file line, and warns; a missing file still means no folders", async () => {
  const data = path.join(await tmp("f8-drive-"), "data");
  await fs.mkdir(path.join(data, "cloud"), { recursive: true });
  const p = new NightlyPaths(data);
  const wiki = new JsonWikiStore(path.join(data, "wiki"));
  await wiki.upsertPage({ title: "纸鹤", type: "project", origin: "seed", timeline: [] }, "t");
  const file = path.join(data, "cloud", "team-folders.json");
  const folders: TeamFolder[] = [{ id: "root123456789", name: "纸鹤资料", driveId: null, project: "纸鹤", addedAt: "2026-11-01T00:00:00Z" }];
  await fs.writeFile(file, JSON.stringify(folders));
  // night 1: a good record — the Drive changes are stored and the card gets its line
  const drive = async (): Promise<DriveCheck> => ({ changedSince: async () => ({ changes: [change({}), change({ fileId: "f2", name: "排期", modifiedBy: "李雷", modifiedTime: `${D}T15:00:00.000Z` })], notes: [] }) });
  const o1 = await processDay(p, D, await buildSources(data, path.join(data, "no-cc"), { drive, today: D, agentTasks: noTasks }));
  assert.deepEqual(await driveCardUpdates(p, D, o1.traces!, await readTeamFolders(data)), ["纸鹤"]);
  const storedBefore = (await readJsonStrict<DayTraces>(p.traces(D)))!.traces.filter((t) => t.source === "drive");
  assert.equal(storedBefore.length, 2);
  const cardBefore = (await wiki.getPage("纸鹤"))!.timeline;
  assert.equal(cardBefore.length, 1);
  assert.match(cardBefore[0]!.text, /团队资料：王小明改了「报价单」；李雷改了「排期」/);

  // night 2: the record is broken (not missing) — the night must not read it as "no folders chosen"
  await fs.writeFile(file, "[{\"id\": \"root1234");
  const folders2 = await readTeamFolders(data);
  assert.equal(folders2, null, "broken ≠ empty");
  const src = await buildSources(data, path.join(data, "no-cc"), { drive: async () => ({ changedSince: async () => ({ changes: [], notes: [] }) }), today: D, agentTasks: noTasks });
  assert.equal(src.drive, undefined, "no Drive source tonight");
  assert.equal(src.keepDrive, true);
  const o2 = await processDay(p, D, src, { force: true });
  assert.ok(o2.record!.warnings?.includes(TEAM_FOLDERS_BROKEN), "the night's record carries the warning (the log prints it)");
  assert.deepEqual(o2.traces!.traces.filter((t) => t.source === "drive").map((t) => t.id), storedBefore.map((t) => t.id), "stored team-file records kept");
  assert.deepEqual((await readJsonStrict<DayTraces>(p.traces(D)))!.traces.filter((t) => t.source === "drive"), storedBefore, "and still on disk");
  assert.deepEqual(await driveCardUpdates(p, D, o2.traces!, folders2), [], "card update skipped");
  assert.deepEqual((await wiki.getPage("纸鹤"))!.timeline, cardBefore, "the card's line is untouched (not retracted, not rewritten)");

  // a MISSING file is still "no folders chosen": the old behaviour — stored records go, no warning
  await fs.rm(file, { force: true });
  for (const n of await fs.readdir(path.join(data, "cloud"))) await fs.rm(path.join(data, "cloud", n), { force: true });
  assert.deepEqual(await readTeamFolders(data), []);
  const src3 = await buildSources(data, path.join(data, "no-cc"), { today: D, agentTasks: noTasks });
  assert.equal(src3.keepDrive, undefined);
  const o3 = await processDay(p, D, src3, { force: true });
  assert.equal(o3.traces!.traces.filter((t) => t.source === "drive").length, 0);
  assert.ok(!o3.record!.warnings?.includes(TEAM_FOLDERS_BROKEN));
});

// =============== S3-2 / S3-3: Claude Code sessions ===============

async function ccWorld() {
  const root = await tmp("f8-cc-");
  const data = path.join(root, "data");
  const dir = path.join(root, "code", "paper-crane");
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(data, { recursive: true });
  const cc = path.join(root, "cc");
  const folder = path.join(cc, encodeProjectDir(dir));
  await fs.mkdir(folder, { recursive: true });
  const p: GrantedProject = { id: `proj:${dir}`, label: "paper-crane", path: dir };
  const write = (sid: string, ...lines: object[]) => fs.writeFile(path.join(folder, `${sid}.jsonl`), jl(...lines.map((l) => ({ ...l, sessionId: sid }))));
  return { root, data, dir, cc, p, write };
}
const ask = (uuid: string, cwd: string, at: string, text: string, extra: object = {}) => ({ type: "user", uuid, cwd, timestamp: at, message: { role: "user", content: text }, ...extra });
const reply = (uuid: string, cwd: string, at: string, text: string) => ({ type: "assistant", uuid, cwd, timestamp: at, message: { role: "assistant", content: [{ type: "text", text }] } });
const asksOf = (ts: Trace[]) => ts.filter((t) => t.text.startsWith("author asked: ")).map((t) => t.text);
const AUTHOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AUTHOR2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GOHAN = "55555555-5555-4555-8555-555555555555";

test("F8 S3-2: the prompt-opening fallback looks only at the first real user line — an author session with a Gohan opening in a sidechain, a meta line or a later line stays hers; a real Gohan session is still skipped", async () => {
  const w = await ccWorld();
  const opening = buildAskPrompt("这周进度？", "abc1234 改了导出");
  // sidechain user line first (a subagent got Gohan's prompt), then the author's own line
  await w.write(AUTHOR,
    ask("sc-0", w.dir, `${D}T09:59:00Z`, "<command-name>/clear</command-name>", { isMeta: true }),
    ask("sc-1", w.dir, `${D}T10:00:00Z`, opening, { isSidechain: true }),
    ask("sc-2", w.dir, `${D}T10:01:00Z`, "同步冲突怎么处理？"),
    reply("sc-3", w.dir, `${D}T10:02:00Z`, "用最后写入为准。"),
  );
  // the author pasted Gohan's prompt LATER in her own session
  await w.write(AUTHOR2,
    ask("pl-1", w.dir, `${D}T11:00:00Z`, "帮我看看这个提示词"),
    ask("pl-2", w.dir, `${D}T11:01:00Z`, opening),
    reply("pl-3", w.dir, `${D}T11:02:00Z`, "这个提示词是只读的。"),
  );
  // a real Gohan session in no task record: its first real user line is the opening (a meta line before it doesn't count)
  await w.write(GOHAN,
    ask("gh-0", w.dir, `${D}T12:00:00Z`, "<system-reminder>x</system-reminder>", { isMeta: true }),
    ask("gh-1", w.dir, `${D}T12:00:01Z`, opening),
    reply("gh-2", w.dir, `${D}T12:04:00Z`, "需要你批准付款吗？"),
  );
  const r = await claudeCodeSource(w.p, w.cc, { gohanSessions: async () => new Map(), gohanPromptOpenings: gohanPromptOpenings() }).collect(D);
  assert.deepEqual(r.errors, []);
  const sessions = new Set(r.traces.map((t) => t.meta?.session));
  assert.ok(sessions.has(AUTHOR), "the sidechain's Gohan opening doesn't make the author's session Gohan's");
  assert.ok(sessions.has(AUTHOR2), "a pasted prompt later in the session doesn't either");
  assert.ok(!sessions.has(GOHAN), "a Gohan session whose first real user line is the opening is still skipped");
  assert.deepEqual(asksOf(r.traces).filter((t) => t.includes("同步冲突") || t.includes("帮我看看")), ["author asked: 同步冲突怎么处理？", "author asked: 帮我看看这个提示词"]);
});

test("F8 S3-3: a run manifest that can't be read or parsed fails the Claude Code source; a missing run folder does not", async () => {
  const w = await ccWorld();
  await w.write(AUTHOR, ask("au-1", w.dir, `${D}T14:00:00Z`, "你好"));
  const run = path.join(w.data, "agents", "run");
  // no run folder at all: fine
  assert.equal((await gohanSessions(w.data, async () => [])).size, 0);
  await fs.mkdir(run, { recursive: true });
  await fs.writeFile(path.join(run, "t0000000a.json"), JSON.stringify({ id: "t0000000a", claudeSession: GOHAN }));
  assert.equal((await gohanSessions(w.data, async () => [])).get(GOHAN), Infinity);
  // a broken manifest (truncated JSON)
  await fs.writeFile(path.join(run, "t0000000b.json"), "{\"id\": \"t0000000b\", \"claudeSess");
  await assert.rejects(gohanSessions(w.data, async () => []), /t0000000b/);
  await fs.writeFile(path.join(w.data, "consent.json"), JSON.stringify({ [`proj:${w.dir}`]: { granted: true, at: "x", label: "paper-crane", path: w.dir } }));
  const src2 = await buildSources(w.data, w.cc, { codexDir: path.join(w.root, "no-codex"), agentTasks: noTasks });
  const r = await src2.sources.find((s) => s.name === "claude-code:paper-crane")!.collect(D);
  assert.deepEqual(r.traces, [], "nothing collected on a night the records can't be trusted");
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /task records/);
  // an unreadable manifest (a directory where a file should be → EISDIR) fails too
  await fs.rm(path.join(run, "t0000000b.json"));
  await fs.mkdir(path.join(run, "t0000000c.json"));
  await assert.rejects(gohanSessions(w.data, async () => []), /EISDIR/);
  // an unreadable run folder (a file where the folder should be → ENOTDIR) fails too
  await fs.rm(run, { recursive: true });
  await fs.writeFile(run, "x");
  await assert.rejects(gohanSessions(w.data, async () => []), /ENOTDIR/);
});

// =============== S3-4: Stop escalates to SIGKILL; endedAt is when the process exited ===============

async function stubbornClaude(dir: string) {
  const bin = path.join(dir, "fake-claude.mjs");
  await fs.writeFile(bin, `#!/usr/bin/env node
process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"], apiKeySource: "none", session_id: "s-stubborn", model: "claude-sonnet-5-5", mcp_servers: [] }) + "\\n");
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  return bin;
}
const until = async (f: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("F8 S3-4: Stop on a process that ignores SIGINT and SIGTERM ends it with SIGKILL, and endedAt (in memory and in tasks.json) is when it exited", async (tc) => {
  const dir = await tmp("f8-stop-");
  const proj = path.join(dir, "纸鹤");
  await fs.mkdir(proj);
  const TERM = 250, KILL = 400;
  const svc = new AgentService({ dataDir: path.join(dir, "data"), bin: await stubbornClaude(dir), pollMs: 30, killGraceMs: TERM, hardKillMs: KILL });
  const t = await svc.start({ id: `proj:${proj}`, label: "纸鹤", path: proj, git: false, change: false, codex: false }, "看看进度");
  await until(() => svc.get(t.id)!.claudeSession === "s-stubborn");
  const pid = svc.get(t.id)!.pid!;
  tc.after(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }); // never leave the stubborn fake running if this fails
  const clicked = Date.now();
  assert.equal(await svc.stop(t.id), true);
  assert.equal(svc.get(t.id)!.status, "stopped", "the card shows Stopped at once, as before");
  const firstEnd = svc.get(t.id)!.endedAt!;
  assert.ok(firstEnd >= clicked && firstEnd - clicked < 100);
  await new Promise((r) => setTimeout(r, TERM + 100));
  assert.ok(alive(pid), "SIGINT and SIGTERM are ignored: still running after the SIGTERM");
  await until(() => !alive(pid), TERM + KILL + 2000);
  const died = Date.now();
  assert.ok(died - clicked >= TERM + KILL - 50, "killed by the SIGKILL, not before");
  await until(() => svc.get(t.id)!.endedAt! > firstEnd);
  const ended = svc.get(t.id)!.endedAt!;
  assert.ok(ended - clicked >= TERM + KILL - 50 && ended - died < 500, `endedAt is the exit time (${ended - clicked} ms after Stop)`);
  await until(() => (JSON.parse(readFileSync(path.join(dir, "data", "agents", "tasks.json"), "utf8")) as AgentTask[]).find((x) => x.id === t.id)?.endedAt === ended);
  assert.equal(svc.get(t.id)!.status, "stopped");
});
