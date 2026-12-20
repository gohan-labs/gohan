import { randomBytes } from "node:crypto";
import {
  ActionLog, AlwaysAllow, ConfirmError, InFlight, PendingActions, Registry, Sessions, canonical, effectiveTier, policy,
  type ActionSpec, type OutcomeState, type PendingAction, type PendingView, type SessionState,
} from "./actions";

/** PLAN_IMPROVE §11 0.3 — one outcome of a card / execution, from a real state transition. Ids and enums only. */
export interface Outcome {
  sessionId: string;
  /** short card id (`c` + 6 hex) — also in the card's tool result, so two cards of one action are told apart */
  cardId: string;
  action: string;
  state: OutcomeState;
  undoable: boolean;
  /** a held action (a send with a countdown) */
  held?: boolean;
  /** an id from the action (e.g. a draft id) — never text */
  ref?: string;
}
export const cardIdOf = (id: string) => "c" + String(id).replace(/^x_/, "").slice(0, 6);
const NAME = /^[a-z_]{1,40}$/;
const REF = /^[A-Za-z0-9_-]{1,40}$/;
/** The fixed text the model hears (no preview, subject or error text — those are outside / model text). */
export function outcomeText(o: Outcome): string {
  const head = `[card ${o.cardId} · ${NAME.test(o.action) ? o.action : "action"}]`;
  const ref = o.ref && REF.test(o.ref) ? o.ref : "";
  const again = ref ? ` (draft ${ref} is kept — if the author asks to send it again, call mail_send with draft "${ref}"; that only brings the card back)` : "";
  switch (o.state) {
    case "pending_only": return `${head} The author clicked 确认, but this conversation had read outside content, so it was NOT saved as the author's fact — it waits in 我的维基 · 等你回复 for the author to confirm there. Don't say it was remembered.`;
    case "held": return `${head} The author clicked 发送 — a 10-second countdown is running and it can still be called back with 撤回. Not sent yet.`;
    case "executed": return o.held ? `${head} The countdown ended — it was SENT. It can't be called back.` : `${head} The author clicked 确认 — it was done.${o.undoable ? " The author can still undo it on screen (撤销)." : " It can't be undone."}`;
    case "failed": return `${head} It did NOT happen (it failed${o.held ? " — not sent" : ""}). Don't say it was done.${again}`;
    case "unknown": return o.held ? `${head} 不确定有没有发出，先别重发 — tell the author to look in Gmail's 「已发送」; never send it again on your own.` : `${head} 不确定有没有做成，先别重做 — tell the author to check; never redo it on your own.`;
    case "undone": return `${head} The author clicked 撤销 — it was taken back.`;
    case "undo_failed": return `${head} The author clicked 撤销, but it could NOT be taken back (没有撤销成功 — it stays as it was).`;
    case "rejected": return `${head} The author dismissed the card — nothing was done.`;
    case "withdrawn": return `${head} The author clicked 撤回 during the countdown — NOT sent.${again}`;
    case "expired": return `${head} The card ended without a click (停止, or it timed out) — nothing was done.${again}`;
  }
}

// M5-P0 — the one place an action can run (PLAN_M5_P0.md). The assistant proposes; the author's click
// (or, for R1 in a clean session, their standing "以后这类不用问") decides; this service executes the
// STORED payload and logs every step.

export interface Execution {
  id: string;
  sessionId: string;
  action: string;
  result: unknown;
  at: number;
  undone?: boolean;
  /** 0.3: the card it came from (or its own short id when it ran by policy) */
  cardId?: string;
}

export type ProposeOutcome =
  | { kind: "ran"; result: unknown; execution?: Execution }
  | { kind: "card"; view: PendingView };

