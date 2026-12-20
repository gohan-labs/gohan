import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { repairStore, readStore, StoreBroken, type StoreOpts } from "../src/core/jsonFile";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { MailRecords, mailSendConnector, noteTurn } from "../src/core/mailSend";
import { repairMailLedger } from "../src/core/repair";

// PLAN_IMPROVE §13.4 — repairs never reset an effect store to empty; the protocol is crash-safe (the marker goes LAST).
type S = { items: { id: string }[] };
const OPTS: StoreOpts<S> = { name: "测试", fallback: () => ({ items: [] }), guard: (x): x is S => !!x && Array.isArray((x as any).items) && (x as any).items.every((i: any) => typeof i?.id === "string") };
const tmp = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wp1br-")), "s.json");

test("protocol: the bad bytes are COPIED aside; the salvage is written; the marker goes last; readers refuse until then", async () => {
  const f = await tmp();
  const raw = JSON.stringify({ items: [{ id: "a" }, { id: 7 }, { id: "b" }] }); // a schema break: one bad entry
  await fs.writeFile(f, raw);
  await assert.rejects(readStore(f, OPTS), StoreBroken);
  const seen: string[] = [];
  const r = await repairStore(f, OPTS, (parsed) => ({ items: ((parsed as any)?.items ?? []).filter((i: any) => typeof i?.id === "string") }), {
    onStep: async (step) => { seen.push(`${step}:${await readStore(f, OPTS).then(() => "readable", () => "refused")}`); },
  });
  assert.deepEqual(seen, ["copied:refused", "written:refused", "unmarked:readable"]);
  assert.deepEqual((await readStore(f, OPTS)).items.map((i) => i.id), ["a", "b"], "salvaged, not emptied");
  const aside = (await fs.readdir(path.dirname(f))).find((n) => n.startsWith("s.json.corrupt-"))!;
  assert.equal(await fs.readFile(path.join(path.dirname(f), aside), "utf8"), raw, "the bad bytes kept");
  assert.ok(r.corruptCopy.endsWith(aside));
});

for (const step of ["copied", "written"] as const) {
  test(`a crash right after '${step}' leaves the store refused and the repair repeatable`, async () => {
    const f = await tmp();
    await fs.writeFile(f, "{oops");
    await assert.rejects(readStore(f, OPTS));
    await assert.rejects(repairStore(f, OPTS, () => ({ items: [{ id: "first" }] }), { onStep: async (s) => { if (s === step) throw new Error("power cut"); } }));
    await assert.rejects(readStore(f, OPTS), StoreBroken, "still refused after the crash");
    await repairStore(f, OPTS, () => ({ items: [{ id: "second" }] }));
    // crashed after the copy → the salvage runs again; after the write → the written salvage is re-validated and kept
    assert.deepEqual((await readStore(f, OPTS)).items, [{ id: step === "copied" ? "second" : "first" }]);
  });
}

test("a file fixed by hand: re-validated; a non-effect store just loses its marker (no copy, no rewrite)", async () => {
  const f = await tmp();
  await fs.writeFile(f, "{oops");
  await assert.rejects(readStore(f, OPTS));
  await fs.writeFile(f, JSON.stringify({ items: [{ id: "hand" }] }));
  const r = await repairStore(f, OPTS, () => { throw new Error("salvage must not run"); });
  assert.equal(r.handFixed, true);
  assert.deepEqual((await readStore(f, OPTS)).items, [{ id: "hand" }]);
});

