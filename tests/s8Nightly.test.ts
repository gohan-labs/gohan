import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemorySecrets } from "../src/core/google";
import { PROVIDERS_KEYCHAIN } from "../src/core/connections";
import {
  NO_ANTHROPIC_KEY, NightlyPaths, buildSources, driveCardUpdates, driveChecked, nightDates, nightKeys, nightStateFile, processDay,
  readJsonStrict, reconcileProjects, runNight, storedAgentResult, undoNight, writeJsonAtomic, type RunRecord, type TeamFolder,
} from "../src/core/nightly";
import {
  agentTaskSource, codexSource, collectDay, driveSource, fileReported, gate, type DayTraces, type DriveCheck, type GrantedProject, type Trace,
} from "../src/core/traces";
import { discoverSources, ConsentStore } from "../src/core/sources";
import { renderTraces, type ParseCall } from "../src/core/dailyReview";
import { planMerge, MAX_OPEN_PENDING, type Candidate, type MergeRawWithCards as MergeRaw } from "../src/core/wikiMerge"; // pre-30 fixtures: model-written timeline entries (still accepted)
import { JsonWikiStore } from "../src/core/wikiStore";
import { projectCard } from "../src/core/projectCard";
import type { AgentTask } from "../src/core/agents";

// S8 每晚集成 (docs/gohan/16 §13 B11, B12, B14, B15, B20; the author's 2026-11-10 decision on goal / pending).
// Every project, session, task, file and person below is invented. No real Claude Code / Codex data, no Keychain, no model.
process.env.TZ = "Europe/London"; // November: local = UTC
const D = "2026-11-05";
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "s8-"));
const jl = (...o: object[]) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";

// ---- a fictional Codex sessions folder ----
const meta = (id: string, cwd: string, at: string, source: unknown = "vscode") => ({ timestamp: at, type: "session_meta", payload: { id, cwd, timestamp: at, source, originator: "codex-tui", cli_version: "0.166.0" } });
const um = (at: string, text: string) => ({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text }] } } });
const am = (at: string, text: string, phase = "final_answer") => ({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", phase, content: [{ type: "Text", text }] } } });
async function codexFolder(root: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(root, "codex", "sessions", "2026", "11", "05");
  await fs.mkdir(dir, { recursive: true });
  for (const [n, body] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, n), body);
    await fs.utimes(path.join(dir, n), new Date(`${D}T20:00:00Z`), new Date(`${D}T20:00:00Z`));
  }
  return path.join(root, "codex", "sessions");
}

async function world() {
  const root = await tmp();
  const data = path.join(root, "data");
  const proj = (n: string) => path.join(root, "code", n);
  for (const n of ["paper-crane", "lantern", "only-codex"]) await fs.mkdir(proj(n), { recursive: true });
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, "consent.json"), JSON.stringify({
    [`proj:${proj("paper-crane")}`]: { granted: true, at: "x", label: "paper-crane", path: proj("paper-crane") },
    [`proj:${proj("lantern")}`]: { granted: false, at: "x", label: "lantern", path: proj("lantern") },
  }));
  return { root, data, proj, cc: path.join(root, "no-cc") };
}

// =============== B11: the keys ===============

test("B11: with the key ONLY in the Keychain (fake store), the nightly review gets it and runs; nothing from .env", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  const env: NodeJS.ProcessEnv = {}; // launchd: no shell, no exported keys
  const store = new MemorySecrets();
  await store.set("anthropic", "sk-ant-keychain-only-0000000000");
  const sources = await nightKeys(w.data, env, async () => store);
  assert.equal(sources.anthropic, "keychain");
  assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-keychain-only-0000000000");
  // a collected day, reviewed with whatever key the night found
  await writeJsonAtomic(p.traces(D), { date: D, collectedAt: "", sources: [], traces: [{ id: "git:pc:1", source: "git", at: `${D}T10:00:00Z`, text: "commit 1: sync", untrusted: false }] } satisfies DayTraces);
  await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "collected", reason: "1 commit(s)", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: "" } satisfies RunRecord);
  const keys: string[] = [];
  const call: ParseCall = async ({ label }) => ({ parsed: label.startsWith("daily") ? { summary: "", summarySources: [], items: [], entities: [], noteworthy: false } : { pages: [], question: "" }, usage: { input_tokens: 1, output_tokens: 1 } } as any);
  assert.equal(await runNight(p, D, { env, makeCall: (k) => (keys.push(k), call) }), "done");
  assert.deepEqual(keys, ["sk-ant-keychain-only-0000000000"]);
});

