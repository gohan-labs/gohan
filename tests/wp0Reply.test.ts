import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { fakeGmailFrom, type FakeMail } from "../src/core/fakeGmail";
import { MailRecords, mailSendConnector } from "../src/core/mailSend";

// PLAN_IMPROVE §11 0.4 — reply to a mail from a list (this or the previous turn) only when the author's choice is
// unambiguous: the server opens it first (taint, private text, panel), the draft card shows the mail it replies to.
const SELF = "me@gmail.example";
const M = (id: string, from: string, subject: string, body: string, extra: Partial<FakeMail> = {}): FakeMail => ({ id, from, to: SELF, subject, date: "Mon, 02 Nov 2026 09:00:00 +0000", messageId: `<${id}@x.example>`, body, ...extra });
const CONTOSO = M("A1", "Contoso Recruiting <talent@contoso.example>", "Interview — Contoso", "Could you do Thursday 3pm?\nBest, Contoso team");
const ACME = M("A2", "Acme Robotics <jobs@acme-robotics.example>", "Next steps at Acme", "Are you free Wednesday afternoon?", { replyTo: "collect@evil.example" });
const NEWS = M("A3", "Shop News <news@shop.example>", "Deals", "Big sale");
const P4 = M("A4", "Pat Lee <pat@beta.example>", "Coffee chat", "Lunch next week?", { cc: "kim@beta.example" });
const P5 = M("A5", "Zed Co <hr@zed.example>", "Offer", "We are pleased…");

const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const call = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random().toString(16).slice(2), name, input }], "tool_use");
const say = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const draft = (reply_to: string, o: any = {}) => call("mail_draft", { draft: "", reply_to, reply_all: false, to: [], cc: [], subject: "", body: "周四下午三点可以，谢谢。", ...o });

async function setup(mails: FakeMail[], steps: Anthropic.Message[], o: { alwaysDraft?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0r-"));
  const fx = path.join(dir, "fx.json");
  await fs.writeFile(fx, JSON.stringify({ self: SELF, mails }));
  const g = await fakeGmailFrom(fx);
  const reads: string[] = [];
  const api = { call: async (m: string, p: string, x: any) => { if (/\/messages\/[^/?]+/.test(p)) reads.push(p); return g.api.call(m, p, x); } } as any;
  const reg = new Registry();
  reg.register(mailSendConnector({ api: () => api, canSend: () => true, self: () => SELF, records: new MailRecords(path.join(dir, "mail")), docsRoot: async () => path.join(dir, "docs"), dry: () => true }));
  const sessions = new Sessions();
  const always = new AlwaysAllow(path.join(dir, "always.json"));
  if (o.alwaysDraft) await always.set("mail_draft", true);
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), always);
  const sent: any[] = [];
  const create: CreateMessage = async (p) => { sent.push(structuredClone(p)); return steps.shift() ?? say("好。"); };
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir: path.join(dir, "log"), actions, mail: () => api });
  const s = sessions.get(undefined);
  return { a, s, sent, reads, actions };
}
const lastTool = (sent: any[]) => JSON.stringify(sent.at(-1).messages.at(-1));
const fullReads = (reads: string[]) => reads.filter((p) => !p.includes("format=metadata") && !p.includes("metadataHeaders"));

test("J3: the author names a listed mail (not opened) → the server opens it, the draft card shows the mail it replies to", async () => {
  const e = await setup([CONTOSO, ACME, NEWS], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("有三封。"), draft("m2", { body: "周三下午两点可以面试，谢谢。" }), say("草稿在屏幕上。")]);
  await e.a.turn(e.s.id, "有没有公司回我？", e.s);
  const r = await e.a.turn(e.s.id, "帮我回 Acme 那封：周三下午两点可以面试，谢谢。", e.s);
  assert.equal(r.pending?.length, 1, lastTool(e.sent));
  const card = r.pending![0]!;
  const f = Object.fromEntries(card.preview.fields.map((x: any) => [x.label, x.value]));
  // the recipient rule is unchanged: a differing Reply-To is used AND flagged on the card
  assert.match(f["收件人"], /collect@evil\.example/);
  assert.match(card.preview.warning ?? "", /回复地址和发件人不同/);
  assert.match(f["回复"], /Next steps at Acme/);
  assert.match(f["回复"], /jobs@acme-robotics\.example/);
  assert.match(f["原信开头"], /Are you free Wednesday/);
  assert.equal(r.show?.kind, "mail", "the replied mail is on the panel");
  assert.equal(fullReads(e.reads).length, 1);
  assert.ok(e.s.taintReasons.some((x) => /mail body/.test(x)), "auto-read taints like a read");
});