export class ActionService {
  readonly pending = new PendingActions();
  readonly inflight = new InFlight();
  private executions = new Map<string, Execution>();
  /** Undoable executions run by policy inside a model turn whose undo button hasn't reached the page yet — a turn that
   * failed or was stopped after the action ran never answers, so the page fetches them (PLAN_RELIABILITY §2.3). */
  private undelivered = new Map<string, Execution>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Held actions run on a timer, not inside a request — their end goes here (the server tells the session). */
  onHeldEnd?: (p: PendingAction, outcome: { ok: boolean; result?: unknown; error?: string }) => void;
  /** PLAN_IMPROVE 0.3: every real outcome of a card / execution (the server turns it into an inbox notice). */
  onOutcome?: (o: Outcome) => void;
  private emit(spec: ActionSpec | undefined, o: Omit<Outcome, "ref"> & { payload?: unknown }) {
    if (!spec || spec.notifies?.includes(o.state)) return;
    let ref: string | undefined;
    try { ref = o.payload !== undefined ? spec.outcomeRef?.(o.payload) : undefined; } catch { ref = undefined; }
    const { payload: _p, ...rest } = o;
    try { this.onOutcome?.({ ...rest, ...(ref && REF.test(ref) ? { ref } : {}) }); } catch { /* a notice never breaks an action */ }
  }
  private emitCard(p: PendingAction, state: OutcomeState, extra: { undoable?: boolean; held?: boolean } = {}) {
    const spec = this.registry.get(p.action)?.spec;
    let payload: unknown;
    try { payload = JSON.parse(p.bytes).payload; } catch { payload = undefined; }
    this.emit(spec, { sessionId: p.sessionId, cardId: cardIdOf(p.id), action: p.action, state, undoable: extra.undoable ?? false, ...(extra.held ? { held: true } : {}), payload });
  }
  private undoableFor(spec: ActionSpec, payload: unknown, result: unknown) {
    if (!spec.undo) return false;
    try { return spec.undoable ? !!spec.undoable(payload, result) : true; } catch { return false; }
  }
  /** Cards that timed out are reported once, when the session is next looked at (a turn starts, a card is proposed). */
  sweep(sessionId?: string) {
    if (sessionId) this.pending.forSession(sessionId);
    for (const p of this.pending.takeTimedOut()) {
      void this.log.append({ sessionId: p.sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "expired", by: "system", detail: "timed out", bytes: p.bytes }).catch(() => {});
      this.emitCard(p, "expired");
    }
  }

  constructor(
    readonly registry: Registry,
    readonly sessions: Sessions,
    readonly log: ActionLog,
    readonly always: AlwaysAllow,
  ) {}

  /** Called by the assistant's tool loop. Never executes R2; R1 only under the policy. */
  /** `utterance`: THIS turn's author sentence (a snapshot — never the shared session field; PLAN_CALENDAR review #5). */
  /** `signal`: the turn's own signal (PLAN_IMPROVE 1.6) — its deadline / a client that left reaches prepare and a policy run */
  async propose(session: SessionState, name: string, input: unknown, opts: { utterance?: string; signal?: AbortSignal } = {}): Promise<ProposeOutcome> {
    const reg = this.registry.get(name);
    if (!reg) throw new Error(`unknown action ${name}`);
    const { connector, spec } = reg;
    const ctrl = this.inflight.start(session.id); // a model call in prepare() is stoppable too
    const unlink = linkSignal(opts.signal, ctrl);
    let prepared: Awaited<ReturnType<ActionSpec["prepare"]>>;
    try {
      prepared = await spec.prepare(input, { session, signal: ctrl.signal, ...(opts.utterance != null ? { utterance: opts.utterance } : {}) });
      if (ctrl.signal.aborted) throw ctrl.signal.reason ?? new Error("aborted");
    } finally {
      unlink();
      this.inflight.end(ctrl);
    }
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted"); // no effect after the turn ended
    const { payload, preview } = prepared;
    this.sweep(session.id);
    const tier = effectiveTier(spec, payload);
    const bytes = canonical({ connector: connector.id, action: spec.name, payload });
    const decision = policy(tier, session, tier === "R1" && (await this.always.has(spec.name)));
    if (decision === "run") {
      // F11: Stop reaches a policy run from here on (before the log write), not only once it executes
      const claim = this.inflight.start(session.id);
      const unlinkClaim = linkSignal(opts.signal, claim);
      try {
        await this.log.append({ sessionId: session.id, connector: connector.id, action: spec.name, tier, event: "auto", by: "policy", bytes });
        if (claim.signal.aborted) throw claim.signal.reason ?? new Error("stopped");
        return await this.run(spec, connector.id, session, payload, tier, bytes, undefined, undefined, claim.signal);
      } finally {
        unlinkClaim();
        this.inflight.end(claim);
      }
    }
    const p = this.pending.create(session, connector.id, spec.name, tier, payload, preview);
    await this.log.append({ sessionId: session.id, connector: connector.id, action: spec.name, tier, event: "proposed", by: "system", bytes: p.bytes });
    return { kind: "card", view: this.pending.view(p, session) };
  }

