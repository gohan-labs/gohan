import { test } from "node:test";
import assert from "node:assert/strict";
import { Health, healthy, unhealthy } from "../src/core/health";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildHealth, type HealthDeps } from "../src/core/healthChecks";
import { codexArgvHash } from "../src/core/codex";
import { SCOPES, SCOPE_DRIVE_READ, SCOPE_DRIVE_FILE, SCOPE_GMAIL_READ } from "../src/core/google";
import { readStore, storeReadFailures, StoreUnreadable } from "../src/core/jsonFile";

async function world(t: any) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-health-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, "nightly")); await fs.writeFile(path.join(dir, "nightly", "config.json"), '{"enabled":false}');
  let now = Date.parse("2026-11-04T12:00:00Z");
  const d: HealthDeps = { dataDir: dir, now: () => now, grant: () => null, notion: () => null, recoveries: async () => [], agentSaveError: () => null,
    codexBinary: async () => null, schedule: async () => ({ installed: true, loaded: true, nodeExists: true, tsxExists: true, lastExit: "0", plist: "", next: "23:00", runs: "1" }) };
  return { dir, d, advance: (ms: number) => { now += ms; } };
}

test("cold and warm health snapshots perform zero checks or transport calls", async () => {
  let calls = 0, now = 0;
  const h = new Health([{ id: "fake", ttlMs: 100, run: async () => { calls++; return healthy("Connected"); } }], () => now);
  for (let i = 0; i < 10; i++) assert.equal(h.snapshot().checking, true);
  assert.equal(calls, 0);
  await h.refresh();
  for (let i = 0; i < 10; i++) assert.equal(h.snapshot().ok, true);
  assert.equal(calls, 1);
  await h.refresh(); assert.equal(calls, 1);
  now = 101; await h.refresh(); assert.equal(calls, 2);
});
test("checks fail independently, redact exceptions, recover only after a later successful check", async () => {
  let fail = true;
  const h = new Health([
    { id: "a", ttlMs: 1, run: async () => { if (fail) throw new Error("secret-token"); return healthy("Recovered"); } },
    { id: "b", ttlMs: 1, run: async () => unhealthy("Reconnect Google") },
  ]);
  await h.refresh(); assert.equal(h.snapshot().checks[0]!.ok, false);
  assert.ok(!JSON.stringify(h.snapshot()).includes("secret-token"));
  fail = false; assert.equal(h.snapshot().checks[0]!.ok, false);
  await h.refresh(true); assert.equal(h.snapshot().checks[0]!.ok, true);
  assert.equal(h.snapshot().checks[1]!.ok, false);
});
test("concurrent refreshes share the in-flight check", async () => {
  let finish!: () => void, calls = 0;
  const gate = new Promise<void>((r) => { finish = r; });
  const h = new Health([{ id: "a", ttlMs: 10, run: async () => { calls++; await gate; return healthy("OK"); } }]);
  const a = h.refresh(), b = h.refresh(true);
  assert.equal(calls, 1); assert.equal(h.snapshot().checking, true);
  finish(); await Promise.all([a, b]); assert.equal(h.snapshot().ok, true);
});
test("connection invalidation suppresses an old in-flight health result", async () => {
  let finish!: () => void, calls = 0;
  const gate = new Promise<void>((r) => { finish = r; });
  const h = new Health([{ id: "connection", ttlMs: 3600_000, run: async () => { calls++; if (calls === 1) { await gate; return healthy("Old account"); } return healthy("New account"); } }]);
  const old = h.refresh(); h.invalidate(["connection"]); finish(); await old;
  assert.equal(h.snapshot().checking, true, "the old success cannot mark the new connection healthy");
  await h.refresh(); assert.equal(h.snapshot().checks[0]!.line, "New account"); assert.equal(calls, 2);
});

