import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ActionLog, AlwaysAllow, PendingActions, Registry, Sessions, type ActionSpec } from "../src/core/actions";
import { ActionService, cardIdOf, outcomeText, type Outcome } from "../src/core/actionService";
import { pushInbox, snapshotInbox, INBOX_CAP } from "../src/core/inbox";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";

// PLAN_IMPROVE §11 0.3 — click outcomes reach the model, from state transitions (not buttons): fixed text + registry
// name + a short card id; coalesced per card; actions that already notify aren't duplicated.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
import { heldSettled, until } from "./support/settle";
const schema = { type: "object", properties: {}, additionalProperties: true } as any;
const base = (o: Partial<ActionSpec>): ActionSpec => ({ name: "x", description: "d", tier: "R2", inputSchema: schema,
  prepare: async (i: any) => ({ payload: i ?? {}, preview: { title: "SECRET-TITLE 预览", fields: [{ label: "主题", value: "SECRET-SUBJECT" }] } }),
  execute: async () => ({ ok: true }), ...o } as ActionSpec);

async function setup(extra: ActionSpec[] = [], ttlMs?: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0o-"));
  let undoFails = false;
  const specs: ActionSpec[] = [
    base({ name: "note_add", tier: "R1", undo: async () => { if (undoFails) throw new Error("edited since"); } }),
    base({ name: "invite_send", tier: "R2" }),
    base({ name: "boom", execute: async () => { throw new Error("SECRET-ERROR 500"); } }),
    base({ name: "maybe", execute: async () => { throw Object.assign(new Error("timeout"), { outcome: "unknown" }); } }),
    base({ name: "send_x", hold: { ms: 40, begin: async () => {}, cancel: async () => {} } }),
    base({ name: "remember_x", tier: "R1", undo: async () => {}, execute: async () => ({ id: "a1", pendingOnly: true }) }),
    base({ name: "search_x", notifies: ["executed"] }),
    base({ name: "cal_x", tier: "R1", undo: async () => {}, undoable: (p: any) => !p.attendees?.length }),
    ...extra,
  ];
  const reg = new Registry();
  reg.register({ id: "t", label: "t", actions: specs });
  const sessions = new Sessions();
  const svc = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  if (ttlMs) (svc as any).pending = new PendingActions(ttlMs);
  const got: Outcome[] = [];
  svc.onOutcome = (o) => got.push(o);
  const s = sessions.get(undefined);
  const card = async (name: string, input: any = {}) => { const o = await svc.propose(s, name, input); assert.equal(o.kind, "card"); return (o as any).view; };
  return { dir, svc, s, got, card, failUndo: () => (undoFails = true) };
}
const states = (got: Outcome[]) => got.map((o) => o.state);

test("card id: short, stable per card, never the preview text", async () => {
  const e = await setup();
  const v = await card0(e, "note_add");
  assert.match(cardIdOf(v.id), /^c[0-9a-f]{6}$/);
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.equal(e.got[0]!.cardId, cardIdOf(v.id));
  const t = outcomeText(e.got[0]!);
  assert.match(t, new RegExp(cardIdOf(v.id)));
  assert.match(t, /note_add/);
  for (const w of ["SECRET-TITLE", "SECRET-SUBJECT", "预览"]) assert.equal(t.includes(w), false, w);
});
async function card0(e: Awaited<ReturnType<typeof setup>>, name: string, input: any = {}) { return e.card(name, input); }

test("confirm → executed (undoable wording); undo → undone; undo that fails → undo_failed", async () => {
  const e = await setup();
  const v = await e.card("note_add");
  const r = await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.deepEqual(states(e.got), ["executed"]);
  assert.equal(e.got[0]!.undoable, true);
  assert.match(outcomeText(e.got[0]!), /撤销/);
  await e.svc.undo(r.execution!.id, e.s.id);
  assert.deepEqual(states(e.got), ["executed", "undone"]);
  assert.equal(e.got[1]!.cardId, e.got[0]!.cardId, "the undo names the same card");
  const v2 = await e.card("note_add", { n: 2 });
  const r2 = await e.svc.confirm(v2.id, v2.hash, e.s.id);
  e.failUndo();
  await assert.rejects(e.svc.undo(r2.execution!.id, e.s.id));
  assert.equal(e.got.at(-1)!.state, "undo_failed");
  assert.match(outcomeText(e.got.at(-1)!), /没有撤销成功|could NOT be taken back/);
});

test("an invitation (not undoable for this payload) never says 可撤销 / 撤销", async () => {
  const e = await setup();
  const v = await e.card("cal_x", { attendees: ["a@x.example"] });
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.equal(e.got[0]!.undoable, false);
  assert.equal(/撤销|可撤销/.test(outcomeText(e.got[0]!)), false);
  const v2 = await e.card("invite_send");
  await e.svc.confirm(v2.id, v2.hash, e.s.id);
  assert.equal(e.got[1]!.undoable, false, "an R2 without undo");
});

test("reject → rejected; failed → failed (no error text); unknown → unknown", async () => {
  const e = await setup();
  const a = await e.card("note_add"); await e.svc.reject(a.id, e.s.id);
  const b = await e.card("boom"); await assert.rejects(e.svc.confirm(b.id, b.hash, e.s.id));
  const c = await e.card("maybe"); await assert.rejects(e.svc.confirm(c.id, c.hash, e.s.id));
  assert.deepEqual(states(e.got), ["rejected", "failed", "unknown"]);
  assert.equal(e.got.map(outcomeText).join("\n").includes("SECRET-ERROR"), false);
  assert.match(outcomeText(e.got[2]!), /不确定/);
});