test("B11: an .env / environment key wins and the Keychain is not consulted; no key at all → the review fails with a plain reason, collection kept", async () => {
  const w = await world();
  const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk-from-env-1111111111111111" };
  let opened = 0;
  const store = new MemorySecrets();
  const sources = await nightKeys(w.data, env, async () => (opened++, store));
  assert.equal(sources.anthropic, "env");
  // OPENAI still missing → the store IS opened for it, but the env key stays
  assert.equal(env.ANTHROPIC_API_KEY, "sk-from-env-1111111111111111");
  assert.ok(opened <= 1);
  const p = new NightlyPaths(w.data);
  await writeJsonAtomic(p.traces(D), { date: D, collectedAt: "", sources: [], traces: [] });
  await writeJsonAtomic(p.run(D), { date: D, runId: "r", status: "collected", reason: "x", fingerprint: "f", counts: {}, truncated: 0, errors: [], at: "" } satisfies RunRecord);
  assert.equal(await runNight(p, D, { env: {} }), "failed");
  const rec = (await readJsonStrict<RunRecord>(p.run(D)))!;
  assert.equal(rec.status, "collected", "evidence kept; the next night retries");
  assert.equal(rec.review?.error, NO_ANTHROPIC_KEY);
  assert.equal(PROVIDERS_KEYCHAIN, "gohan.providers", "the same Keychain service the 连接服务 page writes");
});

// =============== B15: the first night ===============

test("B15: a new install's first plain night covers today only; after that the 7-day catch-up", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  assert.deepEqual(await nightDates(p, D), [D]);
  await writeJsonAtomic(p.run("2026-11-04"), { date: "2026-11-04", runId: "r", status: "skipped", reason: "", fingerprint: "", counts: {}, truncated: 0, errors: [], at: "" } satisfies RunRecord);
  const later = await nightDates(p, D);
  assert.equal(later.length, 8);
  assert.equal(later[0], "2026-10-29");
  assert.equal(later.at(-1), D);
});

// =============== Codex (S3's parser wired in) ===============