test("real health wiring: Notion checked once per hour; snapshots never call its transport", async (t) => {
  const w = await world(t); let calls = 0, status = 401;
  w.d.notion = () => async (method, endpoint) => { assert.equal(method, "GET"); assert.equal(endpoint, "/v1/users/me"); calls++; return { status, text: "{}" }; };
  const h = buildHealth(w.d); await h.refresh();
  assert.equal(h.snapshot().checks.find((x) => x.id === "notion")?.ok, false);
  for (let i = 0; i < 20; i++) h.snapshot();
  assert.equal(calls, 1); await h.refresh(); assert.equal(calls, 1);
  status = 200; w.advance(3600_001); await h.refresh();
  assert.equal(calls, 2); assert.equal(h.snapshot().checks.find((x) => x.id === "notion")?.ok, true);
});
test("Google health uses the in-memory grant, distinguishes missing scopes and Testing expiry", async (t) => {
  const w = await world(t);
  let grant = { email: "me@example.com", refresh_token: "secret-canary", scope: SCOPES.join(" "), linkedAt: "2026-11-04T10:00:00Z" };
  w.d.grant = () => grant;
  const h = buildHealth(w.d); await h.refresh();
  assert.equal(h.snapshot().checks.find((x) => x.id === "google")?.ok, true);
  grant = { ...grant, scope: "openid email" }; await h.refresh(true);
  assert.match(h.snapshot().checks.find((x) => x.id === "google")!.line, /未授权/);
  // docs/gohan/16 B16: an item she never added is not a warning; a box unticked inside an added one is
  grant = { ...grant, scope: `openid email ${SCOPE_DRIVE_READ} ${SCOPE_DRIVE_FILE}` }; await h.refresh(true);
  assert.equal(h.snapshot().checks.find((x) => x.id === "google")?.ok, true, h.snapshot().checks.find((x) => x.id === "google")!.line);
  grant = { ...grant, scope: `openid email ${SCOPE_GMAIL_READ}` }; await h.refresh(true);
  assert.match(h.snapshot().checks.find((x) => x.id === "google")!.line, /未授权：发邮件/);
  grant = { ...grant, linkedAt: "2026-10-28T00:00:00Z" }; await h.refresh(true);
  assert.match(h.snapshot().checks.find((x) => x.id === "google")!.line, /测试模式/);
  assert.ok(!JSON.stringify(h.snapshot()).includes("secret-canary"));
});
test("nightly health reports missing job, missing runtime, exit failure, failed run and staleness", async (t) => {
  const w = await world(t); await fs.writeFile(path.join(w.dir, "nightly", "config.json"), '{"enabled":true}');
  const good = await w.d.schedule!(); let state = { ...good, installed: false };
  w.d.schedule = async () => state;
  const h = buildHealth(w.d), line = () => h.snapshot().checks.find((c) => c.id === "nightly")!;
  await h.refresh(); assert.match(line().line, /尚未安装/);
  state = { ...good, nodeExists: false }; await h.refresh(true); assert.match(line().line, /找不到/);
  state = { ...good, lastExit: "1" }; await h.refresh(true); assert.match(line().line, /异常退出/);
  state = { ...good, lastExit: "(never exited)" }; await h.refresh(true); assert.doesNotMatch(line().line, /异常退出/, "a freshly installed job hasn't failed");
  state = good; await h.refresh(true); assert.match(line().line, /最近两天/);
  await fs.mkdir(path.join(w.dir, "wiki", "runs"), { recursive: true });
  const f = path.join(w.dir, "wiki", "runs", "2026-11-04.json");
  await fs.writeFile(f, JSON.stringify({ at: "2026-11-04T01:00:00Z", status: "failed" })); await h.refresh(true); assert.match(line().line, /还没写成，下次整理会再试/); assert.equal(line().cause, "retry"); // 61 step 4: said as a day waiting for a retry
  await fs.writeFile(f, JSON.stringify({ at: "2026-11-04T01:00:00Z", status: "done" })); await h.refresh(true); assert.equal(line().ok, true);
  assert.equal(line().schedule?.installed, true);
  w.advance(3 * 86400000); await h.refresh(); assert.match(line().line, /最近两天/);
});
test("Codex health checks binary metadata and age without hashing or invoking a login command", async (t) => {
  const w = await world(t), bin = path.join(w.dir, "codex"); await fs.writeFile(bin, "fake binary");
  const st = await fs.stat(bin); await fs.mkdir(path.join(w.dir, "agents"));
  const v = { path: await fs.realpath(bin), version: "test", model: "test", sha256: "not-used-by-health", at: "2026-11-04T00:00:00Z", size: st.size, mtimeMs: st.mtimeMs, macosBuild: "25G99", argvHash: codexArgvHash() };
  await fs.writeFile(path.join(w.dir, "agents", "codex-verified.json"), JSON.stringify(v));
  w.d.codexBinary = async () => bin; w.d.macosBuild = async () => "25G99";
  const h = buildHealth(w.d); await h.refresh(); const line = () => h.snapshot().checks.find((c) => c.id === "codex")!;
  assert.equal(line().ok, true);
  w.advance(15 * 86400000); await h.refresh(); assert.equal(line().ok, true, "docs/gohan/40: 14 days is no longer a reminder");
  w.advance(46 * 86400000); await h.refresh(); assert.match(line().line, /60 天/); assert.equal(line().level, "warning");
  await fs.writeFile(bin, "changed fake binary"); await h.refresh(true); assert.match(line().line, /已变化/);
});
test("recovery failures and agent save failures stay visible until a later successful check", async (t) => {
  const w = await world(t); let failed = true;
  w.d.recoveries = async () => { if (failed) throw new Error("injected failure"); return []; };
  w.d.agentSaveError = () => failed ? "sensitive internal error" : null;
  const h = buildHealth(w.d); await h.refresh();
  assert.equal(h.snapshot().checks.find((c) => c.id === "recovery")?.ok, false);
  failed = false; assert.equal(h.snapshot().checks.find((c) => c.id === "recovery")?.ok, false);
  await h.refresh(true); assert.equal(h.snapshot().checks.find((c) => c.id === "recovery")?.ok, true);
});
test("fixed-path checks find unread audit heads and report activity control without changing it", async (t) => {
  const w = await world(t);
  await fs.mkdir(path.join(w.dir, "actions")); await fs.writeFile(path.join(w.dir, "actions", "head.json"), "{broken");
  await fs.mkdir(path.join(w.dir, "activity")); const control = path.join(w.dir, "activity", "control.json"); await fs.writeFile(control, "{broken");
  const h = buildHealth(w.d); await h.refresh();
  assert.match(h.snapshot().checks.find((x) => x.id === "stores")!.line, /操作记录/);
  assert.match(h.snapshot().checks.find((x) => x.id === "helpers")!.line, /控制文件读不了/);
  assert.equal(await fs.readFile(control, "utf8"), "{broken");
  await assert.rejects(fs.access(control + ".broken"), { code: "ENOENT" });
  await fs.writeFile(control, "false"); await h.refresh(true);
  assert.match(h.snapshot().checks.find((x) => x.id === "helpers")!.line, /格式不对/);
  await fs.writeFile(control, '{"enabled":true,"pausedUntil":null}'); await h.refresh(true);
  assert.match(h.snapshot().checks.find((x) => x.id === "helpers")!.line, /本地记录程序不存在/);
});
test("an unreadable store is tracked in memory and cleared only by a later successful read", { skip: process.getuid?.() === 0 }, async (t) => {
  const w = await world(t), f = path.join(w.dir, "test.json");
  const opts = { name: "测试记录", guard: (x: any): x is { n: number } => !!x && typeof x.n === "number", fallback: () => ({ n: 0 }) };
  await fs.writeFile(f, '{"n":1}'); await fs.chmod(f, 0);
  try {
    await assert.rejects(readStore(f, opts), StoreUnreadable); assert.equal(storeReadFailures().get(path.resolve(f))?.code, "EACCES");
    const h = buildHealth(w.d); await h.refresh(); assert.match(h.snapshot().checks.find((c) => c.id === "stores")!.line, /测试记录/);
  } finally { await fs.chmod(f, 0o600); }
  await readStore(f, opts); assert.equal(storeReadFailures().has(path.resolve(f)), false);
});
