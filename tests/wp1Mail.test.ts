import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { MailRecords, mailSendConnector, noteTurn, recheckAttempt, resolveNotSent, recoverSends } from "../src/core/mailSend";
import type { GoogleApi } from "../src/core/mail";

// PLAN_IMPROVE §12.4 (1.2 + F12) — a send whose outcome is ambiguous is never called "not sent" without proof; the lookup
// uses the mailbox history (not the lagging search) and our Message-ID; one send per draft, atomically.
const SELF = "me@gmail.example";
const TO = "mailbox77@hotmail.example";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
import { heldSettled } from "./support/settle";
type Mode = "ok" | "acceptThenDrop" | "lostBefore" | "refused" | "status";
interface Sent { id: string; messageId: string; to: string; subject: string; body: string }
function gmail(o: { mode?: Mode; status?: number; landThen?: boolean; searchLag?: boolean; historyFails?: boolean } = {}) {
  const st = { mode: o.mode ?? "ok", posts: 0, sent: [] as Sent[] };
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  const land = (raw64: string) => {
    const raw = Buffer.from(raw64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const h = (n: string) => (new RegExp(`^${n}: (.*)$`, "mi").exec(raw)?.[1] ?? "").trim();
    const body = raw.split(/\r?\n\r?\n/).slice(1).join("\n\n");
    const decoded = /base64/i.test(h("Content-Transfer-Encoding")) ? Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8") : body;
    // like the real Gmail (WP1a real send, 11-03): our Message-ID is REPLACED with Gmail's own
    st.sent.push({ id: `S${st.sent.length + 1}`, messageId: `<CAN${st.sent.length + 1}gmail@mail.gmail.com>`, to: h("To"), subject: h("Subject"), body: decoded });
  };
  const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const api: GoogleApi = {
    async call(method: string, p: string, opt: any = {}) {
      if (method === "POST" && p.endsWith("/messages/send")) {
        st.posts++;
        if (st.mode === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
        if (st.mode === "lostBefore") throw timeout();
        land(opt.body.raw);
        if (st.mode === "acceptThenDrop") throw timeout();
        if (st.mode === "status") { if (!o.landThen) st.sent.pop(); return { status: o.status!, json: null }; }
        return { status: 200, json: { id: st.sent.at(-1)!.id } };
      }
      if (method !== "GET") return { status: 405, json: null };
      if (p.endsWith("/profile")) return { status: 200, json: { historyId: "100" } };
      if (p.endsWith("/history")) return o.historyFails ? { status: 500, json: null } : { status: 200, json: { history: st.sent.map((m) => ({ messagesAdded: [{ message: { id: m.id, labelIds: ["SENT"] } }] })) } };
      if (p.endsWith("/messages")) return { status: 200, json: { messages: o.searchLag ? [] : st.sent.map((m) => ({ id: m.id })) } };
      const id = /messages\/([^/?]+)/.exec(p)?.[1];
      const m = st.sent.find((x) => x.id === id);
      if (!m) return { status: 404, json: null };
      return { status: 200, json: { id: m.id, payload: { mimeType: "text/plain", headers: [{ name: "Message-ID", value: m.messageId }, { name: "To", value: m.to }, { name: "Subject", value: m.subject }], body: { data: b64(m.body) } } } };
    },
  } as any;
  return { api, st };
}
async function setup(g: ReturnType<typeof gmail>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1m-"));
  const records = new MailRecords(path.join(dir, "mail"));
  const reg = new Registry();
  reg.register(mailSendConnector({ api: () => g.api, canSend: () => true, self: () => SELF, records, docsRoot: async () => path.join(dir, "docs"), dry: () => false, holdMs: 40 }));
  const sessions = new Sessions();
  const svc = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  const s = sessions.get(undefined);
  const said = `给 ${TO} 发封测试邮件`;
  s.utterance = said; noteTurn(s, said);
  const d = await svc.propose(s, "mail_draft", { draft: "", reply_to: "", reply_all: false, to: [TO], cc: [], subject: "测试 · test", body: "这是一封测试邮件。" }, { utterance: said });
  const draftId = ((await svc.confirm((d as any).view.id, (d as any).view.hash, s.id)).result as any).draftId as string;
  const card = async () => { const o = await svc.propose(s, "mail_send", { draft: draftId }); return (o as any).view; };
  const send = async (v?: any) => { v ??= await card(); await svc.confirm(v.id, v.hash, s.id); await heldSettled(svc); };
  const attempt = async () => Object.values((await records.ledger()).attempts).at(-1)!;
  return { dir, records, svc, s, draftId, card, send, attempt };
}

test("accept-then-drop + a lagging search → found in the mailbox history (matched by To + subject + body — Gmail replaces our Message-ID) → sent; exactly 1 POST", async () => {
  const g = gmail({ mode: "acceptThenDrop", searchLag: true });
  const e = await setup(g);
  await e.send();
  assert.equal(g.st.posts, 1);
  assert.equal((await e.attempt()).status, "sent");
  assert.equal((await e.records.draft(e.draftId))!.status, "sent");
});

test("lost before arriving + a lagging search → UNKNOWN (never 'not sent'); no second POST; that draft can't be sent until resolved", async () => {
  const g = gmail({ mode: "lostBefore", searchLag: true });
  const e = await setup(g);
  await e.send();
  assert.equal((await e.attempt()).status, "unknown");
  g.st.mode = "ok";
  await assert.rejects(e.card(), /没有得到确认|不确定/);
  assert.equal(g.st.posts, 1);
});

test("the history lookup failing too → unknown", async () => {
  const g = gmail({ mode: "lostBefore", searchLag: true, historyFails: true });
  const e = await setup(g);
  await e.send();
  assert.equal((await e.attempt()).status, "unknown");
});

test("5xx is looked up (landed → sent; not landed → unknown); 4xx is a definite not-sent and the draft can be sent again", async () => {
  const g1 = gmail({ mode: "status", status: 503, landThen: true, searchLag: true });
  const e1 = await setup(g1);
  await e1.send();
  assert.equal((await e1.attempt()).status, "sent");
  const g2 = gmail({ mode: "status", status: 503, searchLag: true });
  const e2 = await setup(g2);
  await e2.send();
  assert.equal((await e2.attempt()).status, "unknown");
  const g3 = gmail({ mode: "status", status: 400 });
  const e3 = await setup(g3);
  await e3.send();
  assert.equal((await e3.attempt()).status, "not_sent");
  g3.st.mode = "ok";
  await e3.send();
  assert.equal((await e3.attempt()).status, "sent");
  assert.equal(g3.st.posts, 2);
});

test("a refused connection (nothing left this Mac) → not sent", async () => {
  const g = gmail({ mode: "refused" });
  const e = await setup(g);
  await e.send();
  assert.equal((await e.attempt()).status, "not_sent");
});

test("F12: two send cards of one draft confirmed together → 1 POST; a card confirmed after the first went → refused", async () => {
  const g = gmail();
  const e = await setup(g);
  const a = await e.card();
  const b = await e.card();
  assert.notEqual(a.id, b.id);
  await Promise.allSettled([e.svc.confirm(a.id, a.hash, e.s.id), e.svc.confirm(b.id, b.hash, e.s.id)]);
  await heldSettled(e.svc);
  assert.equal(g.st.posts, 1);
  const c = await e.card().catch(() => null);
  assert.equal(c, null, "a sent draft gets no new card");
});

test("再查一次: an unknown attempt later found in the history → sent (draft marked sent); still missing → stays unknown", async () => {
  const g = gmail({ mode: "lostBefore", searchLag: true });
  const e = await setup(g);
  await e.send();
  const a = await e.attempt();
  assert.equal(await recheckAttempt(e.records, g.api, a.id), "unknown");
  g.st.sent.push({ id: "S9", messageId: "<CAN9gmail@mail.gmail.com>", to: TO, subject: "测试 · test", body: "这是一封测试邮件。" }); // it had gone after all (Gmail's own Message-ID)
  assert.equal(await recheckAttempt(e.records, g.api, a.id), "sent");
  assert.equal((await e.records.draft(e.draftId))!.status, "sent");
});

test("我看过了，没发出: re-checks first (found → sent); otherwise not_sent by the author and the draft is sendable again", async () => {
  const g = gmail({ mode: "lostBefore", searchLag: true });
  const e = await setup(g);
  await e.send();
  const a = await e.attempt();
  assert.equal(await resolveNotSent(e.records, g.api, a.id), "not_sent");
  const r = (await e.records.ledger()).attempts[a.id]!;
  assert.equal(r.status, "not_sent");
  assert.equal((r as any).by, "author");
  g.st.mode = "ok";
  await e.send();
  assert.equal((await e.attempt()).status, "sent");
  const g2 = gmail({ mode: "acceptThenDrop", searchLag: true, historyFails: true });
  const e2 = await setup(g2);
  await e2.send();
  const a2 = await e2.attempt();
  assert.equal(a2.status, "unknown");
  (g2 as any).st.mode = "ok";
  const ok = gmail({ searchLag: false }); // history still failing, search caught up: the mail IS in Sent
  ok.st.sent = g2.st.sent;
  assert.equal(await resolveNotSent(e2.records, ok.api, a2.id), "sent", "the author's 'not sent' is checked first");
});

test("restart mid-POST: recoverSends finds it → sent, AND the draft is marked sent", async () => {
  const g = gmail({ mode: "acceptThenDrop", searchLag: true });
  const e = await setup(g);
  await e.send();
  // pretend the server died mid-POST
  await e.records.updateLedger((l) => { Object.values(l.attempts).at(-1)!.status = "sending"; });
  await e.records.saveDraft({ ...(await e.records.draft(e.draftId))!, status: "draft" });
  const notes = await recoverSends(e.records, g.api);
  assert.match(notes.join(), /已经发出/);
  assert.equal((await e.records.draft(e.draftId))!.status, "sent");
});