test("held: held → executed after the countdown; 撤回 → withdrawn; Stop → expired (held and pending cards)", async () => {
  const e = await setup();
  const a = await e.card("send_x", { n: 1 });
  await e.svc.confirm(a.id, a.hash, e.s.id);
  await heldSettled(e.svc);
  assert.deepEqual(states(e.got), ["held", "executed"]);
  assert.equal(e.got[1]!.undoable, false);
  const b = await e.card("send_x", { n: 2 });
  await e.svc.confirm(b.id, b.hash, e.s.id);
  await e.svc.cancelHeld(b.id, e.s.id);
  assert.deepEqual(states(e.got).slice(2), ["held", "withdrawn"]);
  const c = await e.card("send_x", { n: 3 });
  await e.svc.confirm(c.id, c.hash, e.s.id);
  const d = await e.card("note_add", { n: 4 });
  await e.svc.stop();
  await heldSettled(e.svc);
  await until(() => e.got.length >= 7, "the stopped cards to be reported");
  const tail = e.got.slice(4);
  assert.deepEqual(tail.map((o) => [o.cardId, o.state]).sort(), [[cardIdOf(c.id), "held"], [cardIdOf(c.id), "expired"], [cardIdOf(d.id), "expired"]].sort());
});

test("a card that timed out → expired when the session is next looked at", async () => {
  const e = await setup([], 20);
  const v = await e.card("note_add");
  await wait(40);
  e.svc.sweep(e.s.id);
  assert.deepEqual(e.got.map((o) => [o.cardId, o.state]), [[cardIdOf(v.id), "expired"]]);
  e.svc.sweep(e.s.id);
  assert.equal(e.got.length, 1, "once");
});

test("a tainted remember is pending_only (waits in 等你回复), never 'saved'", async () => {
  const e = await setup();
  const v = await e.card("remember_x");
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.deepEqual(states(e.got), ["pending_only"]);
  assert.match(outcomeText(e.got[0]!), /等你回复/);
});

test("an action that already notifies (search confirm, draft saved) gets no duplicate 'executed' notice", async () => {
  const e = await setup();
  const v = await e.card("search_x");
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.deepEqual(e.got, []);
  const w = await e.card("search_x", { q: 2 });
  await e.svc.reject(w.id, e.s.id);
  assert.deepEqual(states(e.got), ["rejected"], "other states still reach the model");
});

test("inbox: outcomes coalesce per card (latest wins); more than 5 mixed events keep every card's outcome", () => {
  const s: any = {};
  pushInbox(s, "outcome", "[card c000001] held", [], "c000001");
  pushInbox(s, "outcome", "[card c000001] executed", [], "c000001");
  for (let i = 2; i <= 8; i++) pushInbox(s, "outcome", `[card c00000${i}] rejected`, [], `c00000${i}`);
  for (let i = 0; i < 7; i++) pushInbox(s, "other", `other ${i}`);
  const box = snapshotInbox(s);
  const out = box.filter((n) => n.kind === "outcome");
  assert.equal(out.length, 8);
  assert.equal(out.filter((n) => n.key === "c000001").map((n) => n.text).join(), "[card c000001] executed");
  assert.ok(INBOX_CAP.outcome >= 8);
  assert.equal(box.filter((n) => n.kind === "other").length, INBOX_CAP.other);
});

// ---- the turn ----
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
test("the card's tool result carries its id; an outcome rides the next message once — a failed turn doesn't duplicate it", async () => {
  const e = await setup();
  const wiki = new JsonWikiStore(path.join(e.dir, "wiki"));
  const sent: any[] = [];
  const steps: (Anthropic.Message | Error)[] = [msg([{ type: "tool_use", id: "t1", name: "note_add", input: {} }], "tool_use"), msg([{ type: "text", text: "卡片在屏幕上。" }], "end_turn"), new Error("529"), msg([{ type: "text", text: "好" }], "end_turn"), msg([{ type: "text", text: "嗯" }], "end_turn")];
  const create: CreateMessage = async (p) => { sent.push(structuredClone(p)); const st = steps.shift()!; if (st instanceof Error) throw st; return st; };
  e.svc.onOutcome = (o) => { const s = e.svc.sessions.peek(o.sessionId); if (s) pushInbox(s, "outcome", outcomeText(o), [], o.cardId); };
  const a = new Assistant(wiki, create, { model: "m", logDir: path.join(e.dir, "log"), actions: e.svc });
  const r = await a.turn(e.s.id, "记一下", e.s);
  const v = r.pending![0]!;
  const id = cardIdOf(v.id);
  assert.match(JSON.stringify(sent[1].messages), new RegExp(`card ${id}`), "the tool result names the card");
  await e.svc.confirm(v.id, v.hash, e.s.id);
  await assert.rejects(a.turn(e.s.id, "然后呢", e.s));
  await a.turn(e.s.id, "然后呢", e.s);
  await a.turn(e.s.id, "还有吗", e.s);
  const count = (p: any) => (JSON.stringify(p.messages.at(-1)).match(new RegExp(`\\[card ${id}`, "g")) ?? []).length;
  assert.deepEqual(sent.slice(2).map(count), [1, 1, 0], "on the failed turn, once on the retry, never again");
});
