import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { anthropicCreate } from "../src/core/assistant";
import { earlyReadStats, firstSentenceWritten } from "../src/core/claimGuard";
import { UsageMeter, timingTable } from "../src/core/usage";
import { appendVoiceRow, cleanVoiceRow, firstSoundTable, keepSttAudio, readVoiceRows } from "../src/core/voiceDiag";

test("voice diagnostics keep only known numbers, flags and fixed words", () => {
  const row = cleanVoiceRow({ source: "voice", outcome: "ok", replyToFirstSoundMs: 700, micSampleRate: 24000, bargeFired: true,
    transcript: "我的私人内容", deviceLabel: "AirPods", captureMs: "12", outcomeText: "x", firstSoundProvider: "<script>" });
  assert.deepEqual(row, { source: "voice", outcome: "ok", replyToFirstSoundMs: 700, micSampleRate: 24000, bargeFired: true });
  assert.equal(cleanVoiceRow({ transcript: "没有 source" }), null);
  assert.equal(cleanVoiceRow("x"), null);
  assert.equal(cleanVoiceRow({ source: "我的私人内容" }), null);
});

test("voice diagnostics append privately, one line a row", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-"));
  const now = new Date("2026-11-10T10:00:00");
  assert.equal(await appendVoiceRow(dir, { source: "voice", sttMs: 5 }, now), true);
  assert.equal(await appendVoiceRow(dir, { nope: 1 }, now), false);
  const file = path.join(dir, "voice-diag", "2026-11-10.jsonl");
  assert.equal((await fs.readFile(file, "utf8")).trim().split("\n").length, 1);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("recordings are kept only with the switch on", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keep-"));
  const meta = { mimeType: "audio/webm", transcript: "你好", prompt: "p" };
  assert.equal(await keepSttAudio(dir, Buffer.from("a"), meta, {}), null);
  await assert.rejects(fs.stat(path.join(dir, "stt-audio")), "nothing is even created while off");
  const base = await keepSttAudio(dir, Buffer.from("a"), meta, { SP_KEEP_STT_AUDIO: "1" });
  assert.ok(base);
  assert.equal((await fs.stat(base! + ".audio")).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(dir, "stt-audio"))).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(await fs.readFile(base! + ".json", "utf8")), meta);
});

// ---- the model call: a stalled request gets a second one, a long answer doesn't ----
const sse = (text: string, stop = "end_turn", id = "m") => [
  { type: "message_start", message: { id, type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One answer per request: how long before the first word, how long the rest takes, and whether it was aborted. */
function modelServer(plans: { firstWordMs: number; restMs?: number; text: string; status?: number; stop?: string }[]) {
  const seen: { aborted: boolean }[] = [];
  const fetchImpl = (async (_url: string, init: any) => {
    const plan = plans[seen.length]!, state = { aborted: false };
    seen.push(state);
    const stopped = new Promise<void>((resolve) => init.signal?.addEventListener("abort", () => { state.aborted = true; resolve(); }, { once: true }));
    if (plan.status) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }), { status: plan.status, headers: { "content-type": "application/json", "x-should-retry": "false" } });
    const events = sse(plan.text, plan.stop), enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ async start(c) {
      c.enqueue(enc.encode(events[0]!)); // message_start comes first even from a call that then stalls
      await Promise.race([sleep(plan.firstWordMs), stopped]);
      if (state.aborted) { try { c.error(new DOMException("aborted", "AbortError")); } catch {} return; }
      c.enqueue(enc.encode(events[1]!)); c.enqueue(enc.encode(events[2]!));
      await Promise.race([sleep(plan.restMs ?? 0), stopped]);
      if (state.aborted) { try { c.error(new DOMException("aborted", "AbortError")); } catch {} return; }
      for (const e of events.slice(3)) c.enqueue(enc.encode(e));
      c.close();
    } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_" + seen.length } });
  }) as typeof fetch;
  return { seen, fetchImpl };
}
const ask = { model: "x", max_tokens: 5, messages: [{ role: "user", content: "hi" }] } as any;
const textOf = (r: any) => r.content.map((b: any) => b.text).join("");

