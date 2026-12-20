import { promises as fs } from "node:fs";
import path from "node:path";

// PLAN_RELIABILITY §4 (R3) — one line per chat turn: how much went to the model, counts only. No conversation id (a
// hash of it is joinable with the other logs), no text, no titles. Read after a week to decide on bounding the history.

export interface TurnUsage {
  at: string;
  /** WP1c: configured model identifier only; absent on older records. No conversation content or IDs. */
  model?: string;
  /** the turn's position in its conversation (1 = first) — what shows growth */
  turnNo: number;
  outcome: "ok" | "failed" | "stopped" | "timeout";
  calls: number;
  inUncached: number;
  inCacheRead: number;
  inCacheWrite: number;
  /** all input tokens: uncached + cache read + cache write */
  inTotal: number;
  out: number;
  maxInTotalPerCall: number;
  historyMessages: number;
  /** UTF-8 bytes of the messages sent on the turn's last call */
  historyBytes: number;
  toolResultBytes: number;
  volatileBytes: number;
  ms: number;
  /** PLAN_IMPROVE §11 0.1 — where the time went (names / counts / outcome enums only) */
  timing?: TurnTiming;
}

export type AttemptOutcome = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other" | "error" | "aborted";
export type ToolOutcome = "ok" | "error" | "aborted";
export interface EarlyRead { preToolSentences?: number; falseClaimsHeld: number; live?: true }
export interface TurnTiming {
  /** request in → reply ready (the server's arrival time when given, else the turn() call) */
  routeMs: number;
  /** waiting behind an earlier turn of the same conversation */
  queueMs: number;
  /** turn start → first model call (prompt building: wiki titles, projects, documents, logs) */
  buildMs: number;
  /** Per call. inUncached / cacheRead / cacheWrite and firstTextMs (first text delta, after any hidden thinking) are
   * docs/gohan/63 step 0: absent on older records, and the cache fields absent on a call with no usage (failed). */
  attempts: { ms: number; inTotal: number; inUncached?: number; cacheRead?: number; cacheWrite?: number; out: number; outcome: AttemptOutcome; tries?: number[]; requestId?: string; firstContentMs?: number; firstTextMs?: number; firstSentenceMs?: number; hedged?: boolean; hedgeWon?: "first" | "second" }[];
  /** Speak-while-writing step 0 (docs/gohan/15 §6): counts for the turn's first model call. Absent on older records. */
  earlyRead?: EarlyRead;
  tools: { name: string; ms: number; outcome: ToolOutcome }[];
  /** last model call → reply ready (claim guard, logs, commit) */
  afterMs: number;
  /** routeMs minus every part above */
  remainderMs: number;
}