// ---- the mail ledger (B2: lazy fence) ----
const SELF = "me@gmail.example";
function gmail(sentBodies: { to: string; subject: string; body: string }[] = []) {
  const posts: string[] = [];
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  const api = { async call(m: string, p: string) {
    if (m === "POST") { posts.push(p); return { status: 200, json: { id: "G" + posts.length } }; }
    if (p.endsWith("/profile")) return { status: 200, json: { historyId: "1" } };
    if (p.endsWith("/messages")) return { status: 200, json: { messages: sentBodies.map((_, i) => ({ id: "S" + i })) } };
    const i = Number(/messages\/S(\d+)/.exec(p)?.[1] ?? -1);
    const s = sentBodies[i];
    if (!s) return { status: 404, json: null };
    return { status: 200, json: { id: "S" + i, payload: { mimeType: "text/plain", headers: [{ name: "To", value: s.to }, { name: "Subject", value: s.subject }], body: { data: b64(s.body) } } } };
  } } as any;
  return { api, posts };
}
async function mailEnv(g: ReturnType<typeof gmail>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bm-"));
  const records = new MailRecords(path.join(dir, "mail"));
  const reg = new Registry();
  reg.register(mailSendConnector({ api: () => g.api, canSend: () => true, self: () => SELF, records, docsRoot: async () => path.join(dir, "docs"), dry: () => false, holdMs: 20 }));
  const sessions = new Sessions();
  const svc = new ActionService(reg, sessions, new ActionLog(path.join(dir, "a")), new AlwaysAllow(path.join(dir, "always.json")));
  const s = sessions.get(undefined);
  const draft = async (to: string, subject: string, body: string) => {
    const said = `给 ${to} 写封信`; s.utterance = said; noteTurn(s, said);
    const o = await svc.propose(s, "mail_draft", { draft: "", reply_to: "", reply_all: false, to: [to], cc: [], subject, body }, { utterance: said });
    return ((await svc.confirm((o as any).view.id, (o as any).view.hash, s.id)).result as any).draftId as string;
  };
  return { dir, records, svc, s, draft };
}

test("mail ledger repair: salvaged attempts kept; a pre-repair draft already in Sent → marked sent, no send card", async () => {
  const g = gmail([{ to: "bob@example.com", subject: "周四", body: "周四可以。" }]);
  const e = await mailEnv(g);
  const id = await e.draft("bob@example.com", "周四", "周四可以。");
  await fs.writeFile(path.join(e.dir, "mail", "send-ledger.json"), JSON.stringify({ days: {}, attempts: { a_ok: { id: "a_ok", draftId: "d_x", at: "2026-11-01T00:00:00Z", status: "unknown", to: [], cc: [], subject: "s", bodyHash: "h", newAddrs: [] }, a_bad: { id: 5 } } }));
  await assert.rejects(e.records.ledger(), StoreBroken);
  await repairMailLedger(e.records);
  const l = await e.records.ledger();
  assert.deepEqual(Object.keys(l.attempts), ["a_ok"], "the unknown attempt survives the repair (it still blocks d_x)");
  assert.ok(l.fence);
  await assert.rejects(e.svc.propose(e.s, "mail_send", { draft: id }), /已经发出去了/);
  assert.equal((await e.records.draft(id))!.status, "sent");
  assert.equal(g.posts.length, 0);
});

test("mail ledger repair: a pre-repair draft NOT found in Sent → the card needs the tick, and the SERVER refuses a confirm without it", async () => {
  const g = gmail([]);
  const e = await mailEnv(g);
  const id = await e.draft("bob@example.com", "周四", "周四可以。");
  await e.records.addKnown(["bob@example.com"]); // a known address (new ones are closed on the repair day — next test)
  await fs.writeFile(path.join(e.dir, "mail", "send-ledger.json"), "{oops");
  await assert.rejects(e.records.ledger());
  await repairMailLedger(e.records);
  const v = ((await e.svc.propose(e.s, "mail_send", { draft: id })) as any).view;
  assert.match(v.preview.ack, /我在已发送里看过，没发出/);
  await assert.rejects(e.svc.confirm(v.id, v.hash, e.s.id), /勾选/, "a forged / careless confirm without the tick");
  const v2 = ((await e.svc.propose(e.s, "mail_send", { draft: id })) as any).view;
  await e.svc.confirm(v2.id, v2.hash, e.s.id, { choice: "ack" });
  await heldSettled(e.svc);
  assert.equal(g.posts.length, 1);
  const after = await e.draft("bob@example.com", "周五", "周五也行。"); // written AFTER the repair: no tick
  const v3 = ((await e.svc.propose(e.s, "mail_send", { draft: after })) as any).view;
  assert.equal(v3.preview.ack, undefined);
});

test("mail ledger repair: new addresses closed for the rest of the repair day (they can't be rebuilt from Sent)", async () => {
  const g = gmail([]);
  const e = await mailEnv(g);
  await fs.mkdir(path.join(e.dir, "mail"), { recursive: true });
  await fs.writeFile(path.join(e.dir, "mail", "send-ledger.json"), "{oops");
  await assert.rejects(e.records.ledger());
  await repairMailLedger(e.records);
  const id = await e.draft("stranger@example.com", "你好", "第一次写信。");
  const v = ((await e.svc.propose(e.s, "mail_send", { draft: id })) as any).view;
  await assert.rejects(e.svc.confirm(v.id, v.hash, e.s.id, { choice: "ack" }), /新地址/);
  assert.equal(g.posts.length, 0);
});