test("a call that answers promptly sends one request", async () => {
  const s = modelServer([{ firstWordMs: 5, text: "好" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 200)(ask);
  assert.equal(textOf(res), "好");
  assert.equal(s.seen.length, 1);
  assert.equal(res.http.hedged, undefined);
  assert.ok(res.http.firstContentMs >= 0);
});

test("a stalled call gets a second request, the first to write wins, and the stalled one is aborted", async () => {
  const s = modelServer([{ firstWordMs: 5000, text: "慢的" }, { firstWordMs: 5, text: "快的" }]);
  const t0 = Date.now();
  const res: any = await anthropicCreate("k", s.fetchImpl, 40)(ask);
  assert.equal(textOf(res), "快的");
  assert.ok(Date.now() - t0 < 2000, "didn't wait for the stalled call");
  assert.equal(res.http.hedged, true);
  assert.equal(s.seen[0]!.aborted, true);
});

test("the slow one can still win if it starts writing first", async () => {
  const s = modelServer([{ firstWordMs: 60, restMs: 20, text: "第一个" }, { firstWordMs: 5000, text: "第二个" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 30)(ask);
  assert.equal(textOf(res), "第一个");
  assert.equal(s.seen[1]!.aborted, true);
});

test("a long answer already being written is left alone", async () => {
  const s = modelServer([{ firstWordMs: 5, restMs: 800, text: "很长的故事" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 400)(ask); // writing starts well inside the wait; the rest outlasts it
  assert.equal(textOf(res), "很长的故事");
  assert.equal(s.seen.length, 1, "no second bill for a story");
});

test("Stop aborts both requests and rejects", async () => {
  const s = modelServer([{ firstWordMs: 5000, text: "a" }, { firstWordMs: 5000, text: "b" }]);
  const ctrl = new AbortController();
  const call = anthropicCreate("k", s.fetchImpl, 20)(ask, { signal: ctrl.signal });
  await sleep(60);
  assert.equal(s.seen.length, 2);
  ctrl.abort();
  await assert.rejects(call);
  await sleep(10);
  assert.ok(s.seen.every((x) => x.aborted));
});

test("an error is reported, with no second request and nothing left unhandled", async () => {
  const s = modelServer([{ firstWordMs: 0, text: "", status: 400 }]);
  await assert.rejects(anthropicCreate("k", s.fetchImpl, 30)(ask));
  await sleep(60);
  assert.equal(s.seen.length, 1);
});

test("if the first fails after the second went out, the second still answers", async () => {
  let calls = 0;
  const good = modelServer([{ firstWordMs: 5, text: "第二个" }]);
  const fetchImpl = (async (url: string, init: any) => {
    if (++calls > 1) return good.fetchImpl(url, init);
    await sleep(60);
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }), { status: 400, headers: { "content-type": "application/json", "x-should-retry": "false" } });
  }) as typeof fetch;
  const res: any = await anthropicCreate("k", fetchImpl, 20)(ask);
  assert.equal(textOf(res), "第二个");
});

function modelsSent(server: { fetchImpl: typeof fetch }) {
  const models: string[] = [];
  const fetchImpl = ((url: any, init: any) => { models.push(JSON.parse(init.body).model); return server.fetchImpl(url, init); }) as typeof fetch;
  return { models, fetchImpl };
}

test("the second request goes to the other model, and the record says which one answered", async () => {
  const s = modelServer([{ firstWordMs: 5000, text: "慢的" }, { firstWordMs: 5, text: "快的" }]), m = modelsSent(s);
  const res: any = await anthropicCreate("k", m.fetchImpl, 40, "fallback-model")(ask);
  assert.equal(textOf(res), "快的");
  assert.deepEqual(m.models, ["x", "fallback-model"]);
  assert.equal(res.http.hedgeWon, "second");
});

test("the first model is still accepted if it starts writing first", async () => {
  const s = modelServer([{ firstWordMs: 60, restMs: 20, text: "第一个" }, { firstWordMs: 5000, text: "第二个" }]), m = modelsSent(s);
  const res: any = await anthropicCreate("k", m.fetchImpl, 30, "fallback-model")(ask);
  assert.equal(textOf(res), "第一个");
  assert.equal(res.http.hedgeWon, "first");
});

test("a prompt answer never touches the other model", async () => {
  const s = modelServer([{ firstWordMs: 5, text: "好" }]), m = modelsSent(s);
  const res: any = await anthropicCreate("k", m.fetchImpl, 200, "fallback-model")(ask);
  assert.deepEqual(m.models, ["x"]);
  assert.equal(res.http.hedgeWon, undefined);
});

test("callers that name no other model retry the same one", async () => {
  const s = modelServer([{ firstWordMs: 5000, text: "慢的" }, { firstWordMs: 5, text: "快的" }]), m = modelsSent(s);
  await anthropicCreate("k", m.fetchImpl, 40)(ask);
  assert.deepEqual(m.models, ["x", "x"]);
});

test("the usage line keeps which request answered, only when there were two", () => {
  const meter = new UsageMeter();
  meter.attempt(10, "end_turn", {}, { statuses: [200], hedged: true, hedgeWon: "second" });
  meter.attempt(10, "end_turn", {}, { statuses: [200] });
  const [a, b] = meter.timing().attempts;
  assert.equal(a!.hedgeWon, "second");
  assert.equal(b!.hedgeWon, undefined);
});

// ---- speak-while-writing, step 0: numbers only, nothing is spoken differently ----
test("the first sentence is timed when something follows it, not when the answer ends", async () => {
  const s = modelServer([{ firstWordMs: 5, restMs: 1500, text: "第一句。第二" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 5000)(ask);
  assert.ok(res.http.firstSentenceMs < 1200, `timed at ${res.http.firstSentenceMs}`);
});

test("a one-sentence answer is timed at its end", async () => {
  const s = modelServer([{ firstWordMs: 5, restMs: 120, text: "好的。" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 5000)(ask);
  assert.ok(res.http.firstSentenceMs >= 100, `timed at ${res.http.firstSentenceMs}`);
});

test("a lone sentence before a tool would not be spoken, so it has no time", async () => {
  const s = modelServer([{ firstWordMs: 5, text: "我查一下。", stop: "tool_use" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 5000)(ask);
  assert.equal(res.http.firstSentenceMs, undefined);
});

test("a stalled call's first sentence counts from when the call started", async () => {
  const s = modelServer([{ firstWordMs: 5000, text: "慢的。后面" }, { firstWordMs: 5, text: "快的。后面" }]);
  const res: any = await anthropicCreate("k", s.fetchImpl, 80)(ask);
  assert.equal(textOf(res), "快的。后面");
  assert.ok(res.http.firstSentenceMs >= 70, `timed at ${res.http.firstSentenceMs}`);
});

test("a sentence is not written until something follows it, and blank lines are not sentences", () => {
  assert.equal(firstSentenceWritten("第一句"), false);
  assert.equal(firstSentenceWritten("第一句。"), false);
  assert.equal(firstSentenceWritten("第一句。第"), true);
  assert.equal(firstSentenceWritten("\n\n第一句"), false);
  assert.equal(firstSentenceWritten("job_tracker.csv 改"), false);
});

test("before a tool, the last sentence is never counted as spoken", () => {
  assert.deepEqual(earlyReadStats("我查一下。", "tool_use"), { preToolSentences: 1, falseClaimsHeld: 0 });
  assert.deepEqual(earlyReadStats("已经改好了。", "tool_use"), { preToolSentences: 1, falseClaimsHeld: 0 });
  assert.deepEqual(earlyReadStats("已经改好了。我再查一下。", "tool_use"), { preToolSentences: 2, falseClaimsHeld: 1 });
  assert.deepEqual(earlyReadStats("已经改好了。", "end_turn"), { falseClaimsHeld: 1 });
  assert.deepEqual(earlyReadStats("", "tool_use"), { preToolSentences: 0, falseClaimsHeld: 0 });
});

test("the usage line and report carry the new numbers and old records still read", () => {
  const meter = new UsageMeter();
  meter.attempt(10, "end_turn", { output_tokens: 300 }, { statuses: [200], firstSentenceMs: 7 });
  meter.earlyRead({ falseClaimsHeld: 1 });
  const t = meter.timing();
  assert.equal(t.attempts[0]!.firstSentenceMs, 7);
  const base = { routeMs: 50, queueMs: 2, buildMs: 3, tools: [], afterMs: 0, remainderMs: 0 };
  const noTool = (out: number, firstSentenceMs?: number, earlyRead?: any) => ({ timing: { ...base, attempts: [{ ms: 40, inTotal: 1, out, outcome: "end_turn" as const, ...(firstSentenceMs != null ? { firstSentenceMs } : {}) }], ...(earlyRead ? { earlyRead } : {}) } });
  const table = timingTable([
    noTool(300, 10, { falseClaimsHeld: 1 }),
    noTool(20, 30, { falseClaimsHeld: 0, live: true }), // a change is in play: the design wouldn't read early
    noTool(20), // an older record
    { timing: { ...base, attempts: [{ ms: 9, inTotal: 1, out: 5, outcome: "tool_use" as const, firstSentenceMs: 4 }, { ms: 9, inTotal: 1, out: 5, outcome: "end_turn" as const }], earlyRead: { preToolSentences: 2, falseClaimsHeld: 0 } } },
  ]);
  assert.deepEqual(table.firstSentence, { n: 1, median: 15, p90: 15, max: 15 });
  assert.deepEqual(table.earlyRead, { noToolTurns: 3, longReplies: 1, multiSentenceBeforeTool: 1, falseClaimsHeld: 1, liveTurns: 1 });
});

test("67 1a: the conversation page's browser-recognition numbers are no longer written; old rows with them still read and count", async () => {
  const row = cleanVoiceRow({ source: "voice", outcome: "barge_stop", bargeTurn: true, draftStarts: 1, draftResults: 3, draftFirstMs: 420, draftError: "no-speech", draftText: "停一下" });
  assert.deepEqual(row, { source: "voice", outcome: "barge_stop", bargeTurn: true });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "voice-diag-old-"));
  try {
    const old = { at: "2026-12-01T10:00:00.000Z", source: "voice", outcome: "ok", endBy: "auto", speechEndToFirstSoundMs: 3000, endWaitMs: 2500, draftStarts: 2, draftResults: 5, draftFirstMs: 420, draftError: "network" };
    await fs.mkdir(path.join(dir, "voice-diag"));
    await fs.writeFile(path.join(dir, "voice-diag", "2026-12-01.jsonl"), JSON.stringify(old) + "\n");
    const rows = await readVoiceRows(dir, ["2026-12-01"]);
    assert.deepEqual(rows, [old]);
    assert.equal(firstSoundTable(rows).auto.median, 3000);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
