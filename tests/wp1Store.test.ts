import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readStore, updateStore, StoreBroken, StoreUnreadable, brokenStores } from "../src/core/jsonFile";

// PLAN_IMPROVE §12.3 (1.1) — the shared store helpers: parse / schema error → a marker + refused (survives restarts);
// I/O error → refused once, no marker; every write is a locked read → validate → mutate → atomic write.
type L = { n: number; tags: string[] };
const opts = { name: "test ledger", guard: (x: unknown): x is L => !!x && typeof (x as any).n === "number" && Array.isArray((x as any).tags), fallback: (): L => ({ n: 0, tags: [] }) };
const tmp = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wp1st-")), "s.json");

test("missing → fallback; valid → value", async () => {
  const f = await tmp();
  assert.deepEqual(await readStore(f, opts), { n: 0, tags: [] });
  await fs.writeFile(f, JSON.stringify({ n: 2, tags: ["a"] }));
  assert.deepEqual(await readStore(f, opts), { n: 2, tags: ["a"] });
});

for (const [why, raw] of [["parse", "{oops"], ["schema", JSON.stringify({ n: "x" })]] as const) {
  test(`${why} error → StoreBroken + a marker (no content in it); refused again even after the file is "fixed" (restart-proof); bytes unchanged`, async () => {
    const f = await tmp();
    await fs.writeFile(f, raw);
    await assert.rejects(readStore(f, opts), (e: any) => e instanceof StoreBroken && e.store === "test ledger" && e.why === why);
    const marker = JSON.parse(await fs.readFile(f + ".broken", "utf8"));
    assert.equal(marker.why, why);
    assert.equal(JSON.stringify(marker).includes("oops"), false);
    await assert.rejects(updateStore(f, opts, (c) => ({ ...c, n: c.n + 1 })), StoreBroken);
    assert.equal(await fs.readFile(f, "utf8"), raw, "never overwritten");
    assert.deepEqual((await brokenStores(path.dirname(f))).map((b) => b.file), [path.basename(f)]);
    await fs.writeFile(f, JSON.stringify({ n: 1, tags: [] })); // fixed by hand: still refused until the author repairs it (WP1b)
    await assert.rejects(readStore(f, opts), (e: any) => e instanceof StoreBroken && e.why === "marker");
  });
}

test("an I/O error (EACCES) refuses this call only — no marker; works again once readable", { skip: process.getuid?.() === 0 }, async () => {
  const f = await tmp();
  await fs.writeFile(f, JSON.stringify({ n: 1, tags: [] }));
  await fs.chmod(f, 0o000);
  try {
    await assert.rejects(readStore(f, opts), StoreUnreadable);
    await assert.rejects(fs.access(f + ".broken"));
  } finally { await fs.chmod(f, 0o600); }
  assert.equal((await readStore(f, opts)).n, 1);
});

test("updateStore is a transaction: 20 concurrent updates of different fields all survive", async () => {
  const f = await tmp();
  await Promise.all(Array.from({ length: 20 }, (_, i) => updateStore(f, opts, async (c) => { await new Promise((r) => setTimeout(r, 2)); return { n: c.n + 1, tags: [...c.tags, `t${i}`] }; })));
  const r = await readStore(f, opts);
  assert.equal(r.n, 20);
  assert.equal(r.tags.length, 20);
});

test("updateStore writes atomically (no temp files left) and validates its own result", async () => {
  const f = await tmp();
  await updateStore(f, opts, (c) => ({ ...c, n: 5 }));
  await assert.rejects(updateStore(f, opts, () => ({ n: "bad" }) as any), /shape/);
  assert.equal((await readStore(f, opts)).n, 5);
  assert.deepEqual((await fs.readdir(path.dirname(f))).filter((n) => n.includes(".tmp")), []);
});