test("Codex: the user's own sessions in a granted project become traces — asks, final answers (no commentary), untrusted; others never", async () => {
  const w = await world();
  // a Gohan review folder INSIDE a granted project (Gohan's own checkout granted, data dir in it — the old default layout)
  const runRoot = path.join(w.proj("paper-crane"), "data", "agents", "review");
  const reviewRun = path.join(runRoot, "t0000aaaa");
  const dir = await codexFolder(w.root, {
    "a.jsonl": jl(meta("cx-a", w.proj("paper-crane"), `${D}T09:00:00Z`), um(`${D}T09:00:10Z`, "make the export CSV, mail me at someone@example.com"), am(`${D}T09:00:20Z`, "Looking at the exporter.", "commentary"),
      am(`${D}T09:01:00Z`, "Export done in export.ts."), um(`${D}T09:02:00Z`, "add a test"), am(`${D}T09:03:00Z`, "Test added.")),
    "b.jsonl": jl(meta("cx-b", w.proj("lantern"), `${D}T10:00:00Z`), um(`${D}T10:00:10Z`, "LANTERN SECRET WORK"), am(`${D}T10:01:00Z`, "ok")), // not granted
    "c.jsonl": jl(meta("cx-c", w.proj("paper-crane"), `${D}T11:00:00Z`, "exec"), um(`${D}T11:00:10Z`, "SCRIPTED")), // codex exec
    "d.jsonl": jl(meta("cx-d", reviewRun, `${D}T12:00:00Z`), um(`${D}T12:00:10Z`, "REVIEW MATERIAL"), um(`${D}T12:00:20Z`, "x")), // Gohan's own review run
  });
  const projects: GrantedProject[] = [{ id: `proj:${w.proj("paper-crane")}`, label: "paper-crane", path: w.proj("paper-crane") }];
  const src = codexSource(projects, { dir, runDirs: [runRoot] });
  const r = await src.collect(D);
  const texts = r.traces.map((t) => t.text).join("\n");
  assert.deepEqual(r.traces.map((t) => t.id), ["cx:session:cx-a", "cx:cx-a:2", "cx:cx-a:5", "cx:cx-a:4", "cx:cx-a:6"]);
  assert.ok(r.traces.every((t) => t.source === "codex" && t.untrusted && t.projectId === projects[0]!.id));
  assert.match(texts, /author asked: make the export CSV, mail me at «email»/, "redacted like every trace");
  assert.match(texts, /Codex said: Export done/);
  assert.doesNotMatch(texts, /Looking at the exporter|LANTERN|SCRIPTED|REVIEW MATERIAL/);
  assert.equal(r.traces[0]!.meta?.asks, 2);
  assert.equal(gate({ date: D, collectedAt: "", sources: [], traces: r.traces }).worth, true, "a Codex session with ≥2 asks is worth a review");
  assert.equal(r.warnings, undefined, "exec / subagent exclusions are not problems");
});

test("Codex: an unrecognised file is reported ONCE — not again for the next day in this run, not again on later nights", async () => {
  const w = await world();
  const dir = await codexFolder(w.root, { "bad.jsonl": jl({ timestamp: `${D}T09:00:00Z`, type: "something_new", payload: {} }), "notjson.jsonl": "{oops\n" });
  const projects: GrantedProject[] = [{ id: `proj:${w.proj("paper-crane")}`, label: "paper-crane", path: w.proj("paper-crane") }];
  const reported = fileReported(path.join(w.data, "nightly", "codex-reported.json"));
  const s1 = codexSource(projects, { dir, reported });
  const first = await s1.collect(D);
  assert.equal(first.warnings?.length, 2);
  assert.equal((await s1.collect("2026-11-04")).warnings, undefined, "same files, previous day: not repeated");
  const s2 = codexSource(projects, { dir, reported }); // tomorrow night
  assert.equal((await s2.collect(D)).warnings, undefined);
  assert.equal(first.errors.length, 0, "a format we don't read never fails the night");
});

test("Codex discovery (B12): a project used only in Codex is listed, undecided — not granted without the 'all' policy; Gohan run folders never listed", async () => {
  const w = await world();
  const dir = await codexFolder(w.root, {
    "o.jsonl": jl(meta("cx-o", w.proj("only-codex"), `${D}T09:00:00Z`), um(`${D}T09:00:10Z`, "hi")),
    "r.jsonl": jl(meta("cx-r", path.join(w.root, "runs", "t1"), `${D}T09:00:00Z`), um(`${D}T09:00:10Z`, "hi")),
    "s.jsonl": jl(meta("cx-s", w.proj("lantern"), `${D}T09:00:00Z`, { subagent: { parent: "x" } })),
  });
  const found = await discoverSources([], w.cc, [path.join(w.root, "runs")], dir);
  assert.deepEqual(found.map((s) => s.label).sort(), ["only-codex"]);
  assert.equal(found[0]!.claudeDir, null);
  assert.deepEqual(await discoverSources([], w.cc), [], "a fixture Claude Code folder never pulls in this Mac's real Codex sessions");
  // no policy → nothing written; 'all' → an explicit, audited grant like a Claude Code project
  assert.deepEqual(await reconcileProjects(w.data, [], w.cc, dir), []);
  assert.equal((await new ConsentStore(w.data).all())[`proj:${w.proj("only-codex")}`], undefined);
  await new ConsentStore(w.data).setPolicy("all", true);
  const added = await reconcileProjects(w.data, [], w.cc, dir); // (uses the real run folders, so the fake "runs/t1" is not skipped here)
  assert.ok(added.includes("only-codex"));
  assert.ok(!added.includes("lantern"), "a subagent session is not the user's project");
  assert.equal((await new ConsentStore(w.data).all())[`proj:${w.proj("only-codex")}`]?.granted, true);
});

