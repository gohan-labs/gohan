import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAiTtsProvider } from "../src/core/ttsProvider";
const { PcmPlayer }: any = await import("../src/web/" + "pcmPlayer.js");
const { CloudTtsProvider }: any = await import("../src/web/" + "voice.js");

// A stand-in AudioContext: records what's scheduled, with a clock the test moves. Nothing here makes a sound.
function fakeContext() {
  const sources: any[] = [];
  let clock = 0;
  return { state: "running", frozen: false, destination: {}, sources,
    get currentTime() { if (!this.frozen) clock += 0.005; return clock; }, // moves as it's polled, like a running context
    set currentTime(t: number) { clock = t; },
    createBuffer: (_c: number, length: number, rate: number) => { const data = new Float32Array(length); return { duration: length / rate, length, data, copyToChannel(from: Float32Array) { data.set(from); } }; },
    createBufferSource() { const s: any = { connect() {}, start(when: number) { s.when = when; sources.push(s); }, stop() { s.stopped = true; } }; return s; },
    resume: async () => {} };
}
const pcm = (ms: number, value = 1000, rate = 24000) => { const n = Math.round(rate * ms / 1000), out = new Uint8Array(n * 2), v = new DataView(out.buffer); for (let i = 0; i < n; i++) v.setInt16(i * 2, value, true); return out; };
const sync = { setTimer: (fn: () => void) => { queueMicrotask(fn); return 0 as any; }, clearTimer: () => {} };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("playback starts once a little audio is buffered, not after the download", async () => {
  const ctx = fakeContext(), p = new PcmPlayer(ctx, sync);
  let playing = 0; p.onplaying = () => playing++;
  p.write(pcm(50));
  assert.equal(ctx.sources.length, 0, "too little to start");
  assert.equal(p.started, false);
  p.write(pcm(100));
  assert.equal(ctx.sources.length, 1);
  assert.equal(p.started, true);
  await tick();
  assert.equal(playing, 1);
  p.write(pcm(100));
  assert.ok(Math.abs(ctx.sources[1].when - (ctx.sources[0].when + 0.15)) < 1e-9, "chunks play back to back");
  await tick();
  assert.equal(playing, 1, "onplaying fires once");
});

test("first sound follows the audio clock: a context that hasn't started isn't reported as playing", async () => {
  const ctx = fakeContext(); ctx.frozen = true;
  const timers: (() => void)[] = [];
  const p = new PcmPlayer(ctx, { setTimer: (fn: () => void) => { timers.push(fn); return timers.length as any; }, clearTimer: () => {} });
  let playing = 0; p.onplaying = () => playing++;
  p.write(pcm(200));
  assert.equal(p.started, true, "scheduled");
  for (let i = 0; i < 20; i++) timers.shift()?.();
  assert.equal(playing, 0, "the clock hasn't reached the start: nothing is audible yet");
  ctx.frozen = false; ctx.currentTime = 1;
  timers.shift()?.();
  assert.equal(playing, 1);
});

test("a sample split across two network chunks stays intact", () => {
  const ctx = fakeContext(), p = new PcmPlayer(ctx, sync);
  const bytes = pcm(200, 12345);
  p.write(bytes.subarray(0, 4801)); // an odd length ends mid-sample
  p.write(bytes.subarray(4801));
  p.end();
  const heard = ctx.sources.flatMap((s) => [...s.buffer.data]);
  assert.equal(heard.length, bytes.length / 2);
  assert.ok(heard.every((x) => Math.abs(x - 12345 / 32768) < 1e-6), "no sample was garbled");
});

test("a late chunk never overlaps what is playing; duration is unknown until the end", () => {
  const ctx = fakeContext(), p = new PcmPlayer(ctx, sync);
  p.write(pcm(150));
  assert.equal(p.duration, Infinity);
  ctx.currentTime = 5; // the network stalled long enough to run dry
  p.write(pcm(100));
  assert.ok(ctx.sources[1].when >= 5, "scheduled from now, not in the past");
  p.end();
  assert.ok(Math.abs(p.duration - 0.25) < 1e-9);
});