  /** The author's click. Body = {id, hash, sessionId} only — the payload never comes from the client. */
  async confirm(id: string, hash: string, sessionId: string, opts: { alwaysAllow?: boolean; choice?: string; by?: "click" | "voice" } = {}): Promise<{ result: unknown; execution?: Execution; held?: { id: string; holdUntil: number } }> {
    const session = this.sessions.peek(sessionId);
    if (!session) throw new ConfirmError(403, "unknown session");
    // a card that asks for a tick (preview.ack — stored server-side, can't be forged) is refused without it (PLAN_IMPROVE 13.4)
    if (this.pending.get(id)?.preview.ack && opts.choice !== "ack") throw new ConfirmError(409, "要先勾选卡片上的那一项再确认");
    const { p, payload } = this.pending.claim(id, hash, sessionId); // synchronous CAS
    // F11 (PLAN_IMPROVE 13.6): Stop reaches the click from the claim on — before the log write, the reservation, the timer
    const claim = this.inflight.start(sessionId);
    const reg = this.registry.get(p.action)!;
    try {
      await this.log.append({ sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "confirmed", by: opts.by === "voice" ? "voice" : "click", bytes: p.bytes });
      if (claim.signal.aborted) throw await this.stoppedAfterClaim(p, sessionId);
      if (reg.spec.hold) return { result: null, held: await this.hold(reg.spec, p, session, payload, claim.signal) };
    } finally {
      if (reg.spec.hold) this.inflight.end(claim);
    }
    // "以后这类不用问": R1 only, and never from a tainted session (the box isn't even offered there)
    // a broken always-allow file only means the box isn't remembered — the click itself still runs (PLAN_IMPROVE 1.1)
    if (opts.alwaysAllow && p.tier === "R1" && !session.tainted) await this.always.set(p.action, true).catch(() => {});
    try {
      if (claim.signal.aborted) throw await this.stoppedAfterClaim(p, sessionId);
      const out = await this.run(reg.spec, p.connector, session, payload, p.tier, p.bytes, p, opts.choice, claim.signal);
      return { result: out.kind === "ran" ? out.result : null, ...(out.kind === "ran" && out.execution ? { execution: out.execution } : {}) };
    } finally {
      this.inflight.end(claim);
    }
  }
  /** F11: a claimed card that Stop reached before anything ran — it ends "expired", nothing happened */
  private async stoppedAfterClaim(p: PendingAction, sessionId: string): Promise<Error> {
    this.pending.finish(p, "expired");
    await this.log.append({ sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "expired", by: "system", detail: "stopped right after the click", bytes: p.bytes }).catch(() => {});
    this.emitCard(p, "expired");
    return new ConfirmError(410, "已停止——这次没有做");
  }