// ---- the export index (B3): salvage; a lost Jarvis parent is never re-created automatically; a tick per old document ----
import { Exporter, ExportStore, exportConnector } from "../src/core/cloudExport";
import { fakeDriveTransport, fakeNotionTransport, type FakeDrive, type FakeNotion } from "../src/core/fakeCloud";
import { DocsStore } from "../src/core/docsStore";
import { repairExports } from "../src/core/repair";
const ME = "11111111-1111-1111-1111-111111111111";
async function exportEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bx-"));
  const notion: FakeNotion = { me: ME, workspace: "W", pages: [] } as any;
  const drive: FakeDrive = { files: [] };
  const nCalls: string[] = [], dCalls: string[] = [];
  const nt = fakeNotionTransport(notion, nCalls), dt = fakeDriveTransport(drive, dCalls);
  const file = path.join(dir, "cloud", "exports.json");
  const store = new ExportStore(file);
  const ex = new Exporter({ store, transports: () => ({ notion: nt, gdocs: dt }) });
  const docs = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async () => {} });
  const d1 = await docs.create({ title: "面试复盘", kind: "conversation", body: "第一版。", origin: "assistant", external: false, sources: [] });
  const d2 = await docs.create({ title: "周计划", kind: "conversation", body: "周一。", origin: "assistant", external: false, sources: [] });
  const spec = exportConnector({ docs: () => docs, exporter: ex, available: () => ["notion", "gdocs"] }).actions[0]!;
  return { dir, file, store, ex, notion, drive, nCalls, dCalls, docs, d1, d2, spec };
}

test("export index repair: an unparseable index → nothing re-created on its own: an export refuses (ZERO workspace POSTs / new Jarvis folders) until the parent is pasted", async () => {
  const e = await exportEnv();
  await e.ex.write("notion", e.d1.id, "面试复盘", "第一版。", null); // a real Jarvis parent + page exist in Notion
  const parentId = (await e.store.load()).parents.notion!;
  await fs.writeFile(e.file, "{oops");
  await assert.rejects(e.store.load(), StoreBroken);
  await repairExports(e.store);
  const before = e.nCalls.filter((c) => c.startsWith("POST /v1/pages")).length;
  await assert.rejects(e.ex.write("notion", e.d2.id, "周计划", "周一。", null), /贴.*链接|记录丢了/);
  assert.equal(e.nCalls.filter((c) => c.startsWith("POST /v1/pages")).length, before, "no second Jarvis page, no page at all");
  await assert.rejects(e.ex.restoreParent("notion", "https://www.notion.so/not-a-page"), /链接/);
  await e.ex.restoreParent("notion", `https://www.notion.so/Jarvis-${parentId.replace(/-/g, "")}`);
  await e.ex.write("notion", e.d2.id, "周计划", "周一。", null);
  const tops = (e.notion.pages as any[]).filter((p) => p.parent?.type === "workspace" && !p.in_trash);
  assert.equal(tops.length, 1, "still ONE Jarvis page");
  // a service the author never used: 「那边没有」 lets it create
  await assert.rejects(e.ex.write("gdocs", e.d2.id, "周计划", "周一。", null), /记录丢了/);
  await e.ex.restoreParent("gdocs", null);
  await e.ex.write("gdocs", e.d2.id, "周计划", "周一。", null);
});

test("export index repair: a schema-broken index salvages parents + records; a document WITHOUT a salvaged record needs the tick on its first export", async () => {
  const e = await exportEnv();
  await e.ex.write("notion", e.d1.id, "面试复盘", "第一版。", null);
  const ix = await e.store.load();
  await fs.writeFile(e.file, JSON.stringify({ ...ix, docs: { ...ix.docs, broken: { notion: { url: 5 } } } }));
  await assert.rejects(e.store.load(), StoreBroken);
  await repairExports(e.store);
  const after = await e.store.load();
  assert.equal(after.parents.notion, ix.parents.notion, "parent salvaged");
  assert.ok(after.docs[e.d1.id]?.notion, "d1's record salvaged (it can still be updated / undone)");
  const s = new Sessions().get(undefined);
  const p1 = await e.spec.prepare({ doc: e.d1.id, to: "notion" }, { session: s });
  assert.equal(p1.preview.ack, undefined, "a salvaged document needs no tick");
  const p2 = await e.spec.prepare({ doc: e.d2.id, to: "notion" }, { session: s });
  assert.match(p2.preview.ack ?? "", /我看过了，那边没有这篇/);
});