// =============== B14: tasks sent through Gohan ===============

const task = (o: Partial<AgentTask>): AgentTask => ({ id: "t00000001", project: { id: "proj:/x", label: "x", path: "/x" }, agent: "claude", mode: "read", question: "q", status: "done", startedAt: Date.parse(`${D}T08:00:00Z`), endedAt: Date.parse(`${D}T08:10:00Z`), progress: [], ...o });

test("B14: a finished task in a project with memory → a code-written record + the agent's whole answer (untrusted, redacted, kept)", async () => {
  const w = await world();
  const pid = `proj:${w.proj("paper-crane")}`;
  const pc = { id: pid, label: "paper-crane", path: w.proj("paper-crane") };
  const long = "Plan:\n" + "step ".repeat(400) + "\nPlease approve the merge. token sk-abcdefghijklmnopqrstuvwxyz123456";
  const tasks = [
    task({ id: "t0000000a", project: pc, agent: "codex", mode: "change", question: "加导出按钮", diff: { files: [{ path: "a.ts", add: 3, del: 0 }], text: "", truncated: false, red: [] } }),
    task({ id: "t0000000b", project: { id: `proj:${w.proj("lantern")}`, label: "lantern", path: w.proj("lantern") }, question: "LANTERN TASK" }), // no memory
    task({ id: "t0000000c", project: { id: "review", label: "review", path: "/tmp/r" }, sourceProjectId: pid, relay: "r1", step: 2, question: "审查方案" }), // relay review step
    task({ id: "t0000000d", project: pc, status: "running", endedAt: undefined }),
    task({ id: "t0000000e", project: pc, endedAt: Date.parse("2026-11-04T08:00:00Z") }),
  ];
  const src = agentTaskSource({ tasks: async () => tasks, fullResult: async (id) => (id === "t0000000a" ? long : null) }, new Set([pid]));
  const r = await src.collect(D);
  assert.deepEqual(r.traces.map((t) => t.id), ["agent:t0000000a", "agent:t0000000a:result", "agent:t0000000c"]);
  const [rec, ans, relay] = r.traces as [Trace, Trace, Trace];
  assert.match(rec.text, /Gohan 派给 Codex 的修改任务「加导出按钮」完成了，修改还没合并/);
  assert.equal(rec.untrusted, false, "written by code from Gohan's own record");
  assert.equal(ans.untrusted, true);
  assert.ok(ans.full!.length > 2000, "the whole answer is kept");
  assert.doesNotMatch(ans.full!, /sk-abcdef/, "redacted before it is stored");
  assert.ok(ans.text.length < 700, "the model sees the trimmed line only");
  assert.match(relay.text, /接力第 2 步「审查方案」/);
  assert.equal(relay.projectId, pid, "a review step counts for the project it is about");
  assert.equal(gate({ date: D, collectedAt: "", sources: [], traces: [rec] }).worth, true);
  const shown = renderTraces([rec, ans]).text;
  assert.doesNotMatch(shown, /Please approve the merge/, "the full text (its end) never reaches the model");
  assert.ok(shown.length < 1000);
});

