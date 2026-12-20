import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { NotLinked, sha256, type ActionSpec, type Connector, type SessionState } from "./actions";
import { readStore, updateStore, type StoreOpts } from "./jsonFile";
import { RelinkNeeded } from "./google";
import { normaliseSpokenEmails } from "./gcal";
import { refOf, type Addr, type GoogleApi, type MailRef } from "./mail";

// P2 phase 3 — drafts (R1, local) and sending (R2 + a 10-second hold). PLAN_EMAIL §3 + review §12 + §16.
//   A draft: the truth in data/mail/drafts/<id>.json (recipients, the evidence for each, versions), the readable
//     file in <docs root>/email/drafts/ — the author may edit it; the send card re-reads it (§16 D1).
//   Recipients only from: this turn's sentence (whole addresses), the stored headers of a mail the author has on
//     screen (reply), or addresses the author has mailed before (their own Sent) named this turn (§3.1, #2, #16).
//   The message is built by code from allow-listed headers; CR/LF/NUL/invisible characters are refused in every
//     header input; the card is rendered by RE-PARSING the exact bytes that will be sent (#1).
//   Sending: the hold (ActionService), a ledger (20/day, 3 new addresses/day, one at a time — survives a restart),
//     an attempt record BEFORE the POST, and after a timeout/restart a look in Sent instead of a retry (#3, #10).
//   Never: deleting, archiving, labelling, forwarding, server drafts, attachments, HTML (§8).

const G = "/gmail/v1/users/me";
export const HOLD_MS = 10_000;
export const LIMITS = { perDay: 20, newPerDay: 3, recipients: 10, body: 20_000, subject: 300 };
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EMAIL_IN_TEXT = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;
/** Anything that could end a header line or hide in one (review #1). */
const HEADER_BAD = /[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/;
export class MailSendError extends Error {}

// ---- the message (review #1) ----
const ALLOWED_HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"] as const;
export interface Outgoing { from: string; to: string[]; cc: string[]; subject: string; body: string; date: string; messageId: string; inReplyTo?: string; references?: string }
const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);
/** RFC 2047 B-encoding in whole UTF-8 characters, ≤ 45 bytes per word. */
export function encodeWord(s: string): string {
  if (ascii(s) && !/=\?/.test(s)) return s;
  const words: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch) > 45) { words.push(cur); cur = ""; }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}
function checkHeaderValue(label: string, v: string) {
  if (HEADER_BAD.test(v)) throw new MailSendError(`${label}里有换行或看不见的字符——不能发`);
}
const MSGID = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/; // printable, no < > or spaces inside
export function cleanRefs(v: string): string {
  return (String(v ?? "").match(/<[^<>\s]{1,250}>/g) ?? []).filter((x) => MSGID.test(x)).slice(-20).join(" ");
}
export function buildRaw(m: Outgoing): string {
  for (const [label, v] of [["发件人", m.from], ["主题", m.subject], ["日期", m.date], ["Message-ID", m.messageId], ["回复的邮件", m.inReplyTo ?? ""], ["引用", m.references ?? ""]] as const) checkHeaderValue(label, v);
  for (const a of [m.from, ...m.to, ...m.cc]) if (!EMAIL.test(a)) throw new MailSendError(`「${a.slice(0, 60)}」不是一个邮箱地址`);
  if (!m.to.length) throw new MailSendError("没有收件人");
  if (m.to.length + m.cc.length > LIMITS.recipients) throw new MailSendError(`收件人最多 ${LIMITS.recipients} 个`);
  if (!MSGID.test(m.messageId) || (m.inReplyTo && !MSGID.test(m.inReplyTo))) throw new MailSendError("邮件编号不对");
  if (/\u0000/.test(m.body)) throw new MailSendError("正文里有不能发的字符");
  const lines = [
    `From: ${m.from}`, `To: ${m.to.join(", ")}`, ...(m.cc.length ? [`Cc: ${m.cc.join(", ")}`] : []),
    `Subject: ${encodeWord(m.subject)}`, `Date: ${m.date}`, `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${m.references || m.inReplyTo}`] : []),
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64",
  ];
  const b64 = Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return lines.join("\r\n") + "\r\n\r\n" + b64 + "\r\n";
}
/** What the card shows: the raw bytes parsed back — any header outside the allow-list, or a second copy, refuses. */
export function parseRaw(raw: string): Outgoing & { headers: string[] } {
  const cut = raw.indexOf("\r\n\r\n");
  if (cut < 0) throw new MailSendError("邮件格式不对");
  const unfolded = raw.slice(0, cut).replace(/\r\n[ \t]+/g, " ");
  const h = new Map<string, string>();
  const names: string[] = [];
  for (const line of unfolded.split("\r\n")) {
    const i = line.indexOf(":");
    const name = line.slice(0, i);
    const canon = ALLOWED_HEADERS.find((x) => x.toLowerCase() === name.toLowerCase());
    if (i <= 0 || !canon) throw new MailSendError(`邮件里有不允许的部分「${name.slice(0, 30)}」`);
    if (h.has(canon)) throw new MailSendError(`邮件里「${canon}」出现了两次`);
    h.set(canon, line.slice(i + 1).trim());
    names.push(canon);
  }
  const dec = (s: string) => s.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=\s*/gi, (_m, b: string) => Buffer.from(b, "base64").toString("utf8")).replace(/\s+$/, "");
  const addrs = (s: string | undefined) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);
  const body = Buffer.from(raw.slice(cut + 4).replace(/\r\n/g, ""), "base64").toString("utf8").replace(/\r\n/g, "\n");
  return {
    headers: names, from: h.get("From") ?? "", to: addrs(h.get("To")), cc: addrs(h.get("Cc")), subject: dec(h.get("Subject") ?? ""),
    date: h.get("Date") ?? "", messageId: h.get("Message-ID") ?? "", ...(h.has("In-Reply-To") ? { inReplyTo: h.get("In-Reply-To")! } : {}),
    ...(h.has("References") ? { references: h.get("References")! } : {}), body,
  };
}
/** The bytes must say exactly what was asked — else nothing is sent (the card is rendered from the parse). */
export function roundTrips(m: Outgoing, raw: string): boolean {
  const p = parseRaw(raw);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  return p.from === m.from && same(p.to, m.to) && same(p.cc, m.cc) && p.subject === m.subject && p.body === m.body.replace(/\r\n/g, "\n") &&
    p.messageId === m.messageId && (p.inReplyTo ?? "") === (m.inReplyTo ?? "");
}
export const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const bodyHash = (body: string) => sha256(body.replace(/\r\n/g, "\n").replace(/\s+$/, ""));

// ---- the session: turns, what is on screen, private texts (review #2, #4) ----
type SendSession = SessionState & { send?: { turn: number; shown: { handle: string; turn: number }[]; said: string[]; privateTexts: { source: string; text: string }[]; privateBytes: number; listed?: { handles: string[]; turn: number }[] } };
function sbox(s: SessionState) { const m = s as SendSession; return (m.send ??= { turn: 0, shown: [], said: [], privateTexts: [], privateBytes: 0 }); }
/** PLAN_IMPROVE 0.4: a mail list shown on screen (mail_search) — its handles and the turn (the `sbox().turn` counter). */
export function noteListed(s: SessionState, handles: string[]) {
  const b = sbox(s);
  (b.listed ??= []).push({ handles: [...handles], turn: b.turn });
  if (b.listed.length > 10) b.listed.shift();
}
/** 0.4: may the server open a LISTED mail before drafting a reply to it? Only on the author's unambiguous choice:
 * the handle is in a list shown this / the previous turn, not opened since, and either the author's words name that
 * mail and no other listed one (sender / company / subject words), or the list had one item. "ask" = say which one. */