  /** The click starts a countdown (review #6): confirm returns at once; 撤回 / Stop / a restart before it ends → nothing runs.
   * The run is not under the session's in-flight controllers — Esc never cancels a send (only 撤回 does); Stop does. */
  private async hold(spec: ActionSpec, p: PendingAction, session: SessionState, payload: unknown, stop?: AbortSignal) {
    try { await spec.hold!.begin(payload); }
    catch (e: any) {
      this.pending.finish(p, "failed");
      this.emitCard(p, "failed", { held: true });
      await this.log.append({ sessionId: session.id, connector: p.connector, action: p.action, tier: p.tier, event: "failed", by: "system", bytes: p.bytes, detail: String(e?.message ?? e) });
      throw new ConfirmError(409, String(e?.message ?? e));
    }
    // F11: Stop during the reservation (or the log write after it) — release the reservation, never start the timer
    const release = async () => { await spec.hold!.cancel(payload, "停止").catch(() => {}); return this.stoppedAfterClaim(p, session.id); };
    if (stop?.aborted) throw await release();
    p.holdUntil = Date.now() + spec.hold!.ms;
    this.pending.finish(p, "held");
    await this.log.append({ sessionId: session.id, connector: p.connector, action: p.action, tier: p.tier, event: "held", by: "system", bytes: p.bytes, detail: `${spec.hold!.ms} ms` });
    if (stop?.aborted) throw await release();
    this.emitCard(p, "held", { held: true });
    this.timers.set(p.id, setTimeout(() => void this.runHeld(spec, p, session, payload), spec.hold!.ms));
    return { id: p.id, holdUntil: p.holdUntil };
  }
  private async runHeld(spec: ActionSpec, p: PendingAction, session: SessionState, payload: unknown) {
    this.timers.delete(p.id);
    if (p.status !== "held") return; // cancelled in the same tick
    p.status = "executing";
    const ctrl = this.inflight.start("-held"); // Stop reaches it; a session's Esc doesn't
    try {
      const result = await spec.execute(payload, { session, signal: ctrl.signal });
      p.status = "done"; p.outcome = "done";
      await this.log.append({ sessionId: session.id, connector: p.connector, action: p.action, tier: p.tier, event: "executed", by: "click", bytes: p.bytes, ...this.refs(spec, "x_" + randomBytes(10).toString("hex"), payload, result) });
      this.emitCard(p, "executed", { held: true, undoable: false });
      this.onHeldEnd?.(p, { ok: true, result });
    } catch (e: any) {
      p.status = ctrl.signal.aborted ? "aborted" : "failed"; p.outcome = String(e?.message ?? e).slice(0, 300);
      await this.log.append({ sessionId: session.id, connector: p.connector, action: p.action, tier: p.tier, event: ctrl.signal.aborted ? "aborted" : "failed", by: "system", bytes: p.bytes, detail: p.outcome });
      this.emitCard(p, failState(e, ctrl.signal.aborted), { held: true });
      this.onHeldEnd?.(p, { ok: false, error: p.outcome });
    } finally {
      this.inflight.end(ctrl);
    }
  }
  /** 撤回: only while the countdown runs; afterwards it can't be called back. */
  async cancelHeld(id: string, sessionId: string, why = "撤回") {
    const p = this.pending.get(id);
    if (!p || p.sessionId !== sessionId || p.status !== "held") throw new ConfirmError(409, p?.status === "executing" || p?.status === "done" ? "已经发出了，撤不回" : "没有在等待的");
    await this.endHeld(p, why);
  }
  private async endHeld(p: PendingAction, why: string) {
    clearTimeout(this.timers.get(p.id)); this.timers.delete(p.id);
    p.status = "cancelled"; p.outcome = "cancelled";
    const spec = this.registry.get(p.action)!.spec;
    await spec.hold!.cancel(JSON.parse(p.bytes).payload, why).catch(() => {});
    await this.log.append({ sessionId: p.sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "cancelled", by: why === "撤回" ? "click" : "system", bytes: p.bytes, detail: why });
    this.emitCard(p, why === "撤回" ? "withdrawn" : "expired", { held: true });
    this.onHeldEnd?.(p, { ok: false, error: why === "撤回" ? "the author clicked 撤回" : `cancelled (${why})` });
  }
  heldFor(sessionId: string) {
    return this.pending.heldFor(sessionId).map((p) => ({ id: p.id, action: p.action, title: p.preview.title, subject: p.preview.fields.find((f) => f.label === "主题")?.value ?? "", holdUntil: p.holdUntil!, status: p.status, outcome: p.outcome ?? null }));
  }