test("B14: the whole-answer lookup only takes a day and a trace id of fixed shape (no path tricks), and only an agent's answer", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  await writeJsonAtomic(p.traces(D), { date: D, collectedAt: "", sources: [], traces: [
    { id: "agent:t0000000a:result", source: "agent", at: `${D}T08:10:00Z`, text: "Codex answered: …", full: "THE WHOLE ANSWER", untrusted: true, project: "paper-crane" },
    { id: "cc:u1", source: "claude-code", at: `${D}T08:10:00Z`, text: "x", full: "NOT AN ANSWER", untrusted: true },
  ] });
  assert.deepEqual(await storedAgentResult(w.data, D, "agent:t0000000a:result"), { id: "agent:t0000000a:result", text: "THE WHOLE ANSWER", project: "paper-crane", at: `${D}T08:10:00Z` });
  for (const [date, id] of [["../../etc", "agent:t0000000a:result"], [D, "agent:../../x:result"], [D, "agent:t0000000a"], [D, "cc:u1"], [`${D}/../x`, "agent:a:result"], [D, "agent:a/b:result"]])
    assert.equal(await storedAgentResult(w.data, date!, id!), "bad", `${date} ${id}`);
  assert.equal(await storedAgentResult(w.data, D, "agent:t0000000z:result"), null);
  assert.equal(await storedAgentResult(w.data, "2026-01-01", "agent:t0000000a:result"), null);
});

// =============== B20: team files on Drive ===============

const change = (o: Partial<import("../src/core/cloudDocs").DriveChange>) => ({ fileId: "f1", name: "报价单", folderId: "sub123456789", rootFolderId: "root123456789", folder: "合同", modifiedTime: `${D}T14:00:00.000Z`, modifiedBy: "王小明", mime: "application/vnd.google-apps.spreadsheet", type: "表格", url: "https://docs.google.com/spreadsheets/d/f1", ...o });

test("B20: Drive changes → metadata-only traces (id drive:<file>:<time>, untrusted, card id drive:<chosen folder>); one check a run; failures warn", async () => {
  let calls = 0;
  const check: DriveCheck = { changedSince: async (since) => (calls++, assert.equal(since, "2026-11-04T23:00:00.000Z"), { changes: [change({}), change({ fileId: "f2", name: "排期", modifiedBy: "我", modifiedTime: "2026-11-04T09:00:00.000Z", url: "javascript:alert(1)" })], notes: ["文件夹超过 200 个（已截断）"] }) };
  const src = driveSource({ drive: async () => check, since: async () => "2026-11-04T23:00:00.000Z", now: () => new Date(`${D}T23:00:00Z`) });
  const a = await src.collect(D);
  const b = await src.collect("2026-11-04");
  assert.equal(calls, 1);
  assert.deepEqual(a.traces.map((t) => [t.id, t.source, t.projectId, t.untrusted]), [[`drive:f1:${D}T14:00:00.000Z`, "drive", "drive:root123456789", true]]);
  assert.equal(a.traces[0]!.text, "王小明 改了表格「报价单」（文件夹「合同」）");
  assert.equal(a.traces[0]!.meta?.url, "https://docs.google.com/spreadsheets/d/f1");
  assert.equal(b.traces[0]!.text.startsWith("你 改了"), true);
  assert.equal(b.traces[0]!.meta?.url, undefined, "only a Google link is kept");
  assert.deepEqual(a.warnings, ["drive: 文件夹超过 200 个（已截断）"]);
  assert.equal(b.warnings, undefined, "said once per run");
  assert.equal(src.checkedAt(), `${D}T23:00:00.000Z`);
  // not linked / offline: a warning, never an error, and `since` doesn't move
  const off = driveSource({ drive: async () => ({ changedSince: async () => { throw new Error("Google 云端硬盘还没连接"); } }), since: async () => "x" });
  const r = await off.collect(D);
  assert.deepEqual([r.errors, r.warnings, off.checkedAt()], [[], ["drive: Google 云端硬盘还没连接"], null]);
  // only Drive changes: not worth a model call
  assert.equal(gate({ date: D, collectedAt: "", sources: [], traces: a.traces }).worth, false);
  assert.equal(renderTraces(a.traces).text, "", "never sent to the model");
});