export function listedChoice(session: SessionState, handle: string, utterance: string): "open" | "ask" | "no" {
  const b = sbox(session);
  const h = String(handle ?? "").trim();
  const list = [...(b.listed ?? [])].reverse().find((l) => l.turn >= b.turn - 1 && l.handles.includes(h));
  if (!list) return "no"; // not from a recent list: the old rule answers (open it first / no such mail)
  if (b.shown.some((x) => x.handle === h && x.turn >= b.turn - 1)) return "no"; // already on screen
  const named = list.handles.filter((x) => { const r = refOf(session, x); return !!r && namesMail(r, utterance); });
  if (named.length === 1 && named[0] === h) return "open";
  if (list.handles.length === 1 && named.length === 0) return "open";
  return "ask";
}
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function mentions(names: string[], utterance: string) {
  const u = utterance.normalize("NFKC").toLowerCase();
  return names.some((n) => /^[\p{Script=Han}]+$/u.test(n) ? u.includes(n) : new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(n)}($|[^\\p{L}\\p{N}])`, "u").test(u));
}
/** The sender named: the address, the display name or one of its words, the domain's first label ("contoso" of contoso.example). */
function senderNames(ref: MailRef): string[] {
  if (!ref.from) return [];
  const [local, domain = ""] = ref.from.address.split("@");
  const words = ref.from.name.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !GENERIC.has(w));
  const label = domain.split(".")[0]!;
  // a hyphenated company domain ("acme-robotics") is named by its parts too — 「回 Acme 那封」 (WP0 acceptance J3)
  const parts = label.includes("-") ? label.split("-").filter((w) => w.length >= 3) : [];
  return [ref.from.address, ref.from.name.normalize("NFKC").toLowerCase(), ...(GENERIC.has(local!) ? [] : [local!]), ...words, label, ...parts].filter((x) => x && x.length >= 2 && !GENERIC.has(x));
}
const SUBJECT_STOP = new Set(["re", "fw", "fwd", "your", "you", "our", "for", "with", "from", "next", "steps", "update", "回复", "转发"]);
function namesMail(ref: MailRef, utterance: string) {
  const subj = ref.subject.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= (/^[\p{Script=Han}]+$/u.test(w) ? 2 : 3) && !SUBJECT_STOP.has(w) && !GENERIC.has(w));
  return mentions(senderNames(ref), utterance) || mentions(subj, utterance);
}
/** Called once per author turn (assistant.ts) — the reply rule's "this or the previous turn". */
export function noteTurn(s: SessionState, utterance: string) {
  const b = sbox(s);
  b.turn++;
  b.said.push(String(utterance ?? "").slice(0, 4000));
  if (b.said.length > 40) b.said.shift();
}
/** A mail shown on the reading card (mailRead). */
export function noteShown(s: SessionState, handle: string) { const b = sbox(s); b.shown.push({ handle, turn: b.turn }); if (b.shown.length > 40) b.shown.shift(); }
const PRIVATE_CAP = 200_000;
/** Private text this session read (wiki, documents, mails, calendar) — only for the hint (review #4). */
export function notePrivate(s: SessionState | undefined, source: string, text: string) {
  if (!s || !text) return;
  const b = sbox(s);
  const t = String(text).slice(0, 50_000);
  b.privateTexts.push({ source, text: t });
  b.privateBytes += t.length;
  while (b.privateBytes > PRIVATE_CAP && b.privateTexts.length > 1) b.privateBytes -= b.privateTexts.shift()!.text.length;
}

// ---- recipients (§3.1 + review #2 #9 #16) ----
export type Source = "said" | "reply" | "known" | "file";
export interface Known { seededAt?: string; addrs: Record<string, { at: string }> }
const GENERIC = new Set(["team", "recruiting", "recruitment", "talent", "noreply", "no-reply", "donotreply", "info", "support", "hello", "jobs", "careers", "hr", "mail", "news", "newsletter", "the", "and", "notifications", "gmail", "outlook", "hotmail", "qq", "163", "icloud", "yahoo"]);
const REPLY_WORDS = /回复|回他|回她|回它|回一下|回个|回封|回信|回这封|回那封|答复|reply|respond|write back/i;
export interface GateCtx { utterance: string; known: Known; session: SessionState; self: string }
export interface GateOut { to: string[]; cc: string[]; evidence: Record<string, Source>; refused: string[]; notes: string[]; reply?: MailRef & { handle: string } }
/** The words the author used this turn: whole addresses, and local parts of known addresses (≥ 3 chars, whole word). */
function said(utterance: string) {
  const norm = normaliseSpokenEmails(utterance);
  return { addrs: new Set(norm.match(EMAIL_IN_TEXT) ?? []), words: new Set(norm.split(/[^a-z0-9._%+-]+/).filter((w) => w.length >= 3)) };
}
export function replyTarget(session: SessionState, handle: string, utterance: string): MailRef & { handle: string } {
  const ref = refOf(session, handle);
  if (!ref || !ref.from) throw new MailSendError(`没有「${String(handle).slice(0, 12)}」这封——先读一下要回的那封邮件`);
  const b = sbox(session);
  const seen = [...b.shown].reverse().find((x) => x.handle === handle);
  if (!seen || seen.turn < b.turn - 1) throw new MailSendError("要回的那封邮件得先在屏幕上打开（这一轮或上一轮）——请先说「读一下那封」");
  const latest = b.shown[b.shown.length - 1]?.handle === handle;
  const named = mentions(senderNames(ref), utterance);
  if (!(named || (latest && REPLY_WORDS.test(utterance)))) throw new MailSendError("没听出你要回的是哪封——请说「回复这封」或说出对方的名字");
  return { ...ref, handle };
}
export function gate(asked: { to: string[]; cc: string[]; replyTo?: string; replyAll?: boolean }, ctx: GateCtx, prior?: Record<string, Source>): GateOut {
  const s = said(ctx.utterance);
  const evidence: Record<string, Source> = { ...(prior ?? {}) };
  const refused: string[] = [], notes: string[] = [];
  let reply: GateOut["reply"];
  const self = ctx.self.toLowerCase();
  const rcpt: { to: string[]; cc: string[] } = { to: [], cc: [] };
  if (asked.replyTo) {
    reply = replyTarget(ctx.session, asked.replyTo, ctx.utterance);
    const target = reply.replyTo.length ? reply.replyTo : [reply.from!];
    for (const a of target) { if (a.address !== self) { rcpt.to.push(a.address); evidence[a.address] = "reply"; } }
    if (reply.replyTo.length && reply.replyTo.some((a) => a.address !== reply!.from!.address)) notes.push(`回复地址和发件人不同：会发到 ${target.map((a) => a.address).join(", ")}`);
    if (asked.replyAll) {
      for (const a of [...reply.to, ...reply.cc]) if (a.address !== self && !rcpt.to.includes(a.address)) { rcpt.cc.push(a.address); evidence[a.address] = "reply"; }
      notes.push("回复全部：原邮件的收件人和抄送都会收到");
    }
  }
  for (const [field, list] of [["to", asked.to], ["cc", asked.cc]] as const) {
    for (const raw of (list ?? []).slice(0, 20)) {
      const a = String(raw ?? "").normalize("NFKC").trim().toLowerCase();
      if (!a) continue;
      if (rcpt.to.includes(a) || rcpt.cc.includes(a)) continue;
      if (!EMAIL.test(a)) { refused.push(String(raw).slice(0, 80)); continue; }
      let src: Source | undefined = evidence[a];
      if (!src && s.addrs.has(a)) src = "said";
      if (!src && ctx.known.addrs[a] && s.words.has(a.split("@")[0]!)) src = "known";
      if (!src) { refused.push(a); continue; }
      evidence[a] = src;
      rcpt[field].push(a);
    }
  }
  if (rcpt.to.length + rcpt.cc.length > LIMITS.recipients) throw new MailSendError(`收件人最多 ${LIMITS.recipients} 个`);
  return { to: rcpt.to, cc: rcpt.cc, evidence, refused, notes, ...(reply ? { reply } : {}) };
}

/** 0.4: the first lines of a mail the session read (its private text) — for the reply draft card. */
function openingOf(session: SessionState, handle: string): string {
  const t = [...sbox(session).privateTexts].reverse().find((p) => p.source === `mail:${handle}`)?.text ?? "";
  const one = t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith(">")).slice(0, 3).join(" ").replace(/\s+/g, " ");
  return one.length > 160 ? one.slice(0, 160) + "…" : one;
}

// ---- the private-text hint (review #4): the defence is the whole body on the card; this only points at likely leaks ----
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
const TOKENS = /https?:\/\/[^\s]+|[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+|\+?\d[\d -]{7,}\d|\d{5,}/g;
export function privateHint(body: string, session: SessionState, exclude: string[]): string[] {
  const b = sbox(session);
  const srcs = b.privateTexts.filter((p) => !exclude.includes(p.source));
  if (!srcs.length) return [];
  const own = fold(b.said.join("\n"));
  const fb = fold(body);
  const out: string[] = [];
  const label = (src: string) => (src === "about" ? "关于我" : src.startsWith("wiki") ? "你的维基" : src.startsWith("doc") ? "你的文档" : src.startsWith("mail") ? "另一封邮件" : src.startsWith("cal") ? "你的日历" : "你读过的内容");
  // tokens: numbers, emails, phones, links that are in a private source but not in the author's own words
  for (const m of new Set(fb.match(TOKENS) ?? [])) {
    const t = m.trim();
    if (own.includes(t)) continue;
    const hit = srcs.find((p) => fold(p.text).includes(t));
    if (hit) out.push(`「${t.slice(0, 40)}」来自${label(hit.source)}`);
  }
  // long shared runs: 12 CJK characters / 8 Latin words
  const cjk = (s: string) => [...s.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{12,}/gu)].map((x) => x[0]);
  const words = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const p of srcs) {
    const ft = fold(p.text);
    let found = "";
    for (const run of cjk(fb)) for (let i = 0; i + 12 <= run.length && !found; i++) { const w = run.slice(i, i + 12); if (ft.includes(w) && !own.includes(w)) found = w; }
    if (!found) {
      const wb = words(fb), wt = new Set<string>();
      const tw = words(ft);
      for (let i = 0; i + 8 <= tw.length; i++) wt.add(tw.slice(i, i + 8).join(" "));
      for (let i = 0; i + 8 <= wb.length && !found; i++) { const w = wb.slice(i, i + 8).join(" "); if (wt.has(w) && !own.includes(w)) found = w; }
    }
    if (found) out.push(`有一段和${label(p.source)}一样：「${found.slice(0, 40)}…」`);
    if (out.length >= 5) break;
  }
  return [...new Set(out)].slice(0, 5);
}

// ---- drafts (§16 D1) ----
export interface DraftReply { handle: string; id: string; threadId: string; messageId: string; references: string; subject: string; from: string }
export interface DraftVersion { to: string[]; cc: string[]; subject: string; body: string; at: string; fileHash: string }
export interface Draft {
  id: string; created: string; updated: string; file: string; from: string; to: string[]; cc: string[]; subject: string; body: string;
  reply?: DraftReply; evidence: Record<string, Source>; notes: string[]; fileHash: string; versions: DraftVersion[];
  status: "draft" | "sent"; sent?: { at: string; gmailId: string };
}
const safeName = (s: string) => s.normalize("NFKC").replace(/[\/\\:*?"<>|\u0000-\u001f\u007f]+/g, " ").replace(/^\.+/, "").replace(/\s+/g, " ").trim().slice(0, 60) || "邮件";
export function renderDraft(d: Pick<Draft, "from" | "to" | "cc" | "subject" | "body">): string {
  return `---\n发件人: ${d.from}\n收件人: ${d.to.join(", ")}\n抄送: ${d.cc.join(", ")}\n主题: ${d.subject}\n---\n\n${d.body.replace(/\s+$/, "")}\n`;
}
/** The author's own edits to the file: recipients, subject and body (front matter lines only these three). */
export function parseDraftFile(text: string): { to: string[]; cc: string[]; subject: string; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) throw new MailSendError("草稿文件的开头被改坏了（要保留 --- 之间的几行）");
  const fm = new Map<string, string>();
  for (const line of m[1]!.split("\n")) { const i = line.indexOf(":"); if (i > 0) fm.set(line.slice(0, i).trim(), line.slice(i + 1).trim()); }
  const list = (v: string | undefined) => (v ? v.split(/[,，;；]/).map((x) => x.trim().toLowerCase()).filter(Boolean) : []);
  return { to: list(fm.get("收件人")), cc: list(fm.get("抄送")), subject: fm.get("主题") ?? "", body: m[2]!.replace(/\s+$/, "") };
}

async function writeAtomic(file: string, text: string, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, text, { mode });
  await fs.rename(tmp, file);
}
// PLAN_IMPROVE 1.1 (F19): these gate sending — a file that can't be parsed is never read as empty and overwritten
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
export const KNOWN: StoreOpts<Known> = { name: "发信的已知收件人", mode: 0o600, fallback: () => ({ addrs: {} }), guard: (x): x is Known => isObj(x) && isObj(x.addrs) };
export const LEDGER: StoreOpts<Ledger> = { name: "发信记录", mode: 0o600, fallback: () => ({ days: {}, attempts: {} }),
  guard: (x): x is Ledger => isObj(x) && isObj(x.days) && isObj(x.attempts) && Object.values(x.attempts).every((a: any) => isObj(a) && typeof a.id === "string" && typeof a.draftId === "string" && typeof a.status === "string" && typeof a.at === "string") };
const DRAFT: StoreOpts<Draft | null> = { name: "邮件草稿", mode: 0o600, fallback: () => null,
  guard: (x): x is Draft => isObj(x) && typeof x.id === "string" && typeof x.file === "string" && Array.isArray(x.to) && Array.isArray(x.cc) && typeof x.body === "string" && (x.status === "draft" || x.status === "sent") };

export class MailRecords {
  constructor(readonly dir: string) {}
  private f(...n: string[]) { return path.join(this.dir, ...n); }
  async known(): Promise<Known> { return readStore(this.f("known-recipients.json"), KNOWN); }
  async addKnown(addrs: string[], seededAt?: string) {
    await updateStore(this.f("known-recipients.json"), KNOWN, (k) => {
      for (const a of addrs) if (EMAIL.test(a)) k.addrs[a] ??= { at: new Date().toISOString() };
      if (seededAt) k.seededAt = seededAt;
      return k;
    });
  }
  async draft(id: string): Promise<Draft | null> { return /^d_[0-9a-f]{12}$/.test(id) ? readStore(this.f("drafts", `${id}.json`), DRAFT) : null; }
  async saveDraft(d: Draft) { await updateStore(this.f("drafts", `${d.id}.json`), DRAFT, () => d); }
  async removeDraft(id: string) { await fs.rm(this.f("drafts", `${id}.json`), { force: true }); }
  // the ledger: limits + the one send in flight (review #10); attempts (review #3)
  async ledger(): Promise<Ledger> { return readStore(this.f("send-ledger.json"), LEDGER); }
  ledgerFile() { return this.f("send-ledger.json"); }
  /** a transaction on the ledger (PLAN_IMPROVE 1.1 / 1.2: read → check → change → save under one lock) */
  updateLedger<R>(fn: (l: Ledger) => R | Promise<R>): Promise<R> {
    let out!: R;
    return updateStore(this.f("send-ledger.json"), LEDGER, async (l) => { out = await fn(l); return l; }).then(() => out);
  }
  async saveLedger(l: Ledger) { await updateStore(this.f("send-ledger.json"), LEDGER, () => l); }
}
export interface Attempt { id: string; draftId: string; at: string; to: string[]; cc: string[]; subject: string; bodyHash: string; newAddrs: string[]; status: "held" | "sending" | "sent" | "not_sent" | "unknown"; gmailId?: string; why?: string;
  /** PLAN_IMPROVE 1.2: the mailbox position read just before the POST, our Message-ID, the reply thread — the lookup keys */
  historyId?: string; messageId?: string; threadId?: string;
  /** who resolved an unknown attempt (「我看过了，没发出」) */
  by?: "author" }
export interface Ledger { days: Record<string, { sent: number; newAddrs: string[] }>; attempts: Record<string, Attempt>;
  /** PLAN_IMPROVE 13.4 (B2): the time of a repair — drafts written before it are looked up in Sent on their send card */
  fence?: string;
  /** the repair's local day: new addresses closed (that day's `newAddrs` couldn't be rebuilt) */
  closedNewAddrsDay?: string }
const localDay = (t = new Date()) => t.toLocaleDateString("sv-SE");

// ---- the connector ----
export interface SendDeps {
  api: () => GoogleApi | null;
  canSend: () => boolean;
  self: () => string;
  records: MailRecords;
  docsRoot: () => Promise<string>;
  /** dry-run (§3.3): SP_MAIL_DRY=1, and every data copy unless SP_MAIL=1 — log the request, never call send */
  dry: () => boolean;
  dryLog?: (line: string) => Promise<void>;
  trash?: (file: string) => Promise<void>;
  now?: () => Date;
  /** after a held send settles (sent / not sent / unknown) — the server tells the session */
  settled?: (sessionId: string, a: Attempt) => void;
  /** PLAN_RELIABILITY §3.2: the draft file was edited by hand (seen when the send card is prepared) */
  onDraftEdited?: (draftId: string) => void;
  /** tests only; the author's 10 s otherwise */
  holdMs?: number;
}
type DraftIn = { draft: string; reply_to: string; reply_all: boolean; to: string[]; cc: string[]; subject: string; body: string };
type DraftPayload = { draftId: string; isNew: boolean; prev?: DraftVersion; next: Draft };
type DraftResult = { draftId: string; file: string; isNew: boolean; prev?: DraftVersion; fileHash: string; mailto: string };
type SendPayload = { draftId: string; raw: string; threadId: string; attemptId: string; to: string[]; cc: string[]; subject: string; bodyHash: string; fileHash: string; newAddrs: string[]; /** ours, in the raw message (1.2: the lookup key) */ messageId?: string };
type SendResult = { status: "sent" | "dry"; gmailId: string; to: string[]; subject: string };

export function mailto(d: Pick<Draft, "to" | "cc" | "subject" | "body">): string {
  const q = new URLSearchParams({ ...(d.cc.length ? { cc: d.cc.join(",") } : {}), subject: d.subject, body: d.body.slice(0, 1500) });
  return `mailto:${d.to.map(encodeURIComponent).join(",")}?${q.toString().replace(/\+/g, "%20")}`;
}
function cleanSubject(s: string) { const t = String(s ?? "").normalize("NFC").trim(); checkHeaderValue("主题", t); return t.slice(0, LIMITS.subject); }
function cleanBody(s: string) { const t = String(s ?? "").normalize("NFC").replace(/\r\n/g, "\n").replace(/\s+$/, ""); if (!t) throw new MailSendError("正文是空的"); if (t.length > LIMITS.body) throw new MailSendError(`正文太长（最多 ${LIMITS.body} 字）`); return t; }
const reSubject = (s: string) => (/^\s*(re|回复|答复)\s*[:：]/i.test(s) ? s : `Re: ${s}`);
const fileHashOf = (text: string) => sha256(text);

export function mailSendConnector(deps: SendDeps): Connector {
  const now = () => deps.now?.() ?? new Date();
  const draftDir = async () => path.join(await deps.docsRoot(), "email", "drafts");
  const recipientsLine = (to: string[], known: Known, evidence: Record<string, Source>) =>
    to.map((a) => `${a}${evidence[a] === "file" ? "（文件里新增）" : known.addrs[a] ? "" : "（第一次发给）"}`).join(", ");

  const draft: ActionSpec<DraftIn, DraftPayload, DraftResult> = {
    name: "mail_draft",
    notifies: ["executed"], // the server already says 「Draft … saved (NOT sent)」 (0.3)
    target: (p: { draftId: string }) => `draft:${p.draftId}`, // PLAN_RELIABILITY §3.3: a rewrite of the same draft = a revise
    tier: "R1",
    description: "Write (or revise) an email DRAFT for the author — saved as a local file and shown on a card; nothing is sent. " +
      "A reply: reply_to = the handle of the mail on screen (m1…), to/cc = [] (the reply goes to its sender; reply_all: true adds the original To/Cc). " +
      "A new mail: reply_to = \"\", to = only email addresses the author said or typed THIS message (or someone they mailed before, named now). " +
      "Revise: draft = the id from the last result (e.g. d_…), with the full new subject/body. subject: for a reply \"\" (Re: is added). " +
      "body: plain text in the author's voice and language, only what they asked to say — never copy private notes, wiki text or other mails into it.",
    inputSchema: { type: "object", additionalProperties: false, required: ["draft", "reply_to", "reply_all", "to", "cc", "subject", "body"], properties: {
      draft: { type: "string", description: "\"\" for a new draft, or the draft id to revise" }, reply_to: { type: "string" }, reply_all: { type: "boolean" },
      to: { type: "array", items: { type: "string" } }, cc: { type: "array", items: { type: "string" } }, subject: { type: "string" }, body: { type: "string" },
    } },
    async prepare(input, { session, utterance }) {
      const u = utterance ?? "";
      const self = deps.self();
      if (!self) throw new NotLinked("mail", "no Google grant with Gmail"); // 0.6(b)
      const known = await deps.records.known();
      const old = input.draft ? await deps.records.draft(String(input.draft)) : null;
      if (input.draft && !old) throw new MailSendError("没有这份草稿");
      if (old?.status === "sent") throw new MailSendError("这封已经发出去了——要再写就新建一封");
      const replyTo = old ? undefined : String(input.reply_to ?? "").trim() || undefined;
      // a revision keeps the reply's evidence; it never widens it — new addresses need this turn's words
      const g = gate({ to: input.to ?? [], cc: input.cc ?? [], ...(replyTo ? { replyTo, replyAll: input.reply_all === true } : {}) }, { utterance: u, known, session, self }, old?.evidence);
      if (old?.reply) { for (const a of Object.keys(old.evidence)) if (old.evidence[a] === "reply" && !g.to.includes(a) && !g.cc.includes(a) && old.to.includes(a)) g.to.unshift(a); }
      if (g.refused.length) throw new MailSendError(`这些收件人不能用：${g.refused.join(", ")}——请把对方的邮箱完整地打出来（或说出来）`);
      if (!g.to.length) throw new MailSendError("没有收件人——请说出对方的邮箱，或先打开要回的邮件");
      const reply: DraftReply | undefined = old?.reply ?? (g.reply ? { handle: g.reply.handle, id: g.reply.id, threadId: g.reply.threadId, messageId: MSGID.test(g.reply.messageId.trim()) ? g.reply.messageId.trim() : "", references: cleanRefs(g.reply.references), subject: g.reply.subject.slice(0, 250), from: g.reply.from!.address } : undefined);
      const subject = cleanSubject(String(input.subject ?? "").trim() || (reply ? reSubject(reply.subject.replace(HEADER_BAD, " ")) : ""));
      if (!subject) throw new MailSendError("请给这封邮件一个主题");
      const body = cleanBody(input.body);
      const t = now().toISOString();
      const id = old?.id ?? "d_" + randomBytes(6).toString("hex");
      const file = old?.file ?? path.join(await draftDir(), `${localDay(now())} ${safeName(subject)} ${id.slice(2, 6)}.md`);
      const next: Draft = {
        id, created: old?.created ?? t, updated: t, file, from: self, to: g.to, cc: g.cc, subject, body, ...(reply ? { reply } : {}),
        evidence: g.evidence, notes: [...new Set([...(old?.notes ?? []), ...g.notes])], fileHash: "", versions: old ? [...old.versions, { to: old.to, cc: old.cc, subject: old.subject, body: old.body, at: old.updated, fileHash: old.fileHash }].slice(-20) : [], status: "draft",
      };
      next.fileHash = fileHashOf(renderDraft(next));
      const hint = privateHint(body, session, reply ? [`mail:${reply.handle}`] : []);
      const fields = [
        { label: "发件人", value: self }, { label: "收件人", value: recipientsLine(g.to, known, g.evidence) },
        ...(g.cc.length ? [{ label: "抄送", value: recipientsLine(g.cc, known, g.evidence) }] : []),
        { label: "主题", value: subject }, ...(reply ? [{ label: "回复", value: `${reply.subject.slice(0, 80)} · ${reply.from}` }] : []),
        // 0.4: the mail it replies to is on the card itself — the reviewed identity doesn't depend on the panel
        ...(reply && openingOf(session, reply.handle) ? [{ label: "原信开头", value: openingOf(session, reply.handle) }] : []),
      ];
      const warning = [...g.notes, ...hint].join("；");
      return { payload: { draftId: id, isNew: !old, ...(old ? { prev: next.versions[next.versions.length - 1]! } : {}), next },
        preview: { title: old ? "改好的草稿（还没发）" : reply ? "回信草稿（还没发）" : "新邮件草稿（还没发）", fields, body, ...(warning ? { warning } : {}) } };
    },
    async execute(p) {
      const d = p.next;
      const cur = p.isNew ? null : await deps.records.draft(d.id);
      if (!p.isNew) {
        if (!cur || cur.updated !== p.prev!.at) throw new MailSendError("草稿在这期间改过了——请重新说一次要怎么改");
        const onDisk = await fs.readFile(cur.file, "utf8").catch(() => null);
        if (onDisk != null && fileHashOf(onDisk) !== cur.fileHash) throw new MailSendError("你在文件里改过这份草稿——为了不覆盖你的修改，请在文件里接着改，或直接点「发送」");
      }
      const text = renderDraft(d);
      await writeAtomic(d.file, text);
      await deps.records.saveDraft({ ...d, fileHash: fileHashOf(text) });
      return { draftId: d.id, file: d.file, isNew: p.isNew, ...(p.prev ? { prev: p.prev } : {}), fileHash: fileHashOf(text), mailto: mailto(d) };
    },
    async undo(r) {
      const d = await deps.records.draft(r.draftId);
      if (!d || d.status === "sent") throw new Error("这封已经发出去了，撤销不了");
      const onDisk = await fs.readFile(d.file, "utf8").catch(() => null);
      if (onDisk != null && fileHashOf(onDisk) !== r.fileHash) throw new Error("草稿文件在那之后改过了——不撤销，免得丢掉你的修改");
      if (r.isNew) { if (onDisk != null) await (deps.trash ?? ((f) => fs.rm(f, { force: true })))(d.file); await deps.records.removeDraft(d.id); return; }
      const v = r.prev!;
      const back: Draft = { ...d, to: v.to, cc: v.cc, subject: v.subject, body: v.body, updated: v.at, versions: d.versions.slice(0, -1) };
      const text = renderDraft(back);
      await writeAtomic(d.file, text);
      await deps.records.saveDraft({ ...back, fileHash: fileHashOf(text) });
    },
  };

  /** One held-or-sending send at a time; daily limits (review #10). Throws with the reason. */
  async function reserve(p: SendPayload) {
    return deps.records.updateLedger((l) => {
    // F12 (PLAN_IMPROVE 1.2): one send per draft, decided inside the ledger transaction — two cards confirmed together
    // can't both pass, and a draft that went (or may have gone) can't go again
    const same = Object.values(l.attempts).find((a) => a.draftId === p.draftId && a.id !== p.attemptId && ["held", "sending", "unknown", "sent"].includes(a.status));
    if (same) throw new MailSendError(same.status === "sent" ? "这封已经发出去了" : same.status === "unknown" ? "这封上次发的时候没有得到确认——先「再查一次」或在「已发送」里看一下，免得发两次" : "这封正在发（或在 10 秒等待里）");
    const live = Object.values(l.attempts).find((a) => a.status === "held" || a.status === "sending");
    if (live && live.id !== p.attemptId) throw new MailSendError("还有一封邮件正在发（或在 10 秒等待里）——等它好了再发");
    const day = (l.days[localDay(now())] ??= { sent: 0, newAddrs: [] });
    if (day.sent >= LIMITS.perDay) throw new MailSendError(`今天已经发了 ${LIMITS.perDay} 封——这是每天的上限，明天再发`);
    // 13.4 (B2): on the day the ledger was repaired, today's new addresses are unknown — none more
    if (l.closedNewAddrsDay === localDay(now()) && p.newAddrs.length) throw new MailSendError("修复发信记录的当天不能再发给新地址（今天已经发给过哪些新地址算不出来了）——明天再发");
    const fresh = p.newAddrs.filter((a) => !day.newAddrs.includes(a));
    if (day.newAddrs.length + fresh.length > LIMITS.newPerDay) throw new MailSendError(`今天发给新地址的上限是 ${LIMITS.newPerDay} 个——这封要发给 ${fresh.length} 个新地址`);
    l.attempts[p.attemptId] = { id: p.attemptId, draftId: p.draftId, at: now().toISOString(), to: p.to, cc: p.cc, subject: p.subject, bodyHash: p.bodyHash, newAddrs: p.newAddrs, status: "held" };
    for (const k of Object.keys(l.attempts)) if (Date.parse(l.attempts[k]!.at) < now().getTime() - 30 * 86400_000) delete l.attempts[k];
    });
  }
  function settle(id: string, status: Attempt["status"], extra: Partial<Attempt> = {}) {
    return deps.records.updateLedger((l): Attempt | null => {
      const a = l.attempts[id];
      if (!a) return null;
      Object.assign(a, { status, ...extra });
      if (status === "sent") { const day = (l.days[localDay(now())] ??= { sent: 0, newAddrs: [] }); day.sent++; for (const x of a.newAddrs) if (!day.newAddrs.includes(x)) day.newAddrs.push(x); }
      return a;
    });
  }

  const send: ActionSpec<{ draft: string }, SendPayload, SendResult> = {
    name: "mail_send",
    outcomeRef: (p) => p.draftId, // 0.3: after 撤回 / a failure, 「发吧」 brings this draft's card back
    tier: "R2",
    description: "Put a saved draft on a SEND card (the author clicks 发送, then has 10 seconds to 撤回). You cannot send — only the click does. Use when the author says 发吧 / 发送 / send it: draft = the draft id.",
    inputSchema: { type: "object", additionalProperties: false, required: ["draft"], properties: { draft: { type: "string" } } },
    hold: {
      ms: deps.holdMs ?? HOLD_MS,
      begin: async (p: SendPayload) => reserve(p),
      cancel: async (p: SendPayload, why: string) => { await settle(p.attemptId, "not_sent", { why }); },
    },
    async prepare(input, { session }) {
      if (!deps.api() || !deps.canSend()) throw new NotLinked("mail", "the send scope isn't granted — reconnect Google and tick 「发送邮件」");
      const d = await deps.records.draft(String(input.draft ?? ""));
      if (!d) throw new MailSendError("没有这份草稿——先写草稿");
      if (d.status === "sent") throw new MailSendError("这封已经发出去了");
      const l = await deps.records.ledger();
      const open = Object.values(l.attempts).find((a) => a.draftId === d.id && (a.status === "sending" || a.status === "unknown"));
      if (open) throw new MailSendError("这封上次发的时候没有得到确认——先在 Gmail 的「已发送」里看一下，免得发两次");
      // the author's file is the truth now (they may have edited it)
      const text = await fs.readFile(d.file, "utf8").catch(() => null);
      if (text == null) throw new MailSendError("草稿文件不见了——请重新写一份");
      const edited = fileHashOf(text) !== d.fileHash;
      if (edited) deps.onDraftEdited?.(d.id); // PLAN_RELIABILITY §3.2: the author changed the draft file by hand
      const f = edited ? parseDraftFile(text) : { to: d.to, cc: d.cc, subject: d.subject, body: d.body };
      const known = await deps.records.known();
      const evidence: Record<string, Source> = { ...d.evidence };
      for (const a of [...f.to, ...f.cc]) {
        if (!EMAIL.test(a)) throw new MailSendError(`文件里的「${a.slice(0, 60)}」不是一个邮箱地址`);
        if (!evidence[a]) evidence[a] = "file"; // added by the author in the file: allowed, amber, counts as new
      }
      const to = [...new Set(f.to)], cc = [...new Set(f.cc.filter((a) => !f.to.includes(a)))];
      if (!to.length) throw new MailSendError("文件里没有收件人");
      if (to.length + cc.length > LIMITS.recipients) throw new MailSendError(`收件人最多 ${LIMITS.recipients} 个`);
      const subject = cleanSubject(f.subject);
      const body = cleanBody(f.body);
      const host = d.from.split("@")[1] ?? "localhost";
      const m: Outgoing = {
        from: d.from, to, cc, subject, body, date: now().toUTCString().replace("GMT", "+0000"), messageId: `<jv.${randomBytes(9).toString("hex")}@${host}>`,
        ...(d.reply?.messageId ? { inReplyTo: d.reply.messageId, references: [d.reply.references, d.reply.messageId].filter(Boolean).join(" ") } : {}),
      };
      const raw = buildRaw(m);
      if (!roundTrips(m, raw)) throw new MailSendError("邮件组装出来和草稿对不上——不能发");
      const shown = parseRaw(raw); // the card is rendered from the bytes that will go
      // 13.4 (B2): a draft written before a ledger repair may already have gone — look first (since the draft was written,
      // the FILE's body); found → it went, no card; not found → the card needs the author's tick (enforced on confirm)
      let fenceAck = "";
      if (l.fence && d.created < l.fence) {
        const api = deps.api();
        const pseudo = { id: "fence", draftId: d.id, at: d.created, to, cc, subject, bodyHash: bodyHash(body), newAddrs: [], status: "unknown" } as Attempt;
        const found = api ? await lookupSent(api, pseudo).catch(() => "") : "";
        if (found) {
          await deps.records.saveDraft({ ...d, status: "sent", sent: { at: now().toISOString(), gmailId: found } });
          await deps.records.addKnown([...to, ...cc]);
          throw new MailSendError("这封已经发出去了（在「已发送」里找到了）");
        }
        fenceAck = "我在已发送里看过，没发出";
      }
      const newAddrs = [...to, ...cc].filter((a) => !known.addrs[a]);
      const added = [...to, ...cc].filter((a) => evidence[a] === "file");
      const hint = privateHint(shown.body, session, d.reply ? [`mail:${d.reply.handle}`] : []);
      const warn = [
        ...(added.length ? [`文件里新增的收件人：${added.join(", ")}`] : []), ...(edited ? ["你在文件里改过这份草稿——下面是改过的样子"] : []),
        ...d.notes, ...hint, ...(deps.dry() ? ["演练模式：不会真的发出"] : []),
      ];
      const line = (xs: string[]) => xs.map((a) => `${a}${evidence[a] === "file" ? "（文件里新增）" : known.addrs[a] ? "" : "（第一次发给）"}`).join(", ");
      const fields = [
        { label: "发件人", value: shown.from }, { label: "收件人", value: line(shown.to) }, ...(shown.cc.length ? [{ label: "抄送", value: line(shown.cc) }] : []),
        { label: "主题", value: shown.subject }, ...(d.reply ? [{ label: "回复", value: `${d.reply.subject.slice(0, 80)} · ${d.reply.from}` }] : []),
        { label: "发出后", value: "点「发送」后有 10 秒可以撤回；之后就撤不回了" },
      ];
      return {
        payload: { draftId: d.id, raw, threadId: d.reply?.threadId ?? "", attemptId: "a_" + randomBytes(8).toString("hex"), to, cc, subject, bodyHash: bodyHash(body), fileHash: fileHashOf(text), newAddrs, messageId: m.messageId },
        preview: { title: "发送这封邮件", fields, body: shown.body, recipients: [...shown.to, ...shown.cc].map((a) => ({ address: a, known: !!known.addrs[a] })), ...(warn.length ? { warning: warn.join("；") } : {}), ...(fenceAck ? { ack: fenceAck } : {}) },
      };
    },
    async execute(p, { signal, session }) {
      const d = await deps.records.draft(p.draftId);
      const text = d ? await fs.readFile(d.file, "utf8").catch(() => null) : null;
      if (!d || text == null || fileHashOf(text) !== p.fileHash) { await settle(p.attemptId, "not_sent", { why: "draft changed" }); throw new MailSendError("草稿在卡片之后又改过了——没有发出，请重新点「发送」"); }
      if (d.status === "sent") { await settle(p.attemptId, "not_sent", { why: "already sent" }); throw new MailSendError("这封已经发出去了"); } // F12
      const finish = async (status: "sent" | "dry", gmailId: string) => {
        const a = await markSent(deps.records, p.attemptId, gmailId, now());
        if (a) deps.settled?.(session.id, a);
        return { status, gmailId, to: p.to, subject: p.subject };
      };
      if (deps.dry()) {
        await settle(p.attemptId, "sending");
        await deps.dryLog?.(JSON.stringify({ at: now().toISOString(), method: "POST", path: `${G}/messages/send`, threadId: p.threadId, raw: p.raw }));
        return finish("dry", "dry-run");
      }
      const api = deps.api();
      if (!api) { await settle(p.attemptId, "not_sent", { why: "not linked" }); throw new MailSendError("Gmail 没有连接——没有发出"); }
      // 1.2: where the mailbox stands BEFORE the POST — the lookup reads what was added since (not the lagging search).
      // This call also refreshes the token, so a token / network failure here is a definite "not sent".
      let historyId = "";
      try {
        const pr = await api.call("GET", `${G}/profile`, signal ? { signal } : {});
        historyId = pr.status === 200 ? String(pr.json?.historyId ?? "") : "";
      } catch {
        await settle(p.attemptId, "not_sent", { why: "unreachable before send" });
        throw Object.assign(new MailSendError("连不上 Gmail——没有发出"), { outcome: "failed" });
      }
      await settle(p.attemptId, "sending", { ...(historyId ? { historyId } : {}), ...(p.messageId ? { messageId: p.messageId } : {}), ...(p.threadId ? { threadId: p.threadId } : {}) }); // written BEFORE the POST (review #3)
      const ambiguous = async (why: string) => {
        const a = (await deps.records.ledger()).attempts[p.attemptId];
        const found = a ? await lookupSent(api, a) : "";
        if (found) return finish("sent", found);
        const u = await settle(p.attemptId, "unknown", { why });
        if (u) deps.settled?.(session.id, u);
        // 0.3: the outcome notice comes from this, once — 「不确定有没有发出」
        throw Object.assign(new MailSendError("没能确认有没有发出——请在 Gmail 的「已发送」里看一下，不要重发"), { outcome: "unknown" });
      };
      let r: Awaited<ReturnType<GoogleApi["call"]>>;
      try {
        r = await api.call("POST", `${G}/messages/send`, { body: { raw: b64url(p.raw), ...(p.threadId ? { threadId: p.threadId } : {}) }, ...(signal ? { signal } : {}) });
      } catch (e: any) {
        // nothing left this Mac (relink needed, connection refused, DNS) → definitely not sent; anything else may have gone
        if (e instanceof RelinkNeeded || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(e?.cause?.code)) {
          await settle(p.attemptId, "not_sent", { why: e instanceof RelinkNeeded ? "relink" : String(e.cause.code) });
          throw Object.assign(new MailSendError(e instanceof RelinkNeeded ? "Google 的授权失效了——没有发出" : "连不上 Gmail——没有发出"), { outcome: "failed" });
        }
        return ambiguous("timeout / dropped");
      }
      if (r.status === 200 && r.json?.id) return finish("sent", String(r.json.id));
      if (r.status >= 500 || r.status === 200) return ambiguous(`http ${r.status}`); // a 5xx may have been accepted
      await settle(p.attemptId, "not_sent", { why: `http ${r.status}` });
      if (r.status === 403) throw new MailSendError("Gmail 的发信权限没有勾选——没有发出。请重新连接 Google 并勾选「发送邮件」");
      throw new MailSendError(`Gmail 没有收下这封（${r.status}）——没有发出`);
    },
  };

  return { id: "gmail-send", label: "Gmail 发信", actions: [draft, send] };
}

/** PLAN_IMPROVE 1.2: mark an attempt sent (once) — the ledger, the draft, the known recipients. */
async function markSent(records: MailRecords, id: string, gmailId: string, at = new Date()): Promise<Attempt | null> {
  const a = await records.updateLedger((l): Attempt | null => {
    const x = l.attempts[id];
    if (!x) return null;
    if (x.status !== "sent") {
      Object.assign(x, { status: "sent", gmailId });
      const day = (l.days[localDay(new Date(x.at))] ??= { sent: 0, newAddrs: [] });
      day.sent++;
      for (const n of x.newAddrs) if (!day.newAddrs.includes(n)) day.newAddrs.push(n);
    }
    return { ...x };
  });
  if (!a) return null;
  const d = await records.draft(a.draftId);
  if (d && d.status !== "sent") await records.saveDraft({ ...d, status: "sent", sent: { at: at.toISOString(), gmailId } });
  await records.addKnown([...a.to, ...a.cc]);
  return a;
}
const hdr = (msg: any, name: string) => String((msg?.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value ?? "").trim();
/** PLAN_IMPROVE 1.2: did this attempt's mail land? The candidates come from the mailbox history since the POST (+ the
 * reply thread) — consistent, unlike the search index (F13's lag); each is matched by To + Cc + subject + body (the WP1a
 * real send showed Gmail REPLACES our Message-ID, so it can't be the key; it still counts if Gmail ever keeps it). The
 * search is only a fallback. Returns the Gmail id, or "" (not found — after an ambiguous error that is NOT proof). */
export async function lookupSent(api: GoogleApi, a: Attempt): Promise<string> {
  if (a.historyId || a.threadId) {
    const ids = new Set<string>();
    if (a.historyId) {
      const r = await api.call("GET", `${G}/history`, { query: { startHistoryId: a.historyId, historyTypes: "messageAdded", labelId: "SENT" } }).catch(() => null);
      if (r?.status === 200) for (const h of r.json?.history ?? []) for (const m of h?.messagesAdded ?? []) if (m?.message?.id) ids.add(String(m.message.id));
    }
    if (a.threadId) {
      const t = await api.call("GET", `${G}/threads/${encodeURIComponent(a.threadId)}`, { query: { format: "metadata", metadataHeaders: "Message-ID" } }).catch(() => null);
      if (t?.status === 200) for (const m of t.json?.messages ?? []) if (m?.id) ids.add(String(m.id));
    }
    for (const id of ids) {
      const g = await api.call("GET", `${G}/messages/${encodeURIComponent(id)}`, { query: { format: "full" } }).catch(() => null);
      if (g?.status === 200 && ((a.messageId && hdr(g.json, "Message-ID") === a.messageId) || sameMail(g.json, a))) return id;
    }
  }
  return findSent(api, a).catch(() => "");
}
/** The attempts the author still has to resolve (the page shows 「再查一次」 / 「我看过了，没发出」 for each). */
export async function unknownAttempts(records: MailRecords): Promise<{ id: string; draftId: string; subject: string; at: string }[]> {
  return Object.values((await records.ledger()).attempts).filter((a) => a.status === "unknown").map((a) => ({ id: a.id, draftId: a.draftId, subject: a.subject, at: a.at }));
}
/** 「再查一次」: look again (no send). */
export async function recheckAttempt(records: MailRecords, api: GoogleApi | null, id: string): Promise<"sent" | "unknown" | "none"> {
  const a = (await records.ledger()).attempts[id];
  if (!a) return "none";
  if (a.status === "sent") return "sent";
  if (a.status !== "unknown" || !api) return "unknown";
  const found = await lookupSent(api, a);
  if (!found) return "unknown";
  await markSent(records, id, found);
  return "sent";
}
/** 「我看过了，没发出」: looks once more first (found → it went, say so); otherwise the author's word — logged as theirs. */
export async function resolveNotSent(records: MailRecords, api: GoogleApi | null, id: string): Promise<"sent" | "not_sent" | "none"> {
  const a = (await records.ledger()).attempts[id];
  if (!a) return "none";
  if (a.status === "sent") return "sent";
  if (api && a.status === "unknown") {
    const found = await lookupSent(api, a);
    if (found) { await markSent(records, id, found); return "sent"; }
  }
  await records.updateLedger((l) => { const x = l.attempts[id]; if (x && x.status === "unknown") Object.assign(x, { status: "not_sent", why: "the author checked Sent", by: "author" }); });
  return "not_sent";
}

/** The same mail as the attempt: To (and Cc when we had one), subject, and the text body's hash. */
function sameMail(msg: any, a: Pick<Attempt, "to" | "subject" | "bodyHash"> & { cc?: string[] }): boolean {
  const hs = msg?.payload?.headers ?? [];
  const h = (n: string) => String(hs.find((x: any) => String(x.name).toLowerCase() === n.toLowerCase())?.value ?? "");
  const to = (h("To").match(EMAIL_IN_TEXT) ?? []).map((x) => x.toLowerCase()).sort().join(",");
  if (to !== [...a.to].sort().join(",")) return false;
  if (a.cc?.length && (h("Cc").match(EMAIL_IN_TEXT) ?? []).map((x) => x.toLowerCase()).sort().join(",") !== [...a.cc].sort().join(",")) return false;
  const subj = parseRaw(`Subject: ${h("Subject")}\r\n\r\n`).subject;
  if (subj !== a.subject && h("Subject") !== a.subject) return false;
  const part = [msg.payload, ...(msg.payload?.parts ?? [])].find((x: any) => x?.mimeType === "text/plain" && x?.body?.data);
  const text = part ? Buffer.from(String(part.body.data).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "";
  return bodyHash(text) === a.bodyHash;
}

/** After a timeout / restart: is there a mail in Sent since the attempt with the same To + Subject + body? (review #3)
 * → its Gmail id; "" = looked, not there; throws = couldn't look. */
export async function findSent(api: GoogleApi, a: Pick<Attempt, "to" | "subject" | "bodyHash"> & { at?: string; cc?: string[] }, since = a.at ? Date.parse(a.at) : Date.now() - 600_000): Promise<string> {
  const after = Math.floor((since - 120_000) / 1000);
  const r = await api.call("GET", `${G}/messages`, { query: { q: `in:sent after:${after}`, maxResults: "10" } });
  if (r.status !== 200) throw new Error(`sent lookup ${r.status}`);
  for (const m of r.json?.messages ?? []) {
    const g = await api.call("GET", `${G}/messages/${encodeURIComponent(m.id)}`, { query: { format: "full" } });
    if (g.status !== 200) continue;
    if (sameMail(g.json, a)) return String(m.id);
  }
  return "";
}

/** On start-up (review #6): a send held when the assistant stopped never went; one mid-POST is looked up in Sent. */
export async function recoverSends(records: MailRecords, api: GoogleApi | null): Promise<string[]> {
  const out: string[] = [];
  // the lookups run OUTSIDE the ledger lock; each change is its own transaction (PLAN_IMPROVE 1.1 / 1.2)
  const open = Object.values((await records.ledger()).attempts).filter((a) => a.status === "held" || a.status === "sending");
  for (const a of open) {
    if (a.status === "held") {
      await records.updateLedger((l) => { const x = l.attempts[a.id]; if (x?.status === "held") Object.assign(x, { status: "not_sent", why: "restart" }); });
      out.push(`「${a.subject}」没有发出（助理在 10 秒等待时重启了）`);
      continue;
    }
    const found = api ? await lookupSent(api, a) : "";
    if (found) { await markSent(records, a.id, found); out.push(`「${a.subject}」已经发出了（在「已发送」里找到了）`); }
    else {
      await records.updateLedger((l) => { const x = l.attempts[a.id]; if (x?.status === "sending") Object.assign(x, { status: "unknown", why: "restart mid-send" }); });
      out.push(`「${a.subject}」不确定有没有发出——请在 Gmail 的「已发送」里看一下，不要重发`);
    }
  }
  return out;
}

/** Known recipients seeded from the author's own Sent (12 months; only the author writes there — review #16). */
export async function seedKnown(api: GoogleApi, records: MailRecords, cap = 200): Promise<number> {
  const k = await records.known();
  if (k.seededAt) return 0;
  const ids: string[] = [];
  let page = "";
  while (ids.length < cap) {
    const r = await api.call("GET", `${G}/messages`, { query: { q: "in:sent newer_than:365d", maxResults: "100", ...(page ? { pageToken: page } : {}) } });
    if (r.status !== 200) throw new Error(`sent list ${r.status}`);
    ids.push(...(r.json?.messages ?? []).map((m: any) => String(m.id)));
    page = r.json?.nextPageToken ?? "";
    if (!page) break;
  }
  const addrs = new Set<string>();
  for (const id of ids.slice(0, cap)) {
    const r = await api.call("GET", `${G}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=To&metadataHeaders=Cc`); // a REPEATED parameter (mail.ts)
    if (r.status !== 200) continue;
    for (const h of r.json?.payload?.headers ?? []) if (/^(to|cc)$/i.test(h.name)) for (const a of String(h.value).toLowerCase().match(EMAIL_IN_TEXT) ?? []) addrs.add(a);
  }
  await records.addKnown([...addrs], new Date().toISOString());
  return addrs.size;
}
export type { Addr };
