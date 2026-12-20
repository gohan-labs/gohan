import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionLog, AlwaysAllow, Registry, Sessions, type ActionSpec } from "../src/core/actions";
import { ActionService, type Outcome } from "../src/core/actionService";

// PLAN_IMPROVE §13.6 (F11) — Stop right after a click: the controller exists from the claim on, and every boundary after
// it cleans up (no execute, no timer, a held reservation cancelled, the card ends "expired"). Barriers make the window real.
const schema = { type: "object", properties: {}, additionalProperties: true } as any;
const barrier = () => { let open!: () => void, enter!: () => void; const p = new Promise<void>((r) => (open = r)); const entered = new Promise<void>((r) => (enter = r)); return { wait: () => { enter(); return p; }, entered, open }; };
async function setup(o: { appendBarrierOn?: string; beginBarrier?: ReturnType<typeof barrier>; always?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1bs-"));
  const calls = { execute: 0, begin: 0, cancel: [] as string[] };
  const spec = (name: string, extra: Partial<ActionSpec> = {}): ActionSpec => ({ name, description: "d", tier: "R1", inputSchema: schema, strict: false, undo: async () => {},
    prepare: async (i: any) => ({ payload: i ?? {}, preview: { title: name, fields: [] } }), execute: async () => { calls.execute++; return { ok: 1 }; }, ...extra } as ActionSpec);
  const reg = new Registry();
  reg.register({ id: "t", label: "t", actions: [
    spec("note_x"),
    spec("send_x", { tier: "R2", undo: undefined, hold: { ms: 30, begin: async () => { calls.begin++; await o.beginBarrier?.wait(); }, cancel: async (_p, why) => { calls.cancel.push(why); } } }),
  ] });
  const sessions = new Sessions();
  const log = new ActionLog(path.join(dir, "a"));
  const always = new AlwaysAllow(path.join(dir, "always.json"));
  if (o.always) await always.set("note_x", true);
  const svc = new ActionService(reg, sessions, log, always);
  const gate = barrier();
  if (o.appendBarrierOn) {
    const orig = log.append.bind(log);
    (log as any).append = async (e: any) => { if (e.event === o.appendBarrierOn) await gate.wait(); return orig(e); };
  }
  const out: Outcome[] = [];
  svc.onOutcome = (x) => out.push(x);
  return { svc, s: sessions.get(undefined), calls, gate, out };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Stop while the click's 'confirmed' line is being written → nothing runs; the card ends expired", { timeout: 15_000 }, async () => {
  const e = await setup({ appendBarrierOn: "confirmed" });
  const v = ((await e.svc.propose(e.s, "note_x", {})) as any).view;
  const c = e.svc.confirm(v.id, v.hash, e.s.id);
  await e.gate.entered;
  await e.svc.stop();
  e.gate.open();
  await assert.rejects(c);
  await sleep(20);
  assert.equal(e.calls.execute, 0);
  assert.deepEqual(e.out.map((x) => x.state), ["expired"]);
});

test("Stop while a held send is reserving (hold.begin) → no timer, the reservation is cancelled, nothing is sent", { timeout: 15_000 }, async () => {
  const b = barrier();
  const e = await setup({ beginBarrier: b });
  const v = ((await e.svc.propose(e.s, "send_x", {})) as any).view;
  const c = e.svc.confirm(v.id, v.hash, e.s.id);
  await b.entered;
  assert.equal(e.calls.begin, 1, "inside begin()");
  await e.svc.stop();
  b.open();
  await assert.rejects(c);
  await sleep(80); // longer than the hold
  assert.equal(e.calls.execute, 0, "no timer ran it");
  assert.deepEqual(e.calls.cancel, ["停止"], "the reservation is released (mail: the attempt settles not_sent)");
  assert.equal(e.out.at(-1)!.state, "expired");
});

test("Stop while an always-allowed action's 'auto' line is being written → it never executes", { timeout: 15_000 }, async () => {
  const e = await setup({ appendBarrierOn: "auto", always: true });
  const p = e.svc.propose(e.s, "note_x", {});
  await e.gate.entered;
  await e.svc.stop();
  e.gate.open();
  await assert.rejects(p);
  assert.equal(e.calls.execute, 0);
});

test("a normal click (no Stop) still runs once", async () => {
  const e = await setup();
  const v = ((await e.svc.propose(e.s, "note_x", {})) as any).view;
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.equal(e.calls.execute, 1);
});