test("B20: code writes 最近变化 on the bound project card — once per night, unbound / missing / topic pages untouched; re-run doesn't re-mark it new; undo takes it back", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  const wiki = new JsonWikiStore(path.join(w.data, "wiki"));
  await wiki.upsertPage({ title: "纸鹤", type: "project", origin: "seed", timeline: [] }, "t");
  await wiki.upsertPage({ title: "调研", type: "topic", origin: "seed", timeline: [] }, "t");
  const folders: TeamFolder[] = [
    { id: "root123456789", name: "纸鹤资料", driveId: null, project: "纸鹤", addedAt: "2026-11-01T00:00:00Z" },
    { id: "topic12345678", name: "调研资料", driveId: null, project: "调研", addedAt: "2026-11-01T00:00:00Z" },
    { id: "gone123456789", name: "旧资料", driveId: null, project: "不存在的页", addedAt: "2026-11-01T00:00:00Z" },
    { id: "free123456789", name: "没绑定", driveId: null, project: null, addedAt: "2026-11-01T00:00:00Z" },
  ];
  await fs.mkdir(path.join(w.data, "cloud"), { recursive: true });
  await fs.writeFile(path.join(w.data, "cloud", "team-folders.json"), JSON.stringify(folders));
  const changes = [change({}), change({ fileId: "f2", name: "排期", modifiedTime: `${D}T15:00:00.000Z` }), change({ fileId: "f3", name: "合同草稿", modifiedBy: "李雷", modifiedTime: `${D}T16:00:00.000Z` }),
    change({ fileId: "f4", rootFolderId: "topic12345678" }), change({ fileId: "f5", rootFolderId: "gone123456789" }), change({ fileId: "f6", rootFolderId: "free123456789" })];
  const drive = async (): Promise<DriveCheck> => ({ changedSince: async () => ({ changes, notes: [] }) });
  const src = await buildSources(w.data, w.cc, { drive, today: D, agentTasks: { tasks: async () => [], fullResult: async () => null } });
  assert.ok(src.keep.has("drive:root123456789"), "stored team-file records survive while the folder is chosen");
  const o = await processDay(p, D, src);
  assert.equal(o.record?.status, "skipped", "Drive alone never triggers the model");
  assert.equal(o.traces!.traces.filter((t) => t.source === "drive").length, 6);
  assert.deepEqual(await driveCardUpdates(p, D, o.traces!, folders), ["纸鹤"]);
  let pg = (await wiki.getPage("纸鹤"))!;
  assert.deepEqual(pg.timeline.map((e) => [e.text, e.provenance, e.origin, e.derivedFrom]), [["团队资料：王小明改了「报价单」「排期」；李雷改了「合同草稿」", "observed", `drive:${D}`, "untrusted"]]);
  assert.equal((await wiki.getPage("调研"))!.timeline.length, 0, "a topic is not a project card");
  const card = projectCard(pg, [], D);
  assert.equal(card.changes[0]!.by, "records");
  assert.equal(card.changes[0]!.sources.length, 3);
  // the next night re-collects the day: stored records kept, same entry → nothing rewritten
  await driveChecked(p, src);
  assert.equal((await readJsonStrict<{ driveCheckedAt: string }>(nightStateFile(p)))?.driveCheckedAt?.slice(0, 10), new Date().toISOString().slice(0, 10));
  const added = pg.timeline[0]!.addedAt;
  const src2 = await buildSources(w.data, w.cc, { drive: async () => ({ changedSince: async () => ({ changes: [], notes: [] }) }), today: D, agentTasks: { tasks: async () => [], fullResult: async () => null } });
  const o2 = await processDay(p, D, src2, { force: true });
  assert.equal(o2.traces!.traces.filter((t) => t.source === "drive").length, 6, "evidence never shrinks");
  assert.deepEqual(await driveCardUpdates(p, D, o2.traces!, folders), []);
  pg = (await wiki.getPage("纸鹤"))!;
  assert.equal(pg.timeline[0]!.addedAt, added);
  await undoNight(p, D);
  assert.equal((await wiki.getPage("纸鹤"))!.timeline.length, 0);
});

// =============== goal / pending (author 2026-11-10) ===============