  /** Esc: interrupt what THIS session is doing right now (its model call / executing action); pending cards stay. */
  interrupt(sessionId: string): number {
    return this.inflight.abortSession(sessionId);
  }

  async reject(id: string, sessionId: string) {
    const p = this.pending.reject(id, sessionId);
    await this.log.append({ sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "rejected", by: "click", bytes: p.bytes });
    this.emitCard(p, "rejected");
  }

  private async run(spec: ActionSpec, connector: string, session: SessionState, payload: unknown, tier: PendingAction["tier"], bytes: string, p?: PendingAction, choice?: string, parent?: AbortSignal): Promise<ProposeOutcome> {
    const ctrl = this.inflight.start(session.id);
    const unlink = linkSignal(parent, ctrl);
    try {
      const result = await spec.execute(payload, { session, signal: ctrl.signal, ...(choice ? { choice } : {}) });
      // recorded BEFORE anything else can throw (PLAN_RELIABILITY §2.3): an abort or a log failure after this point
      // must not hide that it happened — the undo handle stays reachable (`takeUndelivered`)
      let execution: Execution | undefined;
      const xid = "x_" + randomBytes(10).toString("hex"); // every execution has one (§3.2); only undoable ones get a handle
      const cardId = p ? cardIdOf(p.id) : cardIdOf(xid);
      if (spec.undo) {
        execution = { id: xid, sessionId: session.id, action: spec.name, result, at: Date.now(), cardId };
        this.executions.set(execution.id, execution);
        // F17 (PLAN_IMPROVE 1.6): every undo handle — clicked or by policy — stays fetchable until the PAGE acknowledges it
        // (a dropped response, an aborted click or a turn whose reply never arrived can't lose it)
        this.undelivered.set(execution.id, execution);
      }
      if (ctrl.signal.aborted) throw ctrl.signal.reason ?? new Error("aborted");
      if (p) this.pending.finish(p, "done");
      await this.log.append({ sessionId: session.id, connector, action: spec.name, tier, event: "executed", by: p ? "click" : "policy", bytes, ...this.refs(spec, xid, payload, result) });
      // a run by policy inside a turn: its tool result already tells the model — only a click needs a notice
      if (p) this.emitCard(p, (result as any)?.pendingOnly === true ? "pending_only" : "executed", { undoable: this.undoableFor(spec, payload, result) });
      return { kind: "ran", result, ...(execution ? { execution } : {}) };
    } catch (e: any) {
      const aborted = ctrl.signal.aborted;
      if (p) this.pending.finish(p, aborted ? "aborted" : "failed");
      if (p) this.emitCard(p, failState(e, aborted));
      // aborted mid-execute: the outcome "may have happened" — try to undo an R1, log it either way
      await this.log.append({ sessionId: session.id, connector, action: spec.name, tier, event: aborted ? "aborted" : "failed", by: "system", bytes, detail: String(e?.message ?? e) });
      throw e;
    } finally {
      unlink();
      this.inflight.end(ctrl);
    }
  }

  /** §3.2: what an `executed` line carries — HMACs only (the log alone never holds what `undo` needs). */
  private refs(spec: ActionSpec, xid: string, payload: unknown, result: unknown): { execRef: string; target?: string } {
    let key: string | undefined;
    try { key = spec.target?.(payload, result); } catch { key = undefined; }
    return { execRef: this.log.mac("x:" + xid), ...(key ? { target: this.log.mac("target:" + key) } : {}) };
  }
  /** §3.2: the author changed by hand something the assistant wrote (a doc on its page or in another app, a draft file). */
  async noteEdited(connector: "docs" | "mail", key: string) {
    await this.log.append({ sessionId: "-", connector, action: "-", tier: "-", event: "edited", by: "author", target: this.log.mac("target:" + key) });
  }

