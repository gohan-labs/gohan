import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions, type ActionSpec } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { pushInbox, snapshotInbox } from "../src/core/inbox";
import { sendTurn } from "../src/server/services";
import { until } from "./support/settle";

// PLAN_IMPROVE §12.7 (1.6 + F17) — one turn-scoped signal (Stop, the deadline, a client that left) reaches the model AND
// the actions the turn runs; a deadline is not "stopped"; undo handles stay fetchable until the page acknowledges them.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const call = (name: string, input: any = {}) => msg([{ type: "tool_use", id: "t" + Math.random().toString(16).slice(2), name, input }], "tool_use");
const say = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const hang = (o: { signal?: AbortSignal }) => new Promise<Anthropic.Message>((_, rej) => o.signal?.addEventListener("abort", () => rej(o.signal!.reason ?? new Error("aborted"))));

async function setup(steps: (Anthropic.Message | ((o: { signal?: AbortSignal }) => Promise<Anthropic.Message>))[], o: { deadline?: number; extra?: ActionSpec[] } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1d-"));
  const effects: string[] = [];
  const schema = { type: "object", properties: {}, additionalProperties: true } as any;
  const mk = (name: string, execute: ActionSpec["execute"]): ActionSpec => ({ name, description: "d", tier: "R1", inputSchema: schema, strict: false, undo: async () => {}, prepare: async (i: any) => ({ payload: i ?? {}, preview: { title: name, fields: [] } }), execute });
  const reg = new Registry();
  reg.register({ id: "t", label: "t", actions: [
    mk("note_fast", async () => { effects.push("fast"); return { ok: 1 }; }),
    mk("note_fast2", async () => { effects.push("fast2"); return { ok: 2 }; }),
    // honours its signal: the effect happens only if the turn is still alive after 80 ms
    mk("note_slow", async (_p, { signal }) => { await sleep(80); if (signal.aborted) throw new Error("aborted"); effects.push("slow"); return { ok: 3 }; }),
    // ignores its signal (a dependency that can't be cancelled)
    mk("note_stubborn", async () => { await sleep(80); effects.push("stubborn"); return { ok: 4 }; }),
    ...(o.extra ?? []),
  ] });
  const sessions = new Sessions();
  const always = new AlwaysAllow(path.join(dir, "always.json"));
  for (const n of ["note_fast", "note_fast2", "note_slow", "note_stubborn"]) await always.set(n, true); // run by policy (no card)
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), always);
  const calls: number[] = [];
  const create: CreateMessage = async (_p, opt) => { calls.push(Date.now()); const st = steps.shift(); if (!st) return say("好"); return typeof st === "function" ? st({ signal: opt?.signal }) : st; };
  const usageDir = path.join(dir, "usage");
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir: path.join(dir, "log"), actions, usageDir, turnDeadlineMs: o.deadline ?? 60 });
  const s = sessions.get(undefined);
  const usage = async () => { const f = await fs.readdir(usageDir); return (await fs.readFile(path.join(usageDir, f[0]!), "utf8")).trim().split("\n").map((l) => JSON.parse(l)); };
  return { a, s, actions, effects, calls, usage };
}

test("deadline: a hanging model call is cut; the reply says the turn took too long (not 「已停止」); usage outcome 'timeout'; the inbox notice is kept", async () => {
  const e = await setup([hang]);
  pushInbox(e.s, "other", "NOTICE-X");
  const r = await e.a.turn(e.s.id, "查一下", e.s);
  assert.equal(r.stopped, undefined);
  assert.equal(r.timeout, true);
  assert.match(r.reply, /太久/);
  assert.equal((await e.usage())[0].outcome, "timeout");
  assert.ok(snapshotInbox(e.s).some((n) => n.text === "NOTICE-X"), "kept for the next turn");
});