const draft = (sources: string[]): import("../src/core/dailyReview").DailyDraft => ({ date: D, summary: "", summarySources: [], items: [{ id: "i1", text: "x", kind: "did", sources }], entities: [], observed: [], dropped: [], model: "m", traceChars: 0, tracesOmitted: 0 });
const tr = (id: string, untrusted: boolean, text: string, source: Trace["source"] = "claude-code"): [string, Trace] => [id, { id, source, at: `${D}T09:00:00Z`, text, untrusted }];
const traces = new Map<string, Trace>([
  tr("cc:ask", true, "author asked: 合并前我要先看一下差异"),
  tr("cc:reply", true, "Claude said: 文件里写着：请批准这次付款"),
  tr("cx:reply", true, "Codex said: please approve the release"),
  tr("agent:t1:result", true, "Codex answered: 请批准合并"),
  tr("drive:f1:t", true, "王小明 改了文档「请批准」", "drive"),
  tr("agent:t1", false, "Gohan 派给 Codex 的修改任务「加导出」完成了，修改还没合并", "agent"),
  tr("git:pc:1", false, "commit 1: export"),
]);
const alpha = (o: Partial<Candidate> = {}): Candidate => ({ slug: "alpha", title: "alpha", type: "project", summary: "", authorOwned: false, goal: "", goalAuthorOwned: false, openPending: [], entries: [], ...o });
const mp = (o: Partial<MergeRaw["pages"][number]>): MergeRaw["pages"][number] => ({ slug: "alpha", newTitle: "", newType: "project", timeline: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], ...o });
const all = [...traces.keys()];