export class UsageMeter {
  private u = { calls: 0, inUncached: 0, inCacheRead: 0, inCacheWrite: 0, out: 0, maxInTotalPerCall: 0, historyMessages: 0, historyBytes: 0, toolResultBytes: 0, volatileBytes: 0 };
  private t0 = Date.now();
  // ---- 0.1 timing ----
  private marks: { received: number; started?: number; firstCall?: number; lastEnd?: number } = { received: Date.now() };
  private attempts: TurnTiming["attempts"] = [];
  private tools: TurnTiming["tools"] = [];
  private early: EarlyRead | undefined;
  earlyRead(stats: EarlyRead) { this.early = stats; }
  /** when the request arrived (server) — before any queue wait */
  received(at: number) { this.marks.received = at; this.t0 = Math.min(this.t0, at); }
  started(at = Date.now()) { this.marks.started = at; }
  /** one model call, timed by the caller in `finally` (failed / aborted calls too) */
  attempt(ms: number, outcome: AttemptOutcome, usage?: any, http?: { statuses: number[]; requestId?: string; firstContentMs?: number; firstTextMs?: number; firstSentenceMs?: number; hedged?: boolean; hedgeWon?: "first" | "second" }) {
    const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    const now = Date.now();
    this.marks.firstCall ??= now - ms;
    this.marks.lastEnd = now;
    const a = n(usage?.input_tokens), r = n(usage?.cache_read_input_tokens), w = n(usage?.cache_creation_input_tokens);
    this.attempts.push({ ms, inTotal: a + r + w, ...(usage && typeof usage === "object" ? { inUncached: a, cacheRead: r, cacheWrite: w } : {}), out: n(usage?.output_tokens), outcome, ...(http?.statuses.length ? { tries: http.statuses } : {}), ...(http?.requestId ? { requestId: http.requestId } : {}), ...(http?.firstContentMs != null ? { firstContentMs: http.firstContentMs } : {}), ...(http?.firstTextMs != null ? { firstTextMs: http.firstTextMs } : {}), ...(http?.firstSentenceMs != null ? { firstSentenceMs: http.firstSentenceMs } : {}), ...(http?.hedged ? { hedged: true } : {}), ...(http?.hedgeWon ? { hedgeWon: http.hedgeWon } : {}) });
  }
  tool(name: string, ms: number, outcome: ToolOutcome) {
    this.tools.push({ name: /^[a-z_]{1,40}$/.test(name) ? name : "other", ms, outcome });
  }
  timing(end = Date.now()): TurnTiming {
    const m = this.marks;
    const started = m.started ?? m.received;
    const routeMs = Math.max(0, end - m.received);
    const queueMs = Math.max(0, started - m.received);
    const buildMs = Math.max(0, (m.firstCall ?? end) - started);
    const afterMs = m.lastEnd != null ? Math.max(0, end - m.lastEnd) : 0;
    const parts = queueMs + buildMs + this.attempts.reduce((a, x) => a + x.ms, 0) + this.tools.reduce((a, x) => a + x.ms, 0) + afterMs;
    return { routeMs, queueMs, buildMs, attempts: [...this.attempts], ...(this.early ? { earlyRead: this.early } : {}), tools: [...this.tools], afterMs, remainderMs: routeMs - parts };
  }
  /** Before a call: the size of what is sent. */
  sent(messages: unknown[], volatile: string) {
    this.u.historyMessages = messages.length;
    this.u.historyBytes = bytes(messages);
    let tr = 0;
    for (const m of messages as any[]) if (Array.isArray(m?.content)) for (const b of m.content) if (b?.type === "tool_result") tr += bytes(b);
    this.u.toolResultBytes = tr;
    this.u.volatileBytes = Buffer.byteLength(volatile, "utf8");
  }
  /** After a call: the API's usage block. */
  got(usage: any) {
    const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    const a = n(usage?.input_tokens), r = n(usage?.cache_read_input_tokens), w = n(usage?.cache_creation_input_tokens);
    this.u.calls++;
    this.u.inUncached += a; this.u.inCacheRead += r; this.u.inCacheWrite += w;
    this.u.out += n(usage?.output_tokens);
    this.u.maxInTotalPerCall = Math.max(this.u.maxInTotalPerCall, a + r + w);
  }
  line(turnNo: number, outcome: TurnUsage["outcome"], now = new Date(), model?: string): TurnUsage {
    const u = this.u;
    const end = Date.now();
    return { ...(model ? { model } : {}), timing: this.timing(end), at: now.toISOString(), turnNo, outcome, calls: u.calls, inUncached: u.inUncached, inCacheRead: u.inCacheRead, inCacheWrite: u.inCacheWrite, inTotal: u.inUncached + u.inCacheRead + u.inCacheWrite, out: u.out, maxInTotalPerCall: u.maxInTotalPerCall, historyMessages: u.historyMessages, historyBytes: u.historyBytes, toolResultBytes: u.toolResultBytes, volatileBytes: u.volatileBytes, ms: end - this.t0 };
  }
}
const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x) ?? "", "utf8");

export async function appendUsage(dir: string, line: TurnUsage) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.appendFile(path.join(dir, `${line.at.slice(0, 10)}.jsonl`), JSON.stringify(line) + "\n", { mode: 0o600 });
}