test("the end fires once, even if a source's onended never does; pause silences everything and stays quiet", async () => {
  const ctx = fakeContext(), p = new PcmPlayer(ctx, sync);
  let ended = 0; p.onended = () => ended++;
  p.write(pcm(200)); p.end();
  await tick(); await tick();
  assert.equal(ended, 1, "the backstop timer ended it");
  ctx.sources[0].onended?.();
  assert.equal(ended, 1);
  const q = new PcmPlayer(ctx, sync);
  let endedQ = 0; q.onended = () => endedQ++;
  q.write(pcm(200));
  q.pause();
  assert.equal(ctx.sources.at(-1).stopped, true);
  q.write(pcm(200)); q.end();
  await tick();
  assert.equal(endedQ, 0, "a paused player never reports a natural end");
});

test("an end with audio too short to have started still plays it", () => {
  const ctx = fakeContext(), p = new PcmPlayer(ctx, sync);
  p.write(pcm(40)); p.end();
  assert.equal(ctx.sources.length, 1);
});

// ---- the page's provider, against a controllable stream ----
function streamResponse(status = 200, type = "audio/pcm;rate=24000") {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  return { ctrl, response: new Response(body, { status, headers: { "content-type": type } }) };
}
function setup(ctx: any, t: any, response: Response | Promise<Response>) {
  const saved = { fetch: globalThis.fetch, AudioContext: (globalThis as any).AudioContext };
  t.after(() => { globalThis.fetch = saved.fetch; (globalThis as any).AudioContext = saved.AudioContext; });
  const calls: any[] = [];
  (globalThis as any).AudioContext = function () { return ctx; };
  globalThis.fetch = (async (_u: string, init: any) => { calls.push(init); return response; }) as any;
  const spoken: string[] = [];
  const tts = new CloudTtsProvider({ speak: async (text: string) => { spoken.push(text); }, cancel() {} });
  const events: string[] = [];
  return { tts, spoken, events, calls, observe: (e: string) => events.push(e) };
}

