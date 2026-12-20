import { test } from "node:test";
import assert from "node:assert/strict";
import { Sessions } from "../src/core/actions";
import { buildQuery, decodeWords, foldQuoted, htmlToText, mailRead, mailSearch, maskMail, parseAddrs, unverifiedSender, MailInputError, type GoogleApi } from "../src/core/mail";

// P2 phase 1 (PLAN_EMAIL v2 §2 + review §12): Gmail read against a FAKE Gmail (no network, no account).

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
const hdrs = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }));
const MAILS: Record<string, any> = {
  "PROVIDER-ID-1": { id: "PROVIDER-ID-1", threadId: "T1", internalDate: String(Date.parse("2026-10-29T09:00:00Z")), snippet: "Thanks for applying &amp; we&#39;d like to talk \u034f\u200c \u034f\u200c",
    payload: { mimeType: "multipart/alternative", headers: hdrs({ From: '"Contoso Recruiting" <jobs@contoso.example>', To: "alex.rivera@gmail.example", Subject: "Interview — Contoso", Date: "Thu, 29 Oct 2026 09:00:00 +0000", "Message-ID": "<a1@contoso.example>", "Authentication-Results": "mx.google.com; dkim=pass; spf=pass; dmarc=pass" }),
      parts: [{ mimeType: "text/plain", headers: hdrs({ "Content-Type": "text/plain; charset=UTF-8" }), body: { data: b64("Hi Alex,\nCould you do Thursday 3pm?\n\nOn Tue, 27 Oct 2026, Alex wrote:\n> my earlier mail") } }] } },
  "PROVIDER-ID-2": { id: "PROVIDER-ID-2", threadId: "T2", internalDate: String(Date.parse("2026-10-28T09:00:00Z")), snippet: "Your code is 482913",
    payload: { mimeType: "text/html", headers: hdrs({ From: "PayPal <service@paypa1-security.example>", Subject: "=?UTF-8?B?" + Buffer.from("482913 是你的验证码").toString("base64") + "?=", Date: "Wed, 28 Oct 2026 09:00:00 +0000", "Reply-To": "other@evil.example", "Authentication-Results": "mx.google.com; spf=fail; dkim=none; dmarc=fail" }),
      body: { data: b64(`<html><head><style>p{}</style></head><body><p>Use 482913 to sign in.</p><img src="https://track.example/p.gif"><a href="https://evil.example/x">https://paypal.com/login</a> <a href="https://login.microsoftonline.com/common/oauth2/authorize?x=1">Sign in</a> <a href="mailto:a@b.c">mail us</a><script>alert(1)</script></body></html>`) } } },
};
function fakeGmail(opts: { status?: number } = {}) {
  const calls: string[] = [];
  const api: GoogleApi = {
    async call(method: string, p: string, o: any = {}) {
      calls.push(`${method} ${p}?${new URLSearchParams(o.query ?? {})}`);
      if (opts.status) return { status: opts.status, json: null };
      if (p.endsWith("/messages")) return { status: 200, json: { messages: Object.keys(MAILS).map((id) => ({ id })) } };
      if (/format=metadata/.test(p)) assert.match(p, /metadataHeaders=From&metadataHeaders=To&/, "metadataHeaders must be repeated (real-run bug)");
      const m = /messages\/([^/?]+)(\?.*)?$/.exec(p);
      if (m) return { status: 200, json: MAILS[decodeURIComponent(m[1]!)] };
      if (/threads\//.test(p)) return { status: 200, json: { messages: [MAILS["PROVIDER-ID-1"], { ...MAILS["PROVIDER-ID-1"], id: "older", payload: { ...MAILS["PROVIDER-ID-1"].payload, parts: [{ mimeType: "text/plain", body: { data: b64("Earlier: thanks for your CV") } }] } }] } };
      return { status: 404, json: null };
    },
  } as any;
  return { api, calls };
}

test("query: wrapped, spam/trash excluded, days clamped; only from/to/subject/after/before; no brackets", () => {
  assert.equal(buildQuery("Contoso", 30), "(Contoso) newer_than:30d -in:spam -in:trash");
  assert.equal(buildQuery("from:contoso.example subject:interview", 9999), "(from:contoso.example subject:interview) newer_than:365d -in:spam -in:trash");
  for (const bad of ["in:anywhere x", "label:secret", "x) OR (in:spam", "{a b}", "deliveredto:me", "-is:unread", '"unbalanced'])
    assert.throws(() => buildQuery(bad, 30), MailInputError, bad);
  assert.equal(buildQuery("", 7), "newer_than:7d -in:spam -in:trash");
  assert.doesNotThrow(() => buildQuery("meeting at 10:00", 30), "a time is not an operator");
});

test("masking: codes in the subject / before the keyword, magic + reset links, card numbers — only in verification mails for codes", () => {
  assert.equal(maskMail("482913 是你的验证码", true), "[验证码已隐藏] 是你的验证码");
  assert.equal(maskMail("Code: AB12-CD34 — enter this verification code", true), "Code: [验证码已隐藏] — enter this verification code");
  assert.equal(maskMail("Order 482913 shipped", false), "Order 482913 shipped", "no keyword → numbers stay");
  assert.match(maskMail("Sign in: https://slack.com/z/abc/T0ABCDEFG1234567xyz", false), /\[链接已隐藏 · slack\.com\]/);
  assert.match(maskMail("https://account.example/reset?u=1", false), /链接已隐藏/);
  assert.equal(maskMail("see https://news.example/2026/10/story", false), "see https://news.example/2026/10/story");
  assert.match(maskMail("card 4111 1111 1111 1111 ok", false), /\[卡号已隐藏\]/);
});

test("HTML → text: no script/style/images; link text that looks like another URL is flagged; mailto stays text; sign-in links hidden", () => {
  const t = htmlToText(Buffer.from(MAILS["PROVIDER-ID-2"].payload.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
  assert.doesNotMatch(t, /alert|p\{\}|track\.example/);
  assert.match(t, /https:\/\/paypal\.com\/login \[⚠ 实际指向 evil\.example\]/);
  assert.match(t, /Sign in \[链接已隐藏 · login\.microsoftonline\.com\]/);
  assert.match(t, /mail us/); assert.doesNotMatch(t, /mailto/);
  assert.match(htmlToText('<a href="https://xn--pypal-4ve.com/">pаypal</a>'), /国际化域名 xn--pypal-4ve\.com/);
});

test("headers: addresses, encoded words, quoted history folded, spoofed sender flagged", () => {
  assert.deepEqual(parseAddrs('"Doe, Jane" <JANE@x.com>, bob@y.org'), [{ name: "Doe, Jane", address: "jane@x.com" }, { name: "", address: "bob@y.org" }]);
  assert.equal(decodeWords("=?UTF-8?B?" + Buffer.from("面试邀请").toString("base64") + "?="), "面试邀请");
  assert.deepEqual(foldQuoted("Yes\n\n在 2026年10月27日 周二, Alex 写道：\n> old"), { text: "Yes", folded: true });
  assert.equal(unverifiedSender("spf=fail; dkim=none; dmarc=fail"), true);
  assert.equal(unverifiedSender("dkim=pass; spf=pass; dmarc=pass"), false);
});

test("mail_search: handles m1, m2 (never provider ids), taint + readPrivate, the query sent is the wrapped one, codes masked in subject AND snippet", async () => {
  const { api, calls } = fakeGmail();
  const s = new Sessions().get(undefined);
  const r = await mailSearch(api, { query: "Contoso", days: 30, max: 10 }, s);
  assert.deepEqual(r.show.items.map((i) => i.handle), ["m1", "m2"]);
  assert.ok(!r.forModel.includes("PROVIDER-ID") && !JSON.stringify(r.show).includes("PROVIDER-ID"), "provider ids never shown");
  assert.equal(new URLSearchParams(calls[0]!.split("?")[1]).get("q"), "(Contoso) newer_than:30d -in:spam -in:trash");
  assert.equal(s.tainted, true); assert.equal(s.readPrivate, true);
  assert.match(r.forModel, /UNTRUSTED/);
  const pp = r.show.items[1]!;
  assert.equal(pp.subject, "[验证码已隐藏] 是你的验证码"); assert.doesNotMatch(pp.snippet + r.forModel, /482913/);
  assert.equal(pp.unverified, true); assert.match(r.forModel, /sender NOT verified/);
  assert.equal(r.show.items[0]!.snippet, "Thanks for applying & we'd like to talk", "entities decoded, preheader padding gone");
  assert.equal(r.show.items[0]!.from, "Contoso Recruiting"); assert.equal(r.show.items[0]!.subject, "Interview — Contoso");
  // a second search continues the numbering (review #11)
  const r2 = await mailSearch(api, { query: "x", days: 7, max: 1 }, s);
  assert.equal(r2.show.items[0]!.handle, "m3");
});

test("mail_read: plain text, quoted history folded, thread on request, unknown handle refused, Reply-To ≠ From flagged", async () => {
  const { api } = fakeGmail();
  const s = new Sessions().get(undefined);
  await mailSearch(api, { query: "Contoso", days: 30, max: 10 }, s);
  const a = await mailRead(api, { handle: "m1", thread: true }, s);
  assert.equal(a.show.body, "Hi Alex,\nCould you do Thursday 3pm?"); assert.equal(a.show.folded, true);
  assert.equal(a.show.fromAddr, "jobs@contoso.example");
  assert.match(a.show.thread![0]!.body, /thanks for your CV/);
  const b = await mailRead(api, { handle: "m2", thread: false }, s);
  assert.equal(b.show.replyToDiffers, true); assert.equal(b.show.unverified, true);
  assert.doesNotMatch(b.forModel + JSON.stringify(b.show), /482913|<script|track\.example/);
  await assert.rejects(mailRead(api, { handle: "m9", thread: false }, s), MailInputError);
  await assert.rejects(mailRead(api, { handle: "m1", thread: false }, new Sessions().get(undefined)), MailInputError, "handles belong to their session");
});

test("403 → the 'tick Gmail' sentence; nothing tainted on a failure", async () => {
  const { api } = fakeGmail({ status: 403 });
  const s = new Sessions().get(undefined);
  await assert.rejects(mailSearch(api, { query: "x", days: 1, max: 1 }, s), /读信权限没有勾选/);
  assert.equal(s.tainted, false);
});

test("code path: mail.ts never writes the mailbox (GET only)", async () => {
  const src = (await import("node:fs")).readFileSync("src/core/mail.ts", "utf8");
  const methods = [...src.matchAll(/api\.call\("([A-Z]+)"/g)].map((m) => m[1]);
  assert.ok(methods.length >= 3 && methods.every((m) => m === "GET"), methods.join());
  assert.doesNotMatch(src, /trash"|\/modify|batchDelete|\/send\b/);
});

test("gmailCall: 429 / 403 rateLimitExceeded → back off and retry (≤ 3); other errors return at once", async () => {
  const { gmailCall } = await import("../src/core/mail");
  const seq = [{ status: 429, json: null }, { status: 403, json: { error: { errors: [{ reason: "userRateLimitExceeded" }] } } }, { status: 200, json: { ok: 1 } }];
  const waits: number[] = []; let n = 0;
  const api = { call: async () => seq[n++]! } as any;
  const r = await gmailCall(api, "GET", "/x", {}, async (ms) => { waits.push(ms); });
  assert.equal(r.status, 200); assert.deepEqual(waits, [1000, 2000]);
  let m = 0;
  const r2 = await gmailCall({ call: async () => (m++, { status: 403, json: { error: { message: "insufficient permissions" } } }) } as any, "GET", "/x", {}, async () => {});
  assert.equal(r2.status, 403); assert.equal(m, 1, "a real 403 is not retried");
});

test("mail_search with no result: the model is told Gmail needs whole words, not to shorten the author's words, and not to say the mail doesn't exist (e.g. 「mailbox」)", async () => {
  const api = { call: async () => ({ status: 200, json: { messages: [] } }) } as any;
  const r = await mailSearch(api, { query: "from:mailbox", days: 30, max: 10 }, new Sessions().get(undefined));
  assert.equal(r.show.items.length, 0);
  assert.match(r.forModel, /whole words only/); assert.match(r.forModel, /Never shorten the author's words/); assert.match(r.forModel, /Don't say the mail doesn't exist/);
});