// ---- the summary (`npm run usage`) ----
const q = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]!; };
export interface DaySummary {
  day: string; turns: number; failed: number; stopped: number;
  inTotal: { median: number; p90: number; max: number };
  byTurnNo: Record<"1-5" | "6-15" | "16+", { turns: number; medianIn: number }>;
  maxHistoryBytes: number; maxHistoryMessages: number;
  toolResultShare: number | null; // of history bytes, on the largest turn
  cacheReadShare: number | null; // of all input tokens
}
export async function summarize(dir: string, days: string[]): Promise<DaySummary[]> {
  const out: DaySummary[] = [];
  for (const day of days) {
    const raw = await fs.readFile(path.join(dir, `${day}.jsonl`), "utf8").catch(() => "");
    const ls: TurnUsage[] = raw.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const ins = ls.map((l) => l.inTotal);
    const bucket = (lo: number, hi: number) => { const b = ls.filter((l) => l.turnNo >= lo && l.turnNo <= hi); return { turns: b.length, medianIn: q(b.map((l) => l.inTotal), 0.5) }; };
    const big = ls.reduce<TurnUsage | null>((m, l) => (!m || l.historyBytes > m.historyBytes ? l : m), null);
    const totIn = ls.reduce((a, l) => a + l.inTotal, 0);
    out.push({
      day, turns: ls.length, failed: ls.filter((l) => l.outcome === "failed").length, stopped: ls.filter((l) => l.outcome === "stopped").length,
      inTotal: { median: q(ins, 0.5), p90: q(ins, 0.9), max: ins.length ? Math.max(...ins) : 0 },
      byTurnNo: { "1-5": bucket(1, 5), "6-15": bucket(6, 15), "16+": bucket(16, Infinity) },
      maxHistoryBytes: big?.historyBytes ?? 0, maxHistoryMessages: ls.reduce((m, l) => Math.max(m, l.historyMessages), 0),
      toolResultShare: big && big.historyBytes ? Math.round((100 * big.toolResultBytes) / big.historyBytes) : null,
      cacheReadShare: totIn ? Math.round((100 * ls.reduce((a, l) => a + l.inCacheRead, 0)) / totIn) : null,
    });
  }
  return out;
}

