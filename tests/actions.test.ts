import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ActionLog, AlwaysAllow, ConfirmError, MAX_PENDING_PER_SESSION, Registry, Sessions, canonical, effectiveTier, policy, revealInvisible, taint,
  type ActionSpec, type Connector,
} from "../src/core/actions";
import { ActionService } from "../src/core/actionService";

// M5-P0 acceptance (PLAN_M5_P0.md §3 + §6): fixed tiers, the policy table, single-use hashed pending
// actions run only on a click, taint, the hash-chained log, Stop, undo of its own result only.

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "act-"));
async function setup(extra: ActionSpec[] = []) {
  const dir = await tmp();
  const ran: unknown[] = [];
  const undone: unknown[] = [];
  const r1: ActionSpec = { name: "note_r1", tier: "R1", description: "", inputSchema: {}, async prepare(i: any) { return { payload: { t: String(i.t) }, preview: { title: "记一条", fields: [{ label: "内容", value: String(i.t) }] } }; }, async execute(p) { ran.push(p); return { id: ran.length }; }, async undo(r) { undone.push(r); } };
  const r2: ActionSpec = { name: "send_r2", tier: "R2", description: "", inputSchema: {}, async prepare(i: any) { return { payload: { to: i.to, body: i.body }, preview: { title: "发送", fields: [{ label: "收件人", value: i.to }], body: i.body } }; }, async execute(p) { ran.push(p); return { ok: 1 }; } };
  const slow: ActionSpec = { name: "slow_r2", tier: "R2", description: "", inputSchema: {}, async prepare() { return { payload: {}, preview: { title: "慢", fields: [] } }; }, execute: (_p, { signal }) => new Promise((res, rej) => { const t = setTimeout(() => res("finished"), 5000); signal.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }); }) };
  const reg = new Registry();
  reg.register({ id: "test", label: "t", actions: [r1, r2, slow, ...extra] } as Connector);
  const sessions = new Sessions();
  const svc = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  return { dir, svc, sessions, ran, undone };
}

test("registration: tiers are fixed; an R1 without undo is refused; server code may only RAISE a tier", () => {
  const reg = new Registry();
  assert.throws(() => reg.register({ id: "x", label: "x", actions: [{ name: "bad", tier: "R1", description: "", inputSchema: {}, prepare: async () => ({ payload: 1, preview: { title: "", fields: [] } }), execute: async () => 1 }] }), /must be undoable/);
  const spec = { name: "cal", tier: "R1", tierFor: (p: any) => (p.attendees?.length ? "R2" : "R0") } as unknown as ActionSpec;
  assert.equal(effectiveTier(spec, { attendees: ["a"] }), "R2");
  assert.equal(effectiveTier(spec, { attendees: [] }), "R1", "lowering to R0 is ignored");
});

test("policy table: R0 runs; R1 card unless always-allowed in a CLEAN session; R2 always a card", () => {
  const clean = { tainted: false }, dirty = { tainted: true };
  assert.equal(policy("R0", dirty, false), "run");
  assert.equal(policy("R1", clean, false), "card");
  assert.equal(policy("R1", clean, true), "run");
  assert.equal(policy("R1", dirty, true), "card", "always-allow ignored once tainted");
  assert.equal(policy("R2", clean, true), "card");
  assert.equal(policy("R2", dirty, true), "card");
});