// ---- the stores that gate effects (PLAN_IMPROVE §12.3) ----
import { ActionLog, AlwaysAllow } from "../src/core/actions";
import { ConsentStore } from "../src/core/sources";
import { MailRecords } from "../src/core/mailSend";
import { ExportStore } from "../src/core/cloudExport";
const dirOf = async () => fs.mkdtemp(path.join(os.tmpdir(), "wp1g-"));

test("audit chain: crash between append and head write → the complete last line is adopted (no fork)", async () => {
  const d = await dirOf();
  const a = new ActionLog(d);
  await a.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" });
  await a.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "confirmed", by: "click" });
  const lines = (await fs.readFile(path.join(d, "log.jsonl"), "utf8")).trim().split("\n");
  await fs.writeFile(path.join(d, "head.json"), JSON.stringify({ seq: 1, hash: JSON.parse(lines[0]!).hash })); // the head write never happened
  const b = new ActionLog(d);
  await b.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "executed", by: "click" });
  const v = await ActionLog.verify(d);
  assert.deepEqual(v.problems, []);
  assert.equal(v.entries, 3);
});

test("audit chain: a torn last line is moved aside, the chain continues from the last good line", async () => {
  const d = await dirOf();
  const a = new ActionLog(d);
  await a.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" });
  await fs.appendFile(path.join(d, "log.jsonl"), '{"seq":2,"half');
  const b = new ActionLog(d);
  await b.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "rejected", by: "click" });
  assert.deepEqual((await ActionLog.verify(d)).problems, []);
  assert.match(await fs.readFile(path.join(d, "log.jsonl.torn"), "utf8"), /half/);
});