// ---- 0.1: the timing table (`npm run usage -- --timing`) ----
export interface Stat { n: number; median: number; p90: number; max: number }
const stat = (xs: number[]): Stat => ({ n: xs.length, median: q(xs, 0.5), p90: q(xs, 0.9), max: xs.length ? Math.max(...xs) : 0 });
export interface TimingTable {
  turns: number; route: Stat; queue: Stat; build: Stat; firstAttempt: Stat; laterAttempts: Stat; attemptsPerTurn: Stat;
  toolsTotal: Stat; after: Stat; remainder: Stat; tools: Record<string, Stat>; modelShare: number | null;
  /** No-tool turns: request received → first sentence written. Excludes speech recognition, which happens before the request. */
  firstSentence: Stat;
  /** 63 step 0, the turn's first call (older records lack them → n 0): first content block (often hidden thinking),
   * first text delta, and their difference — the thinking before the first written word. */
  firstContent: Stat; firstText: Stat; thinking: Stat;
  /** 63 step 0: cache read share of each call's input, in percent; first call of a turn vs the rest */
  cacheHitFirst: Stat; cacheHitLater: Stat;
  /** The numbers docs/gohan/15 §7 waits for. longReplies uses the design's own 201-token line. */
  earlyRead: { noToolTurns: number; longReplies: number; multiSentenceBeforeTool: number; falseClaimsHeld: number; liveTurns: number };
}
export function timingTable(lines: Pick<TurnUsage, "timing">[]): TimingTable {
  const ts = lines.map((l) => l.timing).filter((t): t is TurnTiming => !!t);
  const by: Record<string, number[]> = {};
  for (const t of ts) for (const x of t.tools) (by[x.name] ??= []).push(x.ms);
  const model = ts.reduce((a, t) => a + t.attempts.reduce((b, x) => b + x.ms, 0), 0), route = ts.reduce((a, t) => a + t.routeMs, 0);
  const noTool = ts.filter((t) => t.attempts.length === 1 && t.attempts[0]!.outcome === "end_turn");
  const firsts = ts.flatMap((t) => (t.attempts[0] ? [t.attempts[0]] : []));
  const hit = (xs: TurnTiming["attempts"]) => xs.flatMap((x) => {
    if (x.cacheRead == null) return [];
    const all = (x.inUncached ?? 0) + x.cacheRead + (x.cacheWrite ?? 0);
    return all ? [Math.round((100 * x.cacheRead) / all)] : [];
  });
  return {
    firstContent: stat(firsts.flatMap((x) => (x.firstContentMs != null ? [x.firstContentMs] : []))),
    firstText: stat(firsts.flatMap((x) => (x.firstTextMs != null ? [x.firstTextMs] : []))),
    thinking: stat(firsts.flatMap((x) => (x.firstTextMs != null && x.firstContentMs != null ? [Math.max(0, x.firstTextMs - x.firstContentMs)] : []))),
    cacheHitFirst: stat(hit(firsts)), cacheHitLater: stat(hit(ts.flatMap((t) => t.attempts.slice(1)))),
    firstSentence: stat(noTool.flatMap((t) => (t.attempts[0]!.firstSentenceMs != null && !t.earlyRead?.live ? [t.queueMs + t.buildMs + t.attempts[0]!.firstSentenceMs] : []))),
    earlyRead: {
      noToolTurns: noTool.length, longReplies: noTool.filter((t) => t.attempts[0]!.out >= 201).length,
      multiSentenceBeforeTool: ts.filter((t) => (t.earlyRead?.preToolSentences ?? 0) >= 2).length,
      falseClaimsHeld: ts.reduce((a, t) => a + (t.earlyRead?.falseClaimsHeld ?? 0), 0), liveTurns: ts.filter((t) => t.earlyRead?.live).length,
    },
    turns: ts.length, route: stat(ts.map((t) => t.routeMs)), queue: stat(ts.map((t) => t.queueMs)), build: stat(ts.map((t) => t.buildMs)),
    firstAttempt: stat(ts.flatMap((t) => (t.attempts[0] ? [t.attempts[0].ms] : []))), laterAttempts: stat(ts.flatMap((t) => t.attempts.slice(1).map((x) => x.ms))),
    attemptsPerTurn: stat(ts.map((t) => t.attempts.length)), toolsTotal: stat(ts.map((t) => t.tools.reduce((a, x) => a + x.ms, 0))),
    after: stat(ts.map((t) => t.afterMs)), remainder: stat(ts.map((t) => t.remainderMs)),
    tools: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, stat(v)])), modelShare: route ? Math.round((100 * model) / route) : null,
  };
}
export interface ModelTiming {
  model: string | null; turns: number; ok: number; failed: number; stopped: number; timeout: number;
  /** Only successful timed turns contribute to latency; errors remain in the counts above. */
  timing: TimingTable;
}
export function timingByModel(lines: TurnUsage[]): ModelTiming[] {
  const groups = new Map<string | null, TurnUsage[]>();
  for (const l of lines) {
    const key = typeof l.model === "string" && l.model ? l.model : null;
    const group = groups.get(key) ?? []; group.push(l); groups.set(key, group);
  }
  return [...groups.entries()].sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")).map(([model, ls]) => ({
    model, turns: ls.length, ok: ls.filter((l) => l.outcome === "ok").length,
    failed: ls.filter((l) => l.outcome === "failed").length, stopped: ls.filter((l) => l.outcome === "stopped").length, timeout: ls.filter((l) => l.outcome === "timeout").length,
    timing: timingTable(ls.filter((l) => l.outcome === "ok")),
  }));
}
export async function readUsageLines(dir: string, days: string[]): Promise<TurnUsage[]> {
  const out: TurnUsage[] = [];
  for (const day of days) {
    const raw = await fs.readFile(path.join(dir, `${day}.jsonl`), "utf8").catch(() => "");
    for (const l of raw.split("\n")) if (l) try { out.push(JSON.parse(l)); } catch { /* a torn line */ }
  }
  return out;
}