test("a pending action runs ONLY with its id + hash from its own session — forged, replayed, wrong hash, other session, expired", async () => {
  const { svc, sessions, ran } = await setup();
  const s = sessions.get(undefined);
  const other = sessions.get(undefined);
  const out = await svc.propose(s, "send_r2", { to: "grace@example.com", body: "hi" });
  assert.equal(out.kind, "card");
  const v = (out as any).view;
  assert.equal(ran.length, 0, "nothing ran on proposal");
  await assert.rejects(svc.confirm("forged", v.hash, s.id), (e: ConfirmError) => e.status === 403);
  await assert.rejects(svc.confirm(v.id, "0".repeat(64), s.id), (e: ConfirmError) => e.status === 409);
  await assert.rejects(svc.confirm(v.id, v.hash, other.id), (e: ConfirmError) => e.status === 403);
  await svc.confirm(v.id, v.hash, s.id);
  assert.deepEqual(ran, [{ to: "grace@example.com", body: "hi" }]);
  await assert.rejects(svc.confirm(v.id, v.hash, s.id), (e: ConfirmError) => e.status === 403, "replay refused");
  const late = (await svc.propose(s, "send_r2", { to: "x", body: "y" }) as any).view;
  (svc.pending as any).items.get(late.id).expiresAt = Date.now() - 1;
  await assert.rejects(svc.confirm(late.id, late.hash, s.id), (e: ConfirmError) => e.status === 410);
});

test("the stored payload is what runs: tampering with the stored bytes after the preview → refused", async () => {
  const { svc, sessions, ran } = await setup();
  const s = sessions.get(undefined);
  const v = ((await svc.propose(s, "send_r2", { to: "grace@example.com", body: "hi" })) as any).view;
  const p = (svc.pending as any).items.get(v.id);
  p.bytes = p.bytes.replace("grace@example.com", "evil@example.com");
  await assert.rejects(svc.confirm(v.id, v.hash, s.id), (e: ConfirmError) => e.status === 409);
  assert.equal(ran.length, 0);
});

test("two concurrent confirms execute once; confirm after Stop → 410; Stop aborts an executing action", async () => {
  const { svc, sessions, ran } = await setup();
  const s = sessions.get(undefined);
  const v = ((await svc.propose(s, "send_r2", { to: "a", body: "b" })) as any).view;
  const res = await Promise.allSettled([svc.confirm(v.id, v.hash, s.id), svc.confirm(v.id, v.hash, s.id)]);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(ran.length, 1);
  const w = ((await svc.propose(s, "send_r2", { to: "c", body: "d" })) as any).view;
  await svc.stop();
  await assert.rejects(svc.confirm(w.id, w.hash, s.id), (e: ConfirmError) => e.status === 410);
  const z = ((await svc.propose(s, "slow_r2", {})) as any).view;
  const running = svc.confirm(z.id, z.hash, s.id);
  await new Promise((r) => setTimeout(r, 30));
  const t0 = Date.now();
  await svc.stop();
  await assert.rejects(running);
  assert.ok(Date.now() - t0 < 1000, "stopped within 1s");
});

test("taint: after untrusted content an R1 needs a card even when 'always allowed'; a new session is clean", async () => {
  const { svc, sessions, ran } = await setup();
  const s = sessions.get(undefined);
  await svc.always.set("note_r1", true);
  assert.equal((await svc.propose(s, "note_r1", { t: "a" })).kind, "ran");
  taint(s, "project activity");
  assert.equal((await svc.propose(s, "note_r1", { t: "b" })).kind, "card");
  assert.equal((await svc.propose(sessions.get(undefined), "note_r1", { t: "c" })).kind, "ran");
  assert.equal(ran.length, 2);
});

test("cards: identical ones deduped, at most 3 pending; previews show hidden direction/zero-width characters", async () => {
  const { svc, sessions } = await setup();
  const s = sessions.get(undefined);
  const a = ((await svc.propose(s, "send_r2", { to: "x", body: "same" })) as any).view;
  const b = ((await svc.propose(s, "send_r2", { to: "x", body: "same" })) as any).view;
  assert.equal(a.id, b.id);
  for (let i = 0; i < MAX_PENDING_PER_SESSION - 1; i++) await svc.propose(s, "send_r2", { to: "x", body: "n" + i });
  await assert.rejects(svc.propose(s, "send_r2", { to: "x", body: "one too many" }), (e: ConfirmError) => e.status === 429);
  const t = ((await svc.propose(sessions.get(undefined), "send_r2", { to: "evil‮moc.elgoog", body: "zero​width" })) as any).view;
  assert.match(t.preview.fields[0].value, /⟨U\+202E⟩/);
  assert.match(t.preview.body, /⟨U\+200B⟩/);
  assert.equal(revealInvisible("ok"), "ok");
  assert.throws(() => canonical({ n: NaN }));
  assert.throws(() => canonical({ d: new Date() }));
  assert.equal(canonical({ b: 1, a: "é" }), canonical({ a: "é", b: 1 }), "keys sorted, strings NFC");
});

