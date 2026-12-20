import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Assistant, anthropicCreate } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { localConnector } from "../src/core/localActions";
import { UsageMeter, timingTable, type TurnTiming } from "../src/core/usage";

// docs/gohan/63 step 0 — per-call timing that tells hidden thinking from writing, and per-call cache tokens.
// Proves: the production streaming client (anthropicCreate) against a fake SSE Messages API records firstTextMs apart
// from firstContentMs (with and without a thinking block), keeps the WINNER's numbers when a second request goes out,
// and Assistant.turn writes cache read / write / uncached tokens per call into the usage line, over several tool calls,
// with no text. Does NOT prove: what the real API sends (block order, usage fields), real model or network times.

type Plan = {
  /** delay before the first content block (a stalled call never gets there before it is aborted) */
  firstBlockMs: number;
  /** a thinking block first, then this long before the text block starts */
  thinkMs?: number;
  text?: string;
  tool?: { name: string; input: unknown };
  usage: { input_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  out?: number;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ev = (e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

/** A fake streaming Messages API: one plan per HTTP request, in order. */
function fakeApi(plans: Plan[]) {
  const seen: { aborted: boolean }[] = [];
  const fetchImpl = (async (_url: string, init: any) => {
    const plan = plans[seen.length]!, state = { aborted: false };
    seen.push(state);
    const stopped = new Promise<void>((resolve) => init.signal?.addEventListener("abort", () => { state.aborted = true; resolve(); }, { once: true }));
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ async start(c) {
      const send = (e: any) => c.enqueue(enc.encode(ev(e)));
      const wait = async (ms: number) => { await Promise.race([sleep(ms), stopped]); if (state.aborted) { try { c.error(new DOMException("aborted", "AbortError")); } catch {} return false; } return true; };
      send({ type: "message_start", message: { id: "m" + seen.length, type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { ...plan.usage, output_tokens: 0 } } });
      if (!(await wait(plan.firstBlockMs))) return;
      let i = 0;
      if (plan.thinkMs != null) {
        send({ type: "content_block_start", index: i, content_block: { type: "thinking", thinking: "", signature: "" } });
        send({ type: "content_block_delta", index: i, delta: { type: "thinking_delta", thinking: "SECRET-THOUGHT" } });
        if (!(await wait(plan.thinkMs))) return;
        send({ type: "content_block_delta", index: i, delta: { type: "signature_delta", signature: "sig" } });
        send({ type: "content_block_stop", index: i++ });
      }
      if (plan.text) {
        send({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
        send({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: plan.text } });
        send({ type: "content_block_stop", index: i++ });
      }
      if (plan.tool) {
        send({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: "tu" + seen.length, name: plan.tool.name, input: {} } });
        send({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(plan.tool.input) } });
        send({ type: "content_block_stop", index: i++ });
      }
      send({ type: "message_delta", delta: { stop_reason: plan.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: plan.out ?? 3 } });
      send({ type: "message_stop" });
      c.close();
    } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_" + seen.length } });
  }) as typeof fetch;
  return { seen, fetchImpl };
}
const ask = { model: "x", max_tokens: 50, messages: [{ role: "user", content: "hi" }] } as any;
const U = (input_tokens: number, cache_read_input_tokens = 0, cache_creation_input_tokens = 0) => ({ input_tokens, cache_read_input_tokens, cache_creation_input_tokens });

test("with a thinking block first, the first text delta is timed apart from the first content", async () => {
  const api = fakeApi([{ firstBlockMs: 5, thinkMs: 150, text: "好的。", usage: U(10) }]);
  const res: any = await anthropicCreate("k", api.fetchImpl, 5000)(ask);
  const h = res.http;
  assert.ok(h.firstContentMs < 120, `first content at ${h.firstContentMs}`);
  assert.ok(h.firstTextMs >= h.firstContentMs + 130, `first text at ${h.firstTextMs}, content at ${h.firstContentMs}: the thinking is between them`);
  assert.ok(h.firstSentenceMs >= h.firstTextMs, "the first sentence can't be written before the first word");
});

test("with no thinking block, the first text delta comes with the first content", async () => {
  const api = fakeApi([{ firstBlockMs: 5, text: "好的。", usage: U(10) }]);
  const res: any = await anthropicCreate("k", api.fetchImpl, 5000)(ask);
  const h = res.http;
  assert.equal(typeof h.firstTextMs, "number");
  assert.ok(h.firstTextMs - h.firstContentMs < 50, `text ${h.firstTextMs} vs content ${h.firstContentMs}`);
});

test("a call that only asks for a tool has no first text", async () => {
  const api = fakeApi([{ firstBlockMs: 5, thinkMs: 5, tool: { name: "search_wiki", input: { query: "q" } }, usage: U(10) }]);
  const res: any = await anthropicCreate("k", api.fetchImpl, 5000)(ask);
  assert.equal(typeof res.http.firstContentMs, "number");
  assert.equal(res.http.firstTextMs, undefined);
});

test("hedged, second request wins: its first text and its usage are the ones kept", async () => {
  const api = fakeApi([
    { firstBlockMs: 5000, text: "慢的。", usage: U(1, 1111, 0) },
    { firstBlockMs: 5, thinkMs: 60, text: "快的。", usage: U(7, 0, 2222) },
  ]);
  const res: any = await anthropicCreate("k", api.fetchImpl, 40, "fallback")(ask);
  assert.equal(res.http.hedgeWon, "second");
  assert.equal(res.usage.cache_creation_input_tokens, 2222);
  assert.equal(res.usage.cache_read_input_tokens, 0);
  assert.ok(res.http.firstContentMs >= 40, "counted from the first request's start");
  assert.ok(res.http.firstTextMs >= res.http.firstContentMs + 45, `text ${res.http.firstTextMs} content ${res.http.firstContentMs}`);
  assert.equal(api.seen[0]!.aborted, true);
  const m = new UsageMeter();
  m.attempt(100, "end_turn", res.usage, res.http);
  const a = m.timing().attempts[0]!;
  assert.deepEqual([a.inUncached, a.cacheRead, a.cacheWrite, a.hedgeWon], [7, 0, 2222, "second"]);
  assert.equal(a.firstTextMs, res.http.firstTextMs);
});

test("hedged, first request wins after the second went out: the first's numbers are kept", async () => {
  const api = fakeApi([
    { firstBlockMs: 60, thinkMs: 30, text: "第一个。", usage: U(3, 900, 0) },
    { firstBlockMs: 5000, text: "第二个。", usage: U(1, 0, 5555) },
  ]);
  const res: any = await anthropicCreate("k", api.fetchImpl, 30, "fallback")(ask);
  assert.equal(res.http.hedgeWon, "first");
  assert.equal(res.usage.cache_read_input_tokens, 900);
  assert.ok(res.http.firstTextMs >= res.http.firstContentMs + 20);
});

async function assistantWith(plans: Plan[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c0-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const reg = new Registry();
  reg.register(localConnector({ wiki, marksDir: path.join(dir, "marks") }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  const api = fakeApi(plans);
  const usageDir = path.join(dir, "usage");
  const a = new Assistant(wiki, anthropicCreate("k", api.fetchImpl, 5000), { model: "m", logDir: path.join(dir, "log"), actions, usageDir });
  const raw = async () => fs.readFile(path.join(usageDir, (await fs.readdir(usageDir))[0]!), "utf8");
  return { a, s: sessions.get(undefined), raw, dir };
}

test("a turn with several tool calls: each call's cache tokens and first text land in the usage line, no text", async () => {
  const e = await assistantWith([
    { firstBlockMs: 5, thinkMs: 40, tool: { name: "search_wiki", input: { query: "SECRET-QUERY" } }, usage: U(100, 0, 9000) },
    { firstBlockMs: 5, text: "SECRET-MID 再查一下。", tool: { name: "search_wiki", input: { query: "SECRET-QUERY2" } }, usage: U(50, 9000, 0) },
    { firstBlockMs: 5, thinkMs: 30, text: "SECRET-REPLY 好的。", usage: U(80, 9000, 120) },
  ]);
  await e.a.turn(e.s.id, "SECRET-WORDS", e.s);
  const raw = await e.raw();
  const line = JSON.parse(raw.trim().split("\n")[0]!);
  const at: TurnTiming["attempts"] = line.timing.attempts;
  assert.deepEqual(at.map((x) => x.outcome), ["tool_use", "tool_use", "end_turn"]);
  assert.deepEqual(at.map((x) => [x.inUncached, x.cacheRead, x.cacheWrite]), [[100, 0, 9000], [50, 9000, 0], [80, 9000, 120]]);
  assert.deepEqual(at.map((x) => x.inTotal), [9100, 9050, 9200]);
  assert.equal(at[0]!.firstTextMs, undefined, "a tool-only call wrote no text");
  assert.equal(typeof at[1]!.firstTextMs, "number");
  assert.ok(at[2]!.firstTextMs! >= at[2]!.firstContentMs! + 20, "thinking before the reply's first word");
  // the turn totals are unchanged in meaning
  assert.deepEqual([line.inUncached, line.inCacheRead, line.inCacheWrite], [230, 18000, 9120]);
  for (const w of ["SECRET-QUERY", "SECRET-MID", "SECRET-REPLY", "SECRET-WORDS", "SECRET-THOUGHT", e.s.id]) assert.equal(raw.includes(w), false, `no ${w}`);
  await fs.rm(e.dir, { recursive: true, force: true });
});

test("a failed call has no cache fields (nothing is made up)", () => {
  const m = new UsageMeter();
  m.attempt(10, "error", undefined, { statuses: [529] });
  const a = m.timing().attempts[0]!;
  assert.equal("cacheRead" in a, false);
  assert.equal("firstTextMs" in a, false);
});

test("the timing table: first text, thinking and per-call cache hit; older records show nothing, not zero", () => {
  const base = { routeMs: 50, queueMs: 2, buildMs: 3, tools: [], afterMs: 0, remainderMs: 0 };
  const old = { timing: { ...base, attempts: [{ ms: 40, inTotal: 100, out: 5, outcome: "end_turn" as const, firstContentMs: 900, firstSentenceMs: 1200 }] } };
  const empty = timingTable([old, old]);
  for (const k of ["firstText", "thinking", "cacheHitFirst", "cacheHitLater"] as const) assert.equal(empty[k].n, 0, k);
  assert.equal(empty.firstContent.n, 2, "first content was already recorded");
  assert.deepEqual(empty.firstSentence, { n: 2, median: 1205, p90: 1205, max: 1205 }, "the existing row is unchanged");
  const fresh = (content: number, textMs: number | undefined, calls: [number, number, number][]) => ({ timing: { ...base, attempts: calls.map(([u, r, w], i) => ({
    ms: 40, inTotal: u + r + w, inUncached: u, cacheRead: r, cacheWrite: w, out: 5, outcome: (i === calls.length - 1 ? "end_turn" : "tool_use") as "end_turn" | "tool_use",
    ...(i === 0 ? { firstContentMs: content, ...(textMs != null ? { firstTextMs: textMs } : {}) } : {}) })) } });
  const t = timingTable([old, fresh(100, 1100, [[100, 0, 9900]]), fresh(200, 500, [[10, 990, 0], [0, 1000, 0]]), fresh(300, undefined, [[50, 50, 0], [0, 0, 0]])]);
  assert.deepEqual(t.firstText, { n: 2, median: 1100, p90: 1100, max: 1100 });
  assert.deepEqual(t.thinking, { n: 2, median: 1000, p90: 1000, max: 1000 });
  assert.deepEqual(t.cacheHitFirst, { n: 3, median: 50, p90: 99, max: 99 }, "0%, 99%, 50% — the old record is not counted");
  assert.deepEqual(t.cacheHitLater, { n: 1, median: 100, p90: 100, max: 100 }, "a call with no input at all is skipped, not 0%");
});
