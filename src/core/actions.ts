import { promises as fs, existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import type { InboxNote } from "./inbox";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { redactText } from "./redaction";
import { StoreBroken, StoreUnreadable, readStore, updateStore, writeJsonAtomic, type StoreOpts } from "./jsonFile";

// M5-P0 — THE SAFETY BASE FOR ACTIONS (PLAN_M5_P0.md, approved 2026-10-29).
// Five guarantees live HERE, in code, not in the prompt:
//   1. an action's risk tier is fixed at registration (server code may only RAISE it per payload);
//   2. R1/R2 wait for the author's click on a card showing exactly what will run, and run exactly
//      that (stored canonical bytes, re-hashed, deep-frozen; the confirm request never carries it);
//   3. a tainted session (it read untrusted content) needs a click for every R1/R2;
//   4. every event is in an append-only, hash-chained log;
//   5. one Stop aborts everything in flight and expires every pending card.
// Trust boundary (stated, review M1): "only a click counts" holds while no attacker script runs in
// our origin — the hash proves the content matches the card, not that a human clicked.

export type Tier = "R0" | "R1" | "R2";
const RANK: Record<Tier, number> = { R0: 0, R1: 1, R2: 2 };

export interface Preview {
  title: string;
  fields: { label: string; value: string }[];
  body?: string;
  recipients?: { address: string; known: boolean }[];
  when?: { iso: string; zone: string }; // absolute time + IANA zone (P-C)
  warning?: string;
  /** the card's corner label when the tier's default (R2 = 「对外 · 不可撤销」) would be wrong for this action */
  badge?: string;
  /** a checkbox the author must tick before 确认 (e.g. "I read the red files") — sent as choice "ack" */
  ack?: string;
  /** the confirm button's words when 「确认执行」 would be wrong (a relay card: 「开始」 — docs/gohan/19 re-review S3-2) */
  okLabel?: string;
}

/** PLAN_IMPROVE 0.3 — the states a card / execution can reach that the model must hear about. */
export type OutcomeState = "pending_only" | "held" | "executed" | "failed" | "unknown" | "undone" | "undo_failed" | "rejected" | "withdrawn" | "expired";

export interface ActionCtx {
  session: SessionState;
  signal: AbortSignal;
  /** The author's choice made WITH the click (e.g. permission once/always) — never from the model. */
  choice?: string;
}

export interface ActionSpec<I = any, P = any, R = any> {
  name: string;
  tier: Tier;
  description: string;
  inputSchema: Record<string, unknown>;
  untrustedOutput?: boolean;
  /** false: sent without `strict` (the API allows 20 strict tools per request); prepare() must validate the input. */
  strict?: boolean;
  /** Server code may raise (never lower) the tier for a given payload (e.g. attendees → R2). */
  tierFor?(payload: P): Tier;
  /** May call a model (e.g. doc_save_conversation) — `signal` aborts it on Esc / Stop. */
  prepare(input: I, ctx: { session: SessionState; signal?: AbortSignal; utterance?: string }): Promise<{ payload: P; preview: Preview }>;
  execute(payload: P, ctx: ActionCtx): Promise<R>;
  undo?(result: R, ctx: { session: SessionState }): Promise<void>;
  /** A confirmed R2 that waits `ms` before it runs (mail: 10 s to 撤回 — PLAN_EMAIL review #6). `begin` may refuse
   * (limits, one at a time); `cancel` is told when 撤回 / Stop / a restart ended it unsent. */
  hold?: { ms: number; begin(payload: P): Promise<void>; cancel(payload: P, why: string): Promise<void> };
  /** PLAN_RELIABILITY §3.3: what this execution wrote, when a redo of the same thing means "the first one was wrong"
   * (a saved doc → `doc:<id>`, a draft → `draft:<id>`). Logged only as an HMAC. */
  target?(payload: P, result: R): string | undefined;
  /** PLAN_IMPROVE 0.3: outcome states this action already tells the model about itself (search confirm, draft saved) —
   * the generic notice is skipped for them. */
  notifies?: OutcomeState[];
  /** Whether THIS execution can be undone (default: the action has `undo`) — an invitation that went out can't. */
  undoable?(payload: P, result: R): boolean;
  /** An id the outcome notice may carry (ids only, never text) — e.g. a draft id, so 「发吧」 can bring the card back. */
  outcomeRef?(payload: P): string | undefined;
}

export interface Connector {
  id: string;
  label: string;
  actions: ActionSpec[];
}

export class Registry {
  private byName = new Map<string, { connector: Connector; spec: ActionSpec }>();
  /** readOnly (PLAN_IMPROVE 0.1 timing runs on live accounts, data copies only): only R0 actions exist — no write
   * tool reaches the model, and nothing can be confirmed or executed. */
  constructor(private o: { readOnly?: boolean } = {}) {}
  register(c: Connector) {
    for (const a of c.actions) {
      if (this.o.readOnly && a.tier !== "R0") continue;
      if (!["R0", "R1", "R2"].includes(a.tier)) throw new Error(`${a.name}: bad tier`);
      if (a.tier === "R1" && !a.undo) throw new Error(`${a.name}: an R1 action must be undoable`);
      if (a.hold && (a.tier !== "R2" || !(a.hold.ms > 0))) throw new Error(`${a.name}: only an R2 action can be held`);
      if (this.byName.has(a.name)) throw new Error(`${a.name}: duplicate action`);
      this.byName.set(a.name, { connector: c, spec: Object.freeze({ ...a }) as ActionSpec });
    }
  }
  get(name: string) {
    return this.byName.get(name) ?? null;
  }
  tools() {
    return [...this.byName.values()].map(({ spec }) => ({ name: spec.name, description: spec.description, ...(spec.strict === false ? {} : { strict: true }), input_schema: spec.inputSchema }));
  }
}

/** Effective tier: declared, raised (never lowered) by server code for this payload. */
export function effectiveTier(spec: ActionSpec, payload: unknown): Tier {
  const t = spec.tierFor ? spec.tierFor(payload) : spec.tier;
  return RANK[t] > RANK[spec.tier] ? t : spec.tier;
}

// ---- sessions (server-issued; taint + once-grants live with the history) ----
export interface SessionState {
  id: string;
  tainted: boolean;
  taintReasons: string[];
  readPrivate: boolean; // read the wiki / a project (P-S1's search-query check needs it)
  /** P-S1: this session's searches (structured results only) — D2 and map/booking links read from here. */
  searchLog?: { at: string; query: string; sources: { id: string; url: string; title: string; page_age: string | null; quotes: string[] }[] }[];
  /** Notices for the model's NEXT turn (a finished task, a mail outcome, a confirmed search) — `src/core/inbox.ts`. */
  inbox?: InboxNote[];
  utterance: string; // the author's current words (P-S1/P-S2 checks)
  /** docs/gohan/19 re-review S3-2: the relay card put up in the LAST turn — a spoken 「开始」 in the next turn starts it */
  relayCard?: { id: string; hash: string };
  onceGrants: Set<string>;
  createdAt: number;
  lastAt: number;
}

export class Sessions {
  private map = new Map<string, SessionState>();
  constructor(private readonly ttlMs = 6 * 3600_000, private readonly cap = 20) {}
  /** Unknown/expired id → a FRESH session (fail closed: no grants, no history). */
  get(id: string | undefined, now = Date.now()): SessionState {
    const s = id ? this.map.get(id) : undefined;
    if (s && now - s.lastAt < this.ttlMs) {
      s.lastAt = now;
      return s;
    }
    if (s) this.map.delete(s.id);
    const fresh: SessionState = { id: "s_" + randomBytes(12).toString("hex"), tainted: false, taintReasons: [], readPrivate: false, utterance: "", onceGrants: new Set(), createdAt: now, lastAt: now };
    this.map.set(fresh.id, fresh);
    while (this.map.size > this.cap) this.map.delete([...this.map.values()].sort((a, b) => a.lastAt - b.lastAt)[0]!.id);
    return fresh;
  }
  peek(id: string) {
    return this.map.get(id) ?? null;
  }
  ids() {
    return [...this.map.keys()];
  }
}

export function taint(s: SessionState, reason: string) {
  s.tainted = true;
  if (!s.taintReasons.includes(reason)) s.taintReasons.push(reason);
}

// ---- policy (pure; PLAN_M5_P0 §2.2 table) ----
export type Decision = "run" | "card";
export function policy(tier: Tier, s: Pick<SessionState, "tainted">, alwaysAllowed: boolean): Decision {
  if (tier === "R0") return "run";
  if (tier === "R2") return "card";
  return !s.tainted && alwaysAllowed ? "run" : "card";
}

// ---- canonical JSON (RFC 8785-style: JSON-native types only, sorted keys, NFC strings) ----
const BIDI_OR_INVISIBLE = /[‪-‮⁦-⁩​-‏⁠﻿\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
export function canonical(v: unknown): string {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Object.is(v, -0)) throw new Error("canonical: non-finite or -0 number");
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) throw new Error("canonical: lone surrogate");
    return JSON.stringify(v.normalize("NFC"));
  }
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error("canonical: only plain objects");
    const keys = Object.keys(v as object).sort();
    return "{" + keys.filter((k) => (v as any)[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical((v as any)[k])).join(",") + "}";
  }
  throw new Error(`canonical: unsupported type ${typeof v}`);
}
/** Hidden direction/zero-width/control characters made visible (or the caller rejects). */
export function revealInvisible(s: string): string {
  return s.replace(new RegExp(BIDI_OR_INVISIBLE.source, "g"), (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

// ---- pending actions ----
export type PendingStatus = "pending" | "held" | "executing" | "done" | "failed" | "rejected" | "expired" | "aborted" | "cancelled";
export interface PendingAction {
  id: string;
  sessionId: string;
  connector: string;
  action: string;
  tier: Tier;
  bytes: string; // canonical {v, connector, action, tier, sessionId, payload, preview}
  hash: string;
  preview: Preview;
  createdAt: number;
  expiresAt: number;
  status: PendingStatus;
  /** held: runs at this time unless 撤回 */
  holdUntil?: number;
  /** a held action's end, for the page (a reload / the countdown's last tick) */
  outcome?: string;
}
export interface PendingView {
  id: string;
  hash: string;
  action: string;
  tier: Tier;
  preview: Preview;
  tainted: boolean;
  /** what the session read, in the author's words (the card's warning names it) */
  taintFrom: string[];
  expiresAt: number;
}

/** A taint reason → what the card says was read. */
export function taintLabel(reason: string): string {
  if (reason.startsWith("mail:")) return "邮件";
  if (reason.startsWith("calendar:")) return "日历";
  if (reason.startsWith("agent result:")) return "项目记录";
  if (reason === "web search") return "网页搜索结果";
  if (reason.startsWith("web page")) return "网页";
  if (reason.startsWith("notion:")) return "Notion 页面";
  if (reason.startsWith("gdocs:")) return "Google 文档";
  if (reason.startsWith("wiki text")) return "维基笔记里转写的内容";
  if (reason.startsWith("document:")) return "外来文档";
  return "外部内容";
}

/** PLAN_IMPROVE 0.6(b) — a Google service isn't linked (or its box wasn't ticked). Thrown by prepare / execute; the tool
 * loop maps it to the existing relink show, the page to 「日历还没连上 · 去连接」. `detail` (codes, commands) stays folded. */
export type LinkService = "calendar" | "mail" | "drive";
const LINK_CAUSE: Record<LinkService, string> = { calendar: "日历还没连上", mail: "Gmail 还没连上", drive: "云端硬盘还没连上" };
export class NotLinked extends Error {
  constructor(readonly service: LinkService, readonly detail = "") {
    super(LINK_CAUSE[service]);
    this.name = "NotLinked";
  }
}
/** What the page gets for a failed click / turn: a plain cause, at most one action, details apart. */
export function errorBody(e: unknown): { error: string; action?: string; relink?: LinkService; detail?: string } {
  if (e instanceof NotLinked) return { error: e.message, action: "去连接", relink: e.service, ...(e.detail ? { detail: e.detail } : {}) };
  return { error: String((e as any)?.message ?? e) };
}

export class ConfirmError extends Error {
  constructor(readonly status: number, msg: string) {
    super(msg);
  }
}

export const MAX_PENDING_PER_SESSION = 3;

export class PendingActions {
  private items = new Map<string, PendingAction>();
  constructor(private readonly ttlMs = 10 * 60_000) {}

  create(session: SessionState, connector: string, action: string, tier: Tier, payload: unknown, preview: Preview, now = Date.now()): PendingAction {
    const safePreview: Preview = JSON.parse(JSON.stringify(preview, (_k, v) => (typeof v === "string" ? revealInvisible(v.normalize("NFC")) : v)));
    const bytes = canonical({ v: 1, connector, action, tier, sessionId: session.id, payload, preview: safePreview });
    const hash = sha256(bytes);
    const live = this.forSession(session.id, now);
    const dup = live.find((p) => p.hash === hash);
    if (dup) return dup; // identical card already waiting — no pile of duplicates
    if (live.length >= MAX_PENDING_PER_SESSION) throw new ConfirmError(429, `too many pending actions (max ${MAX_PENDING_PER_SESSION})`);
    const p: PendingAction = { id: randomBytes(16).toString("hex"), sessionId: session.id, connector, action, tier, bytes, hash, preview: safePreview, createdAt: now, expiresAt: now + this.ttlMs, status: "pending" };
    this.items.set(p.id, p);
    return p;
  }

  /** cards that timed out (found lazily) and that nobody has reported yet — ActionService drains it (0.3) */
  private timedOut: PendingAction[] = [];
  takeTimedOut(): PendingAction[] {
    const out = this.timedOut;
    this.timedOut = [];
    return out;
  }
  private expireOld(now: number) {
    for (const p of this.items.values()) if (p.status === "pending" && p.expiresAt < now) { p.status = "expired"; this.timedOut.push(p); }
  }

  forSession(sessionId: string, now = Date.now()): PendingAction[] {
    this.expireOld(now);
    return [...this.items.values()].filter((p) => p.sessionId === sessionId && p.status === "pending");
  }

  view(p: PendingAction, s: SessionState): PendingView {
    return { id: p.id, hash: p.hash, action: p.action, tier: p.tier, preview: p.preview, tainted: s.tainted, taintFrom: [...new Set(s.taintReasons.map(taintLabel))], expiresAt: p.expiresAt };
  }

  /** Compare-and-set pending → executing, synchronously (no await before it): a double confirm,
   * or confirm + Stop, executes at most once. Returns the deep-frozen stored payload. */
  claim(id: string, hash: string, sessionId: string, now = Date.now()): { p: PendingAction; payload: unknown } {
    const p = this.items.get(String(id));
    if (!p) throw new ConfirmError(403, "no such action");
    if (p.sessionId !== sessionId) throw new ConfirmError(403, "action belongs to another session");
    if (p.status === "pending" && p.expiresAt < now) this.expireOld(now);
    if (p.status === "expired" || p.status === "aborted") throw new ConfirmError(410, `action ${p.status}`);
    if (p.status !== "pending") throw new ConfirmError(403, `action already ${p.status}`);
    if (hash !== p.hash || sha256(p.bytes) !== p.hash) throw new ConfirmError(409, "content differs from the card");
    p.status = "executing";
    return { p, payload: deepFreeze(JSON.parse(p.bytes).payload) };
  }

  reject(id: string, sessionId: string): PendingAction {
    const p = this.items.get(String(id));
    if (!p || p.sessionId !== sessionId || p.status !== "pending") throw new ConfirmError(403, "no such pending action");
    p.status = "rejected";
    return p;
  }

  /** The held ones (and those that ended in the last 5 minutes) of a session — the page's countdown / its result. */
  heldFor(sessionId: string, now = Date.now()): PendingAction[] {
    return [...this.items.values()].filter((p) => p.sessionId === sessionId && p.holdUntil != null && (p.status === "held" || p.status === "executing" || now - p.holdUntil < 5 * 60_000));
  }
  get(id: string) { return this.items.get(String(id)); }

  finish(p: PendingAction, status: "done" | "failed" | "aborted" | "cancelled" | "held" | "expired") {
    p.status = status;
  }

  /** Stop: every pending card (all sessions) becomes expired — nothing runs afterwards. */
  expireAll(): PendingAction[] {
    const out: PendingAction[] = [];
    for (const p of this.items.values())
      if (p.status === "pending") {
        p.status = "expired";
        out.push(p);
      }
    return out;
  }
}

// ---- abort registry (Stop) ----
export class InFlight {
  private ctrls = new Map<AbortController, string>(); // controller → session id
  start(sessionId = "-"): AbortController {
    const c = new AbortController();
    this.ctrls.set(c, sessionId);
    return c;
  }
  end(c: AbortController) {
    this.ctrls.delete(c);
  }
  abortAll(): number {
    const n = this.ctrls.size;
    for (const c of this.ctrls.keys()) c.abort(new Error("stopped by the author"));
    this.ctrls.clear();
    return n;
  }
  abortSession(sessionId: string): number {
    let n = 0;
    for (const [c, sid] of this.ctrls)
      if (sid === sessionId) {
        c.abort(new Error("interrupted by the author"));
        this.ctrls.delete(c);
        n++;
      }
    return n;
  }
  get size() {
    return this.ctrls.size;
  }
}

// ---- the action log: append-only, hash-chained, single writer ----
export type LogEvent = "proposed" | "confirmed" | "held" | "cancelled" | "rejected" | "expired" | "executed" | "failed" | "undone" | "undo_failed" | "auto" | "aborted" | "stopped" | "edited" | "repaired";
export interface LogEntry {
  seq: number;
  at: string;
  sessionId: string;
  connector: string;
  action: string;
  tier: Tier | "-";
  payloadMac: string; // HMAC(per-install key, canonical bytes) — brute-forcing short payloads is useless
  event: LogEvent;
  by: "click" | "policy" | "system" | "author" | "voice"; // voice: the author said 「开始」 to a relay card (docs/gohan/19 re-review S3-2)
  detail?: string;
  /** PLAN_RELIABILITY §3.2: HMAC of the execution id (executed / undone / undo_failed) — never the id itself */
  execRef?: string;
  /** HMAC of what an execution wrote (§3.3), or of what the author edited by hand (`edited`) */
  target?: string;
  prev: string;
  hash: string;
}

/** What the chain protects (stated, review): partial edits, deletions, reordering, corruption and
 * truncation (head anchor). NOT a same-user program rewriting the whole file and the anchor. */
export class ActionLog {
  private queue: Promise<void> = Promise.resolve();
  /** PLAN_IMPROVE 1.1: checked against the log before the first append (lazy — a throw in the constructor 500'd everything) */
  private head: { seq: number; hash: string } | null = null;
  private key: Buffer;
  constructor(private readonly dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyFile = path.join(dir, ".key");
    if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    this.key = Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex");
  }
  private file() {
    return path.join(this.dir, "log.jsonl");
  }
  private headFile() {
    return path.join(this.dir, "head.json");
  }
  /** The anchor, reconciled with the log's last complete line (PLAN_IMPROVE 1.1 — never a silent fork to "genesis"):
   * - a torn last line (crash mid-append) is moved to `log.jsonl.torn`, the log cut back to its last good line;
   * - the last line is the head's direct successor (crash between append and head write) → adopted;
   * - no head yet and an empty log → genesis; no head but a log → its last line;
   * - a corrupt head, or one that matches nothing → broken: every append refuses until the author repairs it (WP1b). */
  private async loadHead(): Promise<{ seq: number; hash: string }> {
    if (existsSync(this.headFile() + ".broken")) throw new StoreBroken("操作记录", "marker");
    let raw = "";
    try { raw = await fs.readFile(this.file(), "utf8"); } catch (e: any) { if (e?.code !== "ENOENT") throw new StoreUnreadable("操作记录", String(e?.code ?? "read error")); }
    let lines = raw.split("\n");
    if (lines.length && lines[lines.length - 1] !== "") {
      // the last line has no newline: a torn append
      const torn = lines.pop()!;
      await fs.appendFile(this.file() + ".torn", torn + "\n", { mode: 0o600 });
      await fs.writeFile(this.file(), lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 });
    }
    lines = lines.filter(Boolean);
    let last: LogEntry | null = null, prev: LogEntry | null = null;
    try {
      if (lines.length) last = JSON.parse(lines[lines.length - 1]!);
      if (lines.length > 1) prev = JSON.parse(lines[lines.length - 2]!);
    } catch { await this.markHead("parse"); throw new StoreBroken("操作记录", "parse"); }
    let head: { seq: number; hash: string } | null = null;
    try {
      const h = JSON.parse(await fs.readFile(this.headFile(), "utf8"));
      if (typeof h?.seq !== "number" || typeof h?.hash !== "string") { await this.markHead("schema"); throw new StoreBroken("操作记录", "schema"); }
      head = h;
    } catch (e: any) {
      if (e instanceof StoreBroken) throw e;
      if (e?.code !== "ENOENT") { if (e instanceof SyntaxError) { await this.markHead("parse"); throw new StoreBroken("操作记录", "parse"); } throw new StoreUnreadable("操作记录", String(e?.code ?? "read error")); }
    }
    if (!head) return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: "genesis" };
    if (!last) { if (head.seq === 0) return head; await this.markHead("schema"); throw new StoreBroken("操作记录", "schema"); }
    if (last.seq === head.seq && last.hash === head.hash) return head;
    if (last.seq === head.seq + 1 && last.prev === head.hash && (!prev || (prev.seq === head.seq && prev.hash === head.hash))) {
      const h = { seq: last.seq, hash: last.hash };
      await writeJsonAtomic(this.headFile(), h, 0o600);
      return h;
    }
    await this.markHead("schema");
    throw new StoreBroken("操作记录", "schema");
  }
  private async markHead(why: "parse" | "schema") {
    await fs.writeFile(this.headFile() + ".broken", JSON.stringify({ at: new Date().toISOString(), why }), { mode: 0o600 }).catch(() => {});
  }
  mac(bytes: string) {
    return createHmac("sha256", this.key).update(bytes).digest("hex").slice(0, 32);
  }
  append(e: Omit<LogEntry, "seq" | "at" | "prev" | "hash" | "payloadMac"> & { bytes?: string }): Promise<LogEntry> {
    let out!: LogEntry;
    const run = this.queue.then(async () => {
      const head = (this.head ??= await this.loadHead());
      const { bytes, ...rest } = e;
      const body = { ...rest, ...(rest.detail ? { detail: redactText(rest.detail).redacted.slice(0, 300) } : {}), seq: head.seq + 1, at: new Date().toISOString(), payloadMac: bytes ? this.mac(bytes) : "-", prev: head.hash };
      const hash = sha256(body.prev + canonical(body));
      out = { ...body, hash } as LogEntry;
      await fs.appendFile(this.file(), JSON.stringify(out) + "\n", { mode: 0o600 });
      this.head = { seq: out.seq, hash };
      await writeJsonAtomic(this.headFile(), this.head, 0o600);
    });
    this.queue = run.catch(() => {}); // a refused append doesn't wedge the queue
    return run.then(() => out);
  }
  /** Verify the chain + the head anchor. A torn LAST line (crash mid-append) is reported, not fatal. */
  static async verify(dir: string): Promise<{ ok: boolean; entries: number; problems: string[] }> {
    const problems: string[] = [];
    let raw = "";
    try {
      raw = await fs.readFile(path.join(dir, "log.jsonl"), "utf8");
    } catch {
      return { ok: true, entries: 0, problems };
    }
    const lines = raw.split("\n").filter(Boolean);
    let prev = "genesis";
    let seq = 0;
    lines.forEach((l, i) => {
      let e: LogEntry;
      try {
        e = JSON.parse(l);
      } catch {
        problems.push(i === lines.length - 1 ? `torn last line ${i + 1}` : `unparseable line ${i + 1}`);
        return;
      }
      const { hash, ...body } = e;
      if (e.prev !== prev) problems.push(`line ${i + 1}: chain broken (prev mismatch)`);
      if (e.seq !== seq + 1) problems.push(`line ${i + 1}: seq ${e.seq} after ${seq}`);
      if (sha256(body.prev + canonical(body)) !== hash) problems.push(`line ${i + 1}: entry edited`);
      prev = hash;
      seq = e.seq;
    });
    try {
      const head = JSON.parse(await fs.readFile(path.join(dir, "head.json"), "utf8"));
      if (head.seq !== seq || head.hash !== prev) problems.push(`head anchor ${head.seq} ≠ last entry ${seq} (truncated or rewritten)`);
    } catch {
      if (lines.length) problems.push("head anchor missing");
    }
    return { ok: problems.length === 0, entries: lines.length, problems };
  }
}

// ---- "以后这类不用问" (R1 only; its own file; ignored server-side for R2 and tainted sessions) ----
export const ALWAYS: StoreOpts<Record<string, string>> = { name: "「以后这类不用问」", mode: 0o600, fallback: () => ({}),
  guard: (x): x is Record<string, string> => !!x && typeof x === "object" && !Array.isArray(x) && Object.values(x).every((v) => typeof v === "string") };
export class AlwaysAllow {
  constructor(private readonly file: string) {}
  /** PLAN_IMPROVE 1.1: strict — a broken file is never read as empty and overwritten */
  all(): Promise<Record<string, string>> {
    return readStore(this.file, ALWAYS);
  }
  /** fail-closed: a broken / unreadable file means nothing is always-allowed — every R1 becomes a card, nothing refused */
  async has(action: string) {
    return !!(await this.all().catch(() => ({} as Record<string, string>)))[action];
  }
  async set(action: string, on: boolean) {
    await updateStore(this.file, ALWAYS, (all) => {
      if (on) all[action] = new Date().toISOString();
      else delete all[action];
      return all;
    });
    try {
      chmodSync(this.file, 0o600);
    } catch {}
  }
}