test("undo: once, same session, only its own result", async () => {
  const { svc, sessions, undone } = await setup();
  const s = sessions.get(undefined);
  const v = ((await svc.propose(s, "note_r1", { t: "x" })) as any).view;
  const { execution } = await svc.confirm(v.id, v.hash, s.id);
  await assert.rejects(svc.undo(execution!.id, sessions.get(undefined).id), (e: ConfirmError) => e.status === 403);
  await svc.undo(execution!.id, s.id);
  await assert.rejects(svc.undo(execution!.id, s.id), (e: ConfirmError) => e.status === 403, "only once");
  assert.equal(undone.length, 1);
});

test("the log: every event chained; an edited, deleted, reordered or truncated log is detected", async () => {
  const { svc, sessions, dir } = await setup();
  const s = sessions.get(undefined);
  const v = ((await svc.propose(s, "send_r2", { to: "a", body: "secret body" })) as any).view;
  await svc.confirm(v.id, v.hash, s.id);
  await svc.stop();
  const ld = path.join(dir, "actions");
  assert.deepEqual(await ActionLog.verify(ld), { ok: true, entries: 4, problems: [] }); // proposed, confirmed, executed, stopped
  const raw = await fs.readFile(path.join(ld, "log.jsonl"), "utf8");
  assert.ok(!raw.includes("secret body"), "payloads are not in the log");
  const lines = raw.trim().split("\n");
  const check = async (content: string) => { await fs.writeFile(path.join(ld, "log.jsonl"), content); return (await ActionLog.verify(ld)).ok; };
  assert.equal(await check(lines.map((l, i) => (i === 1 ? l.replace('"confirmed"', '"rejected"') : l)).join("\n") + "\n"), false, "edited");
  assert.equal(await check([lines[0], ...lines.slice(2)].join("\n") + "\n"), false, "deleted");
  assert.equal(await check([lines[1], lines[0], ...lines.slice(2)].join("\n") + "\n"), false, "reordered");
  assert.equal(await check(lines.slice(0, -1).join("\n") + "\n"), false, "truncated (head anchor)");
  const st = await fs.stat(path.join(ld, "log.jsonl"));
  assert.equal(st.mode & 0o777, 0o600);
});

test("sessions: unknown id → a fresh, clean session (fail closed); capped", () => {
  const sessions = new Sessions(1000, 3);
  const a = sessions.get(undefined);
  taint(a, "x");
  a.onceGrants.add("proj:/p");
  assert.equal(sessions.get(a.id), a);
  const b = sessions.get("s_forged");
  assert.notEqual(b.id, "s_forged");
  assert.equal(b.tainted, false);
  assert.equal(b.onceGrants.size, 0);
  sessions.get(undefined); sessions.get(undefined); sessions.get(undefined);
  assert.ok(sessions.ids().length <= 3);
});

test("the card names what the session read (e.g. a mail card that said 「项目记录等」)", async () => {
  const { taintLabel } = await import("../src/core/actions");
  assert.equal(taintLabel("mail: a mail body is other people's text"), "邮件");
  assert.equal(taintLabel("agent result: text an agent read in project files"), "项目记录");
  assert.equal(taintLabel("calendar: event titles are other people's text"), "日历");
  assert.equal(taintLabel("web search"), "网页搜索结果");
  assert.equal(taintLabel("something new"), "外部内容");
});
