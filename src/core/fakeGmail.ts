import { promises as fs } from "node:fs";
import type { GoogleApi } from "./mail";

// A FAKE Gmail for a data copy only (SP_DATA_DIR + SP_FAKE_GMAIL=<fixture.json>) — the UI self-test and the simulated
// author run the real page, the real model and the real send flow against it; sends are dry-run anyway (a data copy).
// Fixture: { self, mails: [{ id, from, to, cc?, replyTo?, subject, date, messageId, body }] }.
export interface FakeMail { id: string; from: string; to: string; cc?: string; replyTo?: string; subject: string; date: string; messageId: string; body: string }
export async function fakeGmailFrom(file: string): Promise<{ api: GoogleApi; self: string }> {
  const fx = JSON.parse(await fs.readFile(file, "utf8")) as { self: string; mails: FakeMail[] };
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  const msg = (m: FakeMail) => ({
    id: m.id, threadId: "T" + m.id, internalDate: String(Date.parse(m.date)), snippet: m.body.slice(0, 80),
    payload: { mimeType: "text/plain", headers: Object.entries({ From: m.from, To: m.to, ...(m.cc ? { Cc: m.cc } : {}), ...(m.replyTo ? { "Reply-To": m.replyTo } : {}), Subject: m.subject, Date: m.date, "Message-ID": m.messageId })
      .map(([name, value]) => ({ name, value })), body: { data: b64(m.body) } },
  });
  const api: GoogleApi = {
    async call(method: string, p: string) {
      if (method !== "GET") return { status: 403, json: { error: "the fake Gmail never sends" } };
      if (/\/messages(\?|$)/.test(p)) return { status: 200, json: { messages: fx.mails.map((m) => ({ id: m.id, threadId: "T" + m.id })), resultSizeEstimate: fx.mails.length } };
      const id = /\/messages\/([^/?]+)/.exec(p)?.[1];
      const m = fx.mails.find((x) => x.id === decodeURIComponent(id ?? ""));
      if (m) return { status: 200, json: msg(m) };
      const t = /\/threads\/T([^/?]+)/.exec(p)?.[1];
      const tm = fx.mails.find((x) => x.id === decodeURIComponent(t ?? ""));
      return tm ? { status: 200, json: { messages: [msg(tm)] } } : { status: 404, json: null };
    },
  } as any;
  return { api, self: fx.self };
}