// ---- agents tasks.json: rebuilt from the run manifests, on the same service instance; no log deleted ----
import { AgentService } from "../src/core/agents";
import { repairAgentTasks } from "../src/core/repair";
test("tasks repair keeps damaged manifests and restores the other tasks instead of aborting", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bt-damaged-"));
  try {
    const run = path.join(d, "agents", "run");
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(d, "agents", "tasks.json"), "{broken");
    const bad = path.join(run, "damaged.json");
    await fs.writeFile(bad, "{truncated");
    await fs.writeFile(path.join(run, "valid.json"), JSON.stringify({ id: "t0000done", project: { id: "proj:/x", label: "X", path: "/x" }, mode: "read", startedAt: Date.now() - 1000, status: "done" }));
    const svc = new AgentService({ dataDir: d, bin: "/nonexistent" });
    const result = await repairAgentTasks(svc, d);
    assert.deepEqual(result.skippedManifests, ["damaged.json"]);
    assert.deepEqual(svc.list().map((t) => t.id), ["t0000done"]);
    assert.equal(await fs.readFile(bad, "utf8"), "{truncated", "keep the original bytes for manual recovery");
  } finally { await fs.rm(d, { recursive: true, force: true }); }
});
test("tasks.json repair: rebuilt from manifests (a live pid → running + tailed; a dead one → interrupted); logs kept; the SAME instance reloads", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bt-"));
  const ad = path.join(d, "agents");
  await fs.mkdir(path.join(ad, "logs"), { recursive: true });
  await fs.mkdir(path.join(ad, "run"), { recursive: true });
  const proj = { id: "proj:/x", label: "示例求职", path: "/x/示例求职" };
  const man = (id: string, pid: number, extra: any = {}) => fs.writeFile(path.join(ad, "run", `${id}.json`), JSON.stringify({ id, pid, project: proj, agent: "claude", mode: "read", question: "查进度", startedAt: Date.now() - 1000, status: "running", ...extra }));
  await man("t0000live", process.pid); // this test process stands in for a still-running agent
  await man("t0000dead", 999999);
  await man("t0000done", 999998, { status: "done" });
  for (const id of ["t0000live", "t0000dead", "t0000done"]) await fs.writeFile(path.join(ad, "logs", `${id}.jsonl`), "");
  await fs.writeFile(path.join(ad, "tasks.json"), "[{oops");
  const svc = new AgentService({ dataDir: d, bin: "/nonexistent", pollMs: 20 });
  await assert.rejects(svc.start(proj as any, "查一下"), /任务记录读不了/);
  await repairAgentTasks(svc, d);
  const byId = Object.fromEntries(svc.list().map((t) => [t.id, t.status]));
  assert.deepEqual(byId, { t0000live: "running", t0000dead: "interrupted", t0000done: "done" });
  assert.ok((svc as any).tails.has("t0000live"), "the live one is tailed again");
  assert.deepEqual((await fs.readdir(path.join(ad, "logs"))).sort(), ["t0000dead.jsonl", "t0000done.jsonl", "t0000live.jsonl"]);
  assert.equal(svc.list().find((t) => t.id === "t0000live")!.project.path, "/x/示例求职");
  for (const st of (svc as any).tails.values()) { clearInterval(st.timer); clearTimeout(st.deadline); } // let the test end
});

// ---- the audit head, consent (B6), the rest; the list of what is broken ----
import { ConsentStore } from "../src/core/sources";
import { JsonWikiStore } from "../src/core/wikiStore";
import { repairAuditHead, repairConsent, repairAlways, setAside, listRepairable } from "../src/core/repair";
import { heldSettled } from "./support/settle";