test("deadline during an action the turn runs: the action sees the turn's signal (no effect after the deadline); no further model call or tool", async () => {
  const e = await setup([call("note_slow"), call("note_fast")], { deadline: 40 });
  const r = await e.a.turn(e.s.id, "记一下", e.s);
  assert.equal(r.timeout, true);
  await sleep(120);
  assert.deepEqual(e.effects, [], "the slow action saw the abort; the next tool never ran");
  assert.ok(e.calls.length <= 1, "no model call after the deadline");
});

test("a dependency that ignores cancellation can finish, but nothing ELSE happens after the deadline", async () => {
  const e = await setup([call("note_stubborn"), call("note_fast")], { deadline: 40 });
  await e.a.turn(e.s.id, "记一下", e.s);
  await sleep(150);
  // under load the deadline can fall before the stubborn action even starts — then 13.6 stops it at the claim (also right);
  // what must never happen: the NEXT tool, or another model call, after the deadline
  assert.ok(e.effects.length === 0 || (e.effects.length === 1 && e.effects[0] === "stubborn"), String(e.effects));
  assert.equal(e.effects.includes("fast"), false);
  assert.ok(e.calls.length <= 1, "no model call after the deadline"); // a very busy machine can reach the deadline before the first
});

test("a queued turn is stoppable while it waits, and never calls the model", { timeout: 10000 }, async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const e = await setup([(o) => { entered(); return hang(o); }], { deadline: 5000 });
  const p1 = e.a.turn(e.s.id, "一", e.s);
  await started; // establish the running phase; elapsed time does not prove prompt building finished
  const p2 = e.a.turn(e.s.id, "二", e.s);
  // turn() registers its signal and queue synchronously, while p1 remains blocked in the model.
  e.actions.interrupt(e.s.id);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.stopped, true);
  assert.equal(r2.stopped, true);
  assert.equal(e.calls.length, 1, "the queued turn never reached the model");
});

test("client gone (the response closed before it finished) → the turn is cut; a normal request is never cancelled", async () => {
  let seen: AbortSignal | undefined;
  const e = await setup([(o) => { seen = o.signal; return hang(o); }, say("好的")], { deadline: 60_000 }); // far past the wait below: only the client leaving can abort it
  const srv = http.createServer((req, res) => sendTurn(res, e.s, (signal) => e.a.turn(e.s.id, req.url === "/slow" ? "慢" : "快", e.s, undefined, { signal })));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  try { // a failed check must still close the server, or this test file never exits
    const ctl = new AbortController();
    const f = fetch(`http://127.0.0.1:${port}/slow`, { signal: ctl.signal }).catch(() => null);
    await until(() => !!seen, "the slow turn to reach the model");
    ctl.abort();
    await f;
    await until(() => !!seen?.aborted, "the model call to see the client leave");
    const ok: any = await (await fetch(`http://127.0.0.1:${port}/fast`)).json();
    assert.equal(ok.reply, "好的");
  } finally { srv.close(); srv.closeAllConnections(); }
});

test("F17: undo handles (policy runs AND clicks) stay fetchable until the page acknowledges them; two in one turn → both", async () => {
  const e = await setup([msg([{ type: "tool_use", id: "a1", name: "note_fast", input: {} }, { type: "tool_use", id: "a2", name: "note_fast2", input: {} }], "tool_use"), say("好")], { deadline: 5000 });
  const r = await e.a.turn(e.s.id, "记两条", e.s);
  assert.equal(r.executed?.length, 2);
  let open = e.actions.undoHandles(e.s.id);
  assert.equal(open.length, 2, "the reply carried them, but the page hasn't acknowledged — still fetchable (e.g. the response was dropped)");
  e.actions.ack(e.s.id, [open[0]!.executionId]);
  open = e.actions.undoHandles(e.s.id);
  assert.equal(open.length, 1);
  assert.equal(e.actions.undoHandles(e.s.id).length, 1, "reading doesn't consume");
  e.actions.ack(e.s.id, open.map((x) => x.executionId));
  assert.equal(e.actions.undoHandles(e.s.id).length, 0);
});