  /** The page put these undo handles on screen (POST /api/actions/ack) — only then are they no longer handed out. */
  ack(sessionId: string, ids: string[]) {
    for (const id of ids) { const x = this.undelivered.get(id); if (x && x.sessionId === sessionId) this.undelivered.delete(id); }
  }
  /** This session's undoable executions (≤ 10 min old, not undone) the page hasn't acknowledged — reading doesn't consume. */
  undoHandles(sessionId: string, now = Date.now()): { action: string; executionId: string }[] {
    const out: { action: string; executionId: string }[] = [];
    for (const x of [...this.undelivered.values()]) {
      if (now - x.at > 10 * 60_000 || x.undone) { this.undelivered.delete(x.id); continue; }
      if (x.sessionId === sessionId) out.push({ action: x.action, executionId: x.id });
    }
    return out;
  }
  /** Undo: once, same session, only what that execution created (the action checks it's unedited). */
  async undo(executionId: string, sessionId: string) {
    const x = this.executions.get(executionId);
    if (!x || x.sessionId !== sessionId || x.undone) throw new ConfirmError(403, "nothing to undo");
    const spec = this.registry.get(x.action)!.spec;
    const session = this.sessions.peek(sessionId)!;
    try {
      await spec.undo!(x.result, { session });
      x.undone = true;
      this.emit(spec, { sessionId, cardId: x.cardId ?? cardIdOf(x.id), action: x.action, state: "undone", undoable: false });
      await this.log.append({ sessionId, connector: this.registry.get(x.action)!.connector.id, action: x.action, tier: spec.tier, event: "undone", by: "click", execRef: this.log.mac("x:" + x.id) });
    } catch (e: any) {
      this.emit(spec, { sessionId, cardId: x.cardId ?? cardIdOf(x.id), action: x.action, state: "undo_failed", undoable: true });
      await this.log.append({ sessionId, connector: this.registry.get(x.action)!.connector.id, action: x.action, tier: spec.tier, event: "undo_failed", by: "click", detail: String(e?.message ?? e), execRef: this.log.mac("x:" + x.id) });
      throw e;
    }
  }

  /** Stop (global): abort every in-flight model call and action; expire every pending card. */
  async stop(): Promise<{ aborted: number; expired: number }> {
    for (const id of [...this.timers.keys()]) { const p = this.pending.get(id); if (p?.status === "held") await this.endHeld(p, "停止"); }
    const aborted = this.inflight.abortAll();
    const expired = this.pending.expireAll();
    for (const p of expired) {
      await this.log.append({ sessionId: p.sessionId, connector: p.connector, action: p.action, tier: p.tier, event: "expired", by: "system", detail: "stopped", bytes: p.bytes });
      this.emitCard(p, "expired");
    }
    await this.log.append({ sessionId: "-", connector: "-", action: "-", tier: "-", event: "stopped", by: "click", detail: `aborted ${aborted}, expired ${expired.length}` });
    return { aborted, expired: expired.length };
  }

  pendingFor(sessionId: string): PendingView[] {
    const s = this.sessions.peek(sessionId);
    if (!s) return [];
    return this.pending.forSession(sessionId).map((p) => this.pending.view(p, s));
  }
}

/** An action's error may say what is known (mail: a POST that may have gone → "unknown"); an abort mid-execute → unknown. */
function failState(e: unknown, aborted: boolean): OutcomeState {
  const o = (e as any)?.outcome;
  if (o === "unknown" || o === "failed") return o;
  return aborted ? "unknown" : "failed";
}

/** PLAN_IMPROVE 1.6: a turn's signal reaches the controllers of the actions it starts (and only those). */
function linkSignal(parent: AbortSignal | undefined, c: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) { c.abort(parent.reason); return () => {}; }
  const f = () => c.abort(parent.reason);
  parent.addEventListener("abort", f, { once: true });
  return () => parent.removeEventListener("abort", f);
}