test("audit head repair: re-anchored to the log's last good line + an author 'repaired' event; the old head kept; a mid-log break is REPORTED", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bh-"));
  const log = new ActionLog(d);
  for (let i = 0; i < 3; i++) await log.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" });
  await fs.writeFile(path.join(d, "head.json"), "{oops");
  const fresh = new ActionLog(d);
  await assert.rejects(fresh.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" }), StoreBroken);
  const r = await repairAuditHead(d, fresh);
  assert.equal(r.integrityBreak, false);
  const v = await ActionLog.verify(d);
  assert.deepEqual(v.problems, []);
  const last = JSON.parse((await fs.readFile(path.join(d, "log.jsonl"), "utf8")).trim().split("\n").at(-1)!);
  assert.equal(last.event, "repaired");
  assert.equal(last.by, "author");
  assert.ok((await fs.readdir(d)).some((n) => n.startsWith("head.json.corrupt-")), "the old head kept");
  // a log edited in the middle: re-anchored, but the break is reported (never rewritten)
  const lines = (await fs.readFile(path.join(d, "log.jsonl"), "utf8")).trim().split("\n");
  const e1 = JSON.parse(lines[1]!); e1.action = "tampered";
  await fs.writeFile(path.join(d, "log.jsonl"), [lines[0], JSON.stringify(e1), ...lines.slice(2)].join("\n") + "\n");
  await fs.writeFile(path.join(d, "head.json"), "{oops");
  const again = new ActionLog(d);
  await assert.rejects(again.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" }));
  const r2 = await repairAuditHead(d, again);
  assert.equal(r2.integrityBreak, true);
  assert.match(r2.problems.join(), /entry edited/);
});

test("consent repair (B6): the latest decision per project restored from the consent audit log", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bc-"));
  const c = new ConsentStore(d);
  await c.decide([{ id: "proj:/a", label: "A", path: "/a" } as any], true);
  await c.decide([{ id: "proj:/b", label: "B", path: "/b" } as any], true);
  await c.decide([{ id: "proj:/a", label: "A", path: "/a" } as any], false);
  await fs.writeFile(path.join(d, "consent.json"), "{oops");
  assert.equal(await c.broken(), true);
  await repairConsent(d);
  const all = await c.all();
  assert.deepEqual(Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.granted])), { "proj:/a": false, "proj:/b": true });
});

test("the rest: always-allow → default (nothing auto-runs); a draft / a wiki page → set aside (bytes kept, no longer 'broken')", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bo-"));
  await fs.mkdir(path.join(d, "actions"), { recursive: true });
  await fs.writeFile(path.join(d, "actions", "always.json"), "{oops");
  const a = new AlwaysAllow(path.join(d, "actions", "always.json"));
  await assert.rejects(a.all());
  await repairAlways(d);
  assert.deepEqual(await a.all(), {});
  const w = new JsonWikiStore(path.join(d, "wiki"));
  await w.upsertPage({ title: "p", type: "topic" }, "x");
  await fs.writeFile(path.join(d, "wiki", "pages", "p.json"), "{oops");
  let list = await listRepairable(d, w);
  assert.deepEqual(list.map((x) => x.key), ["wiki:page:p"]);
  await setAside(d, "wiki:page:p", w);
  assert.deepEqual((await w.listBroken()).map((b) => b.slug), []);
  assert.ok((await fs.readdir(path.join(d, "wiki", "pages"))).some((n) => n.startsWith("p.json.corrupt-")));
  list = await listRepairable(d, w);
  assert.deepEqual(list, []);
});

test("listRepairable: a fixed list of store paths (+ wiki files), each with its rule in plain words", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bl-"));
  await fs.mkdir(path.join(d, "mail"), { recursive: true });
  await fs.writeFile(path.join(d, "mail", "send-ledger.json"), "{oops");
  const r = new MailRecords(path.join(d, "mail"));
  await assert.rejects(r.ledger());
  const list = await listRepairable(d, new JsonWikiStore(path.join(d, "wiki")));
  assert.deepEqual(list.map((x) => x.key), ["mail:ledger"]);
  assert.match(list[0]!.rule, /已发送/);
});

test("listRepairable finds a broken store that nobody has read yet (no marker yet)", async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bp-"));
  await fs.mkdir(path.join(d, "cloud"), { recursive: true });
  await fs.writeFile(path.join(d, "cloud", "exports.json"), "{oops");
  await fs.mkdir(path.join(d, "actions"), { recursive: true });
  await fs.writeFile(path.join(d, "actions", "head.json"), "{oops");
  const list = await listRepairable(d, new JsonWikiStore(path.join(d, "wiki")));
  assert.deepEqual(list.map((x) => x.key).sort(), ["audit", "exports"]);
});