test("streaming: sound begins before the download finishes", async (t) => {
  const ctx = fakeContext(), s = streamResponse(), e = setup(ctx, t, s.response);
  let settled = false;
  const speaking = e.tts.speakAll(["你好"], e.observe).then(() => { settled = true; });
  s.ctrl.enqueue(pcm(200));
  for (let i = 0; i < 40 && !e.events.includes("cloud_start"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(e.events.includes("cloud_start"), e.events.join());
  assert.equal(e.events.includes("cloud_fetch_end"), false, "still downloading");
  assert.equal(JSON.parse(e.calls[0].body).stream, true);
  s.ctrl.close();
  for (const src of ctx.sources) src.onended?.();
  await speaking;
  assert.ok(settled);
  assert.deepEqual(e.events, ["cloud_fetch_start", "cloud_start", "cloud_fetch_end", "cloud_end"]);
  assert.deepEqual(e.spoken, [], "no fallback");
});

test("streaming: a failure before any sound falls back to the browser voice", async (t) => {
  const ctx = fakeContext(), s = streamResponse(), e = setup(ctx, t, s.response);
  const speaking = e.tts.speakAll(["你好"], e.observe);
  await new Promise((r) => setTimeout(r, 10));
  s.ctrl.error(new Error("network"));
  await speaking;
  assert.deepEqual(e.spoken, ["你好"]);
  assert.ok(e.events.includes("fallback"));
});

test("streaming: an empty stream falls back too", async (t) => {
  const ctx = fakeContext(), s = streamResponse(), e = setup(ctx, t, s.response);
  const speaking = e.tts.speakAll(["你好"], e.observe);
  await new Promise((r) => setTimeout(r, 10));
  s.ctrl.close();
  await speaking;
  assert.deepEqual(e.spoken, ["你好"]);
});

test("streaming: a failure after sound began never says the reply twice", async (t) => {
  const ctx = fakeContext(), s = streamResponse(), e = setup(ctx, t, s.response);
  const speaking = e.tts.speakAll(["你好"], e.observe);
  s.ctrl.enqueue(pcm(200));
  for (let i = 0; i < 40 && !ctx.sources.length; i++) await new Promise((r) => setTimeout(r, 5));
  s.ctrl.error(new Error("network"));
  await new Promise((r) => setTimeout(r, 10));
  for (const src of ctx.sources) src.onended?.();
  await speaking;
  assert.deepEqual(e.spoken, [], "no second reading");
  assert.ok(e.events.includes("cloud_error"), e.events.join());
  assert.equal(e.events.includes("fallback"), false);
});

test("streaming: Stop silences it, aborts the request and doesn't fall back", async (t) => {
  const ctx = fakeContext(), s = streamResponse(), e = setup(ctx, t, s.response);
  const speaking = e.tts.speakAll(["你好"], e.observe);
  s.ctrl.enqueue(pcm(200));
  for (let i = 0; i < 40 && !ctx.sources.length; i++) await new Promise((r) => setTimeout(r, 5));
  e.tts.cancel();
  await speaking;
  assert.equal(e.calls[0].signal.aborted, true);
  assert.equal(ctx.sources[0].stopped, true);
  assert.deepEqual(e.spoken, []);
});

test("streaming: a blocked audio context falls back rather than staying silent", async (t) => {
  const ctx = fakeContext(); ctx.state = "suspended";
  const s = streamResponse(), e = setup(ctx, t, s.response);
  const speaking = e.tts.speakAll(["你好"], e.observe);
  await speaking;
  assert.deepEqual(e.spoken, ["你好"]);
});

test("the server's refusal, and a non-streaming answer, still work", async (t) => {
  const ctx = fakeContext(), e = setup(ctx, t, new Response("{}", { status: 503 }));
  await e.tts.speakAll(["你好"], e.observe);
  assert.deepEqual(e.spoken, ["你好"]);
});

// ---- the server's provider ----
function upstream(chunks: Uint8Array[], { hang = false, ok = true } = {}) {
  let captured: any;
  const fetchImpl = async (_u: string, init: any) => {
    captured = init;
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(x); if (!hang) c.close(); } });
    return { ok, status: ok ? 200 : 500, text: async () => "boom", arrayBuffer: async () => new ArrayBuffer(0), body };
  };
  return { fetchImpl, init: () => captured };
}

test("openStream asks for PCM and returns the first chunk once it has arrived", async () => {
  const u = upstream([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
  const s = await new OpenAiTtsProvider({ apiKey: "k", fetchImpl: u.fetchImpl }).openStream("你好");
  assert.equal(JSON.parse(u.init().body).response_format, "pcm");
  assert.deepEqual([...s.first], [1, 2]);
  assert.match(s.mime, /^audio\/pcm;rate=24000/);
  const rest: number[] = [];
  for await (const c of s.rest) rest.push(...c);
  assert.deepEqual(rest, [3, 4]);
});

test("openStream fails before any audio, so the page can still fall back", async () => {
  const provider = (u: any, timeoutMs = 50) => new OpenAiTtsProvider({ apiKey: "k", fetchImpl: u.fetchImpl, timeoutMs });
  await assert.rejects(provider(upstream([], { ok: false })).openStream("x"), /500/);
  await assert.rejects(provider(upstream([])).openStream("x"), /empty/);
  await assert.rejects(provider(upstream([], { hang: true })).openStream("x"), /stopped/);
});

test("openStream ends a stream that stalls, and the page going away stops it", async () => {
  const stalled = await new OpenAiTtsProvider({ apiKey: "k", timeoutMs: 40, fetchImpl: upstream([new Uint8Array([1])], { hang: true }).fetchImpl }).openStream("x");
  await assert.rejects((async () => { for await (const _ of stalled.rest) {} })(), /stopped/);
  const u = upstream([new Uint8Array([1])], { hang: true });
  const s = await new OpenAiTtsProvider({ apiKey: "k", timeoutMs: 5000, fetchImpl: u.fetchImpl }).openStream("x");
  s.abort();
  assert.equal(u.init().signal.aborted, true);
  await assert.rejects((async () => { for await (const _ of s.rest) {} })(), /stopped/);
});
