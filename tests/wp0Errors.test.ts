import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, NotLinked, Registry, Sessions, errorBody } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { calendarConnector } from "../src/core/gcalActions";
import { MailRecords, mailSendConnector } from "../src/core/mailSend";

// PLAN_IMPROVE §11 0.6(b) — a service that isn't linked is a typed NotLinked from prepare (calendar, mail, Drive),
// mapped in the tool loop to the existing relink show: plain cause + one action; codes / commands only under 详情.
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const call = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random().toString(16).slice(2), name, input }], "tool_use");
const say = (t: string) => msg([{ type: "text", text: t }], "end_turn");

async function setup(steps: Anthropic.Message[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0e-"));
  const reg = new Registry();
  reg.register(calendarConnector({ api: () => null, records: { known: async () => ({}) } as any }));
  reg.register(mailSendConnector({ api: () => null, canSend: () => false, self: () => "", records: new MailRecords(path.join(dir, "mail")), docsRoot: async () => dir, dry: () => true }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "always.json")));
  const sent: any[] = [];
  const create: CreateMessage = async (p) => { sent.push(structuredClone(p)); return steps.shift() ?? say("好"); };
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir: path.join(dir, "log"), actions });
  return { a, s: sessions.get(undefined), sent };
}
const lastTool = (sent: any[]) => JSON.stringify(sent.at(-1).messages.at(-1));

test("calendar not linked → the relink show for 'calendar'; the model hears a plain line, never the terminal command", async () => {
  const e = await setup([call("calendar_create", { title: "交房租", date: "2026-11-07", start: "10:00", end: "", minutes: 0, all_day: false, attendees: [], meet: false, description: "" }), say("日历还没连上。")]);
  const r = await e.a.turn(e.s.id, "周六十点提醒我交房租", e.s);
  assert.deepEqual(r.show, { kind: "relink", service: "calendar" });
  assert.equal(r.pending?.length ?? 0, 0);
  assert.equal(/npm run|--link/.test(lastTool(e.sent)), false);
  assert.match(lastTool(e.sent), /button on screen/);
});

test("mail draft / send with Gmail not linked → relink 'mail'", async () => {
  const e = await setup([call("mail_draft", { draft: "", reply_to: "", reply_all: false, to: ["bob@example.com"], cc: [], subject: "x", body: "y" }), say("Gmail 还没连上。")]);
  const r = await e.a.turn(e.s.id, "给 bob@example.com 写封信", e.s);
  assert.deepEqual(r.show, { kind: "relink", service: "mail" });
});

test("NotLinked → a plain error body: cause + action, details separate (for the page and the confirm route)", () => {
  const b = errorBody(new NotLinked("calendar", "no grant (npm run google -- --link)"));
  assert.equal(b.error, "日历还没连上");
  assert.equal(b.relink, "calendar");
  assert.equal(b.action, "去连接");
  assert.match(b.detail ?? "", /npm run google/);
  const g = errorBody(new Error("Gmail 没有收下这封（500）——没有发出"));
  assert.equal(g.error, "Gmail 没有收下这封（500）——没有发出");
  assert.equal(g.relink, undefined);
});