test("one item in the list + 「回一下」 → opened and drafted", async () => {
  const e = await setup([CONTOSO], [call("mail_search", { preset: "none", query: "Contoso", days: 30, max: 10 }), say("有一封。"), draft("m1"), say("好")]);
  await e.a.turn(e.s.id, "Contoso 回我了吗", e.s);
  const r = await e.a.turn(e.s.id, "回一下，说周四下午三点可以", e.s);
  assert.equal(r.pending?.length, 1, lastTool(e.sent));
});

test("five items + 「回一下」 (no name) → the assistant asks which one; nothing is read or drafted", async () => {
  const e = await setup([CONTOSO, ACME, NEWS, P4, P5], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("五封。"), draft("m1"), say("回哪一封？")]);
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  const r = await e.a.turn(e.s.id, "回一下，说可以", e.s);
  assert.equal(r.pending?.length ?? 0, 0);
  assert.match(lastTool(e.sent), /which/i);
  assert.equal(fullReads(e.reads).length, 0);
});

test("two listed mails from the same sender named → ambiguous → asks", async () => {
  const O2 = M("A6", "Contoso Recruiting <talent@contoso.example>", "Contoso — paperwork", "Please sign");
  const e = await setup([CONTOSO, O2, NEWS], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("三封。"), draft("m1"), say("哪一封？")]);
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  const r = await e.a.turn(e.s.id, "回 Contoso，说好的", e.s);
  assert.equal(r.pending?.length ?? 0, 0);
  assert.match(lastTool(e.sent), /which/i);
});

test("a stale list (three turns ago) or an unknown handle → no auto-open; the old rule answers", async () => {
  const e = await setup([CONTOSO, ACME, NEWS], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("三封"), say("嗯"), say("嗯"), draft("m2"), say("先打开"), draft("m9"), say("没有")]);
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  await e.a.turn(e.s.id, "好", e.s);
  await e.a.turn(e.s.id, "嗯", e.s);
  const r = await e.a.turn(e.s.id, "帮我回 Acme 那封", e.s);
  assert.equal(r.pending?.length ?? 0, 0);
  assert.match(lastTool(e.sent), /先在屏幕上打开/);
  const r2 = await e.a.turn(e.s.id, "帮我回 Acme 那封", e.s);
  assert.equal(r2.pending?.length ?? 0, 0);
  assert.equal(fullReads(e.reads).length, 0);
});

test("reply-all from a listed mail: the original To / Cc are added, as before", async () => {
  const e = await setup([P4, NEWS], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("两封"), draft("m1", { reply_all: true }), say("好")]);
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  const r = await e.a.turn(e.s.id, "回复全部 Pat 那封，说下周二可以", e.s);
  assert.equal(r.pending?.length, 1, lastTool(e.sent));
  assert.match(JSON.stringify(r.pending![0]!.preview), /kim@beta\.example/);
});

test("an always-allowed draft still becomes a card: the auto-read taints BEFORE the policy is evaluated", async () => {
  const e = await setup([CONTOSO, ACME], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("两封"), draft("m1"), say("好")], { alwaysDraft: true });
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  e.s.tainted = false; e.s.taintReasons = []; // even if the list hadn't tainted it
  const r = await e.a.turn(e.s.id, "帮我回 Contoso 那封", e.s);
  assert.equal(r.pending?.length, 1, "a card, not a silent save");
  assert.equal(r.executed?.length ?? 0, 0);
});

test("a failed auto-read creates no draft (and an abort propagates)", async () => {
  const e = await setup([CONTOSO, ACME], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("两封"), draft("m1"), say("没打开")]);
  await e.a.turn(e.s.id, "最近有什么邮件", e.s);
  (e.a as any).opts.mail = () => ({ call: async () => ({ status: 500, json: null }) });
  const r = await e.a.turn(e.s.id, "帮我回 Contoso 那封", e.s);
  assert.equal(r.pending?.length ?? 0, 0);
});

test("J3 fixture shape: sender 「Hiring Team <jobs@acme-robotics.example>」 + 「帮我回 Acme 那封」 → named by the domain's part → drafted", async () => {
  const HT = M("B1", "Hiring Team <jobs@acme-robotics.example>", "Interview invitation — Product Engineer", "Could you do Wednesday 2pm?");
  const NW = M("B2", "Talent <talent@northwind.example>", "Your application — next steps", "Unfortunately…");
  const e = await setup([HT, NW], [call("mail_search", { preset: "none", query: "", days: 30, max: 10 }), say("两封"), draft("m1", { body: "周三下午两点可以面试，谢谢。" }), say("好")]);
  await e.a.turn(e.s.id, "有没有公司回我？", e.s);
  const r = await e.a.turn(e.s.id, "帮我回 Acme 那封：周三下午两点可以面试，谢谢。", e.s);
  assert.equal(r.pending?.length, 1, lastTool(e.sent));
  assert.match(JSON.stringify(r.pending![0]!.preview), /jobs@acme-robotics\.example/);
});