test("audit chain: a head that matches nothing / a corrupt head → every append refuses (no fork to genesis); the server can still construct it", async () => {
  const d = await dirOf();
  const a = new ActionLog(d);
  await a.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" });
  await fs.writeFile(path.join(d, "head.json"), "{oops");
  const b = new ActionLog(d); // must not throw
  await assert.rejects(b.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" }), StoreBroken);
  await assert.rejects(new ActionLog(d).append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" }), StoreBroken, "after a restart too");
  assert.equal((await fs.readFile(path.join(d, "log.jsonl"), "utf8")).trim().split("\n").length, 1, "nothing appended");
  const d2 = await dirOf();
  const c = new ActionLog(d2);
  await c.append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" });
  await fs.writeFile(path.join(d2, "head.json"), JSON.stringify({ seq: 7, hash: "f".repeat(64) }));
  await assert.rejects(new ActionLog(d2).append({ sessionId: "s", connector: "c", action: "x", tier: "R1", event: "proposed", by: "system" }), StoreBroken);
});

test("always-allow broken → nothing auto-runs (fail-closed), nothing refused; setting it refuses; bytes unchanged", async () => {
  const d = await dirOf();
  const f = path.join(d, "always.json");
  await fs.writeFile(f, "{oops");
  const a = new AlwaysAllow(f);
  assert.equal(await a.has("wiki_bookmark"), false);
  await assert.rejects(a.set("wiki_bookmark", true), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), "{oops");
});

test("consent broken → reads as nothing granted (fail-closed); a decision refuses; bytes unchanged", async () => {
  const d = await dirOf();
  await fs.writeFile(path.join(d, "consent.json"), JSON.stringify(["not", "a", "map"]));
  const c = new ConsentStore(d);
  assert.deepEqual(await c.all(), {});
  await assert.rejects(c.decideOne("cal:apple", "Apple 日历", true), StoreBroken);
  assert.equal(await c.broken(), true);
  assert.equal(await fs.readFile(path.join(d, "consent.json"), "utf8"), JSON.stringify(["not", "a", "map"]));
});

test("mail ledger / draft / known recipients and the export index: broken → refused twice and after a restart, never overwritten", async () => {
  const d = await dirOf();
  await fs.mkdir(path.join(d, "mail", "drafts"), { recursive: true });
  const files: Record<string, string> = { [path.join(d, "mail", "send-ledger.json")]: "{oops", [path.join(d, "mail", "known-recipients.json")]: "[1]", [path.join(d, "mail", "drafts", "d_000000000001.json")]: "{oops", [path.join(d, "cloud", "exports.json")]: JSON.stringify({ docs: { a: { notion: { url: 1 } } } }) };
  await fs.mkdir(path.join(d, "cloud"), { recursive: true });
  for (const [f, raw] of Object.entries(files)) await fs.writeFile(f, raw);
  for (let round = 0; round < 2; round++) {
    const r = new MailRecords(path.join(d, "mail")); // a fresh instance each round = after a restart
    await assert.rejects(r.ledger(), StoreBroken);
    await assert.rejects(r.updateLedger((l) => l), StoreBroken);
    await assert.rejects(r.known(), StoreBroken);
    await assert.rejects(r.addKnown(["a@b.example"]), StoreBroken);
    await assert.rejects(r.draft("d_000000000001"), StoreBroken);
    const x = new ExportStore(path.join(d, "cloud", "exports.json"));
    await assert.rejects(x.load(), StoreBroken);
    await assert.rejects(x.save({ parents: {}, docs: {} }), StoreBroken);
  }
  for (const [f, raw] of Object.entries(files)) assert.equal(await fs.readFile(f, "utf8"), raw, path.basename(f));
});

// ---- agents/tasks.json (the worst F19 case: a corrupt file deleted every task log) ----
import { AgentService } from "../src/core/agents";
test("agents: corrupt tasks.json → no log deleted, new tasks / merge / discard refuse (twice, after a restart), live pids named from run manifests; bytes unchanged", async () => {
  const d = await dirOf();
  const ad = path.join(d, "agents");
  await fs.mkdir(path.join(ad, "logs"), { recursive: true });
  await fs.mkdir(path.join(ad, "run"), { recursive: true });
  for (const id of ["t00000001", "t00000002"]) await fs.writeFile(path.join(ad, "logs", `${id}.jsonl`), "{}\n");
  await fs.writeFile(path.join(ad, "run", "t00000002.json"), JSON.stringify({ id: "t00000002", pid: process.pid, project: "示例求职", mode: "change", startedAt: Date.now() }));
  await fs.writeFile(path.join(ad, "tasks.json"), "[{oops");
  const project = { id: "p", label: "p", path: d };
  for (let round = 0; round < 2; round++) {
    const svc = new AgentService({ dataDir: d, bin: "/nonexistent" });
    await assert.rejects(svc.start(project as any, "查一下进度"), (e: any) => /任务记录读不了/.test(e.message) && e.message.includes(String(process.pid)));
    await assert.rejects(svc.merge("t00000002"), /任务记录读不了/);
    await assert.rejects(svc.discard("t00000002"), /任务记录读不了/);
  }
  assert.deepEqual((await fs.readdir(path.join(ad, "logs"))).sort(), ["t00000001.jsonl", "t00000002.jsonl"], "every log kept");
  assert.equal(await fs.readFile(path.join(ad, "tasks.json"), "utf8"), "[{oops");
});

test("agents: logs are pruned by AGE only — a recent log of a task not in the list is kept, a 31-day-old one goes", async () => {
  const d = await dirOf();
  const ad = path.join(d, "agents");
  await fs.mkdir(path.join(ad, "logs"), { recursive: true });
  await fs.writeFile(path.join(ad, "tasks.json"), "[]");
  await fs.writeFile(path.join(ad, "logs", "tnew00001.jsonl"), "{}\n");
  const old = path.join(ad, "logs", "told00001.jsonl");
  await fs.writeFile(old, "{}\n");
  const t = new Date(Date.now() - 31 * 86400_000);
  await fs.utimes(old, t, t);
  const svc = new AgentService({ dataDir: d, bin: "/nonexistent" });
  await (svc as any).ready;
  assert.deepEqual(await fs.readdir(path.join(ad, "logs")), ["tnew00001.jsonl"]);
});