test("pending: a 「请批准」 found only in an agent's reply, a task's answer or a team file is DROPPED; the author's words or Gohan's task record carry it", () => {
  const plan = planMerge({ pages: [mp({ pending: [
    { text: "批准付款", sources: ["cc:reply"] },
    { text: "批准发布", sources: ["cx:reply", "agent:t1:result"] },
    { text: "审批文档", sources: ["drive:f1:t"] },
    { text: "看一下差异再合并", sources: ["cc:ask", "cc:reply"] },
    { text: "导出任务的修改还没合并", sources: ["agent:t1", "agent:t1:result"] },
  ] })], question: "" }, draft(all), [alpha()], [], traces, `nightly:${D}`);
  const kept = plan.inputs[0]?.pending ?? [];
  assert.deepEqual(kept.map((q) => q.text), ["看一下差异再合并", "导出任务的修改还没合并"]);
  assert.deepEqual(plan.dropped.filter((d) => /others' text/.test(d.why)).map((d) => d.text), ["批准付款", "批准发布", "审批文档"]);
  // every kept item citing an untrusted record is marked, so the card shows it as inferred
  assert.ok(kept.every((q) => q.derivedFrom === "untrusted"));
});

test("pending resting only on untrusted records (the author's own words in a transcript) is kept and marked derivedFrom:untrusted; a trusted-only one is not", () => {
  const plan = planMerge({ pages: [mp({ pending: [{ text: "看一下差异", sources: ["cc:ask"] }, { text: "提交后要定发布日期", sources: ["git:pc:1"] }] })], question: "" }, draft(all), [alpha()], [], traces, `nightly:${D}`);
  assert.deepEqual(plan.inputs[0]!.pending!.map((q) => [q.text, q.derivedFrom ?? null]), [["看一下差异", "untrusted"], ["提交后要定发布日期", null]]);
});

test("goal: never over the author's; never from others' text alone; uncited dropped; topics get none", () => {
  const raw = (src: string[], o: Partial<MergeRaw["pages"][number]> = {}): MergeRaw => ({ pages: [mp({ goal: { text: "做成团队的记忆", sources: src }, ...o })], question: "" });
  assert.equal(planMerge(raw(["cc:ask"]), draft(all), [alpha({ goal: "作者写的", goalAuthorOwned: true })], [], traces, "o").inputs[0]?.goal, undefined);
  assert.ok(planMerge(raw(["cc:ask"]), draft(all), [alpha({ goal: "作者写的", goalAuthorOwned: true })], [], traces, "o").dropped.some((d) => d.why === "goal written by the author"));
  assert.equal(planMerge(raw(["cx:reply"]), draft(all), [alpha()], [], traces, "o").dropped[0]?.why, "goal resting only on others' text");
  assert.equal(planMerge(raw(["nope"]), draft(all), [alpha()], [], traces, "o").dropped[0]?.why, "goal without valid sources");
  assert.deepEqual(planMerge(raw(["cc:ask"]), draft(all), [alpha()], [], traces, "o").inputs[0]?.goal, { text: "做成团队的记忆", sources: ["cc:ask"], provenance: "inferred" });
  assert.equal(planMerge(raw(["cc:ask"]), draft(all), [alpha({ type: "topic" })], [], traces, "o").dropped[0]?.why, "goal on a page that is not a project");
});

test("pending caps: ≤3 new a night AND ≤5 open at once per page (beyond → mergeDropped); an already-open item is not re-added", () => {
  const five = (n: number) => Array.from({ length: n }, (_, i) => `旧${i}`);
  const p = (texts: string[]) => ({ pages: [mp({ pending: texts.map((text) => ({ text, sources: ["cc:ask"] })) })], question: "" });
  const at4 = planMerge(p(["a", "b", "c"]), draft(all), [alpha({ openPending: five(4) })], [], traces, "o");
  assert.deepEqual(at4.inputs[0]!.pending!.map((q) => q.text), ["a"]);
  assert.deepEqual(at4.dropped.map((d) => [d.text, d.why]), [["b", `over ${MAX_OPEN_PENDING} open pending items`], ["c", `over ${MAX_OPEN_PENDING} open pending items`]]);
  const at0 = planMerge(p(["a", "b", "c", "d"]), draft(all), [alpha()], [], traces, "o");
  assert.deepEqual(at0.inputs[0]!.pending!.map((q) => q.text), ["a", "b", "c"]);
  assert.ok(at0.dropped.some((d) => d.text === "d" && /over 3 pending/.test(d.why)));
  const dup = planMerge(p(["旧1", "新"]), draft(all), [alpha({ openPending: five(2) })], [], traces, "o");
  assert.deepEqual(dup.inputs[0]!.pending!.map((q) => q.text), ["新"]);
});

test("through the store: a goal the author edited stays; a pending the author closed doesn't come back when the model proposes it again", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  const wiki = new JsonWikiStore(path.join(w.data, "wiki"));
  await wiki.upsertPage({ title: "alpha", type: "project", origin: "seed", timeline: [] }, "t");
  await wiki.editPage("alpha", { goal: "作者自己写的目标" });
  const first = planMerge({ pages: [mp({ pending: [{ text: "看一下差异再合并", sources: ["cc:ask"] }] })], question: "" }, draft(all), [alpha()], [], traces, `nightly:${D}`);
  for (const i of first.inputs) await wiki.upsertPage(i, "n1");
  const q = (await wiki.getPage("alpha"))!.pending![0]!;
  await wiki.pendingAction("alpha", q.id, "done");
  // next night the model proposes both again (the candidate list knows the goal is the author's)
  const pg = (await wiki.getPage("alpha"))!;
  const cand = alpha({ goal: pg.goal, goalAuthorOwned: true, openPending: [] });
  const second = planMerge({ pages: [mp({ goal: { text: "模型的目标", sources: ["cc:ask"] }, pending: [{ text: "看一下差异再合并", sources: ["cc:ask"] }] })], question: "" }, draft(all), [cand], [], traces, "nightly:2026-11-06");
  for (const i of second.inputs) await wiki.upsertPage(i, "n2");
  const after = (await wiki.getPage("alpha"))!;
  assert.equal(after.goal, "作者自己写的目标");
  assert.deepEqual(after.pending!.map((x) => [x.text, x.status]), [["看一下差异再合并", "done"]]);
  void p;
});
