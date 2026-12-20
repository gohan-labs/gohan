import { test } from "node:test";
import assert from "node:assert/strict";
const { StreamSpeaker, takeBatch }: any = await import("../src/web/" + "wp1cStreamSpeech.js");
const { PcmPlayer }: any = await import("../src/web/" + "pcmPlayer.js");

// docs/gohan/15 §3 「朗读」, step 3 (the page's speaker), in Node with a stand-in AudioContext and a fake /api/tts. Nothing
// makes a sound. PROVES: the first sentence goes alone and at once, later ones are merged after the previous download;
// one player for the whole turn, ended only at end(); failures before/after sound; the caption clock; cancel. DOES NOT
// PROVE how it sounds (gaps, intonation — the author's listening test) or the page wiring (tests/e2e/wp1c_stream_ui.py).

function fakeContext() {
  const sources: any[] = [];
  let clock = 0;
  return { state: "running", frozen: false, destination: {}, sources,
    get currentTime() { if (!this.frozen) clock += 0.01; return clock; }, set currentTime(t: number) { clock = t; }, // moves as it's read, like a running context
    createBuffer: (_c: number, length: number, rate: number) => ({ duration: length / rate, length, copyToChannel() {} }),
    createBufferSource() { const s: any = { connect() {}, start(when: number) { s.when = when; sources.push(s); setTimeout(() => s.onended?.(), 0); }, stop() { s.stopped = true; } }; return s; },
    resume: async () => {} };
}
const pcm = (ms: number) => new Uint8Array(Math.round(24000 * ms / 1000) * 2).fill(7);
/** A fake /api/tts: each request's PCM arrives in `parts` chunks; `fail(i)` says how request i fails. */
function fakeTts(o: { ms?: (text: string) => number; delay?: number; fail?: (i: number) => "status" | "midstream" | null } = {}) {
  const calls: { text: string; at: number }[] = [];
  const t0 = Date.now();
  const fetchImpl = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const i = calls.length;
    calls.push({ text: body.text, at: Date.now() - t0 });
    await new Promise((r) => setTimeout(r, o.delay ?? 15));
    const how = o.fail?.(i) ?? null;
    if (how === "status") return new Response("{}", { status: 502 });
    const bytes = pcm(o.ms?.(body.text) ?? 300);
    const stream = new ReadableStream<Uint8Array>({ async start(c) {
      c.enqueue(bytes.subarray(0, bytes.length / 2));
      await new Promise((r) => setTimeout(r, 5));
      if (how === "midstream") { c.error(new Error("cut")); return; }
      c.enqueue(bytes.subarray(bytes.length / 2)); c.close();
    } });
    return new Response(stream, { headers: { "content-type": "audio/pcm;rate=24000" } });
  };
  return { calls, fetchImpl };
}
function fakeBrowser() { const said: string[] = []; return { said, cancelled: 0, async speak(t: string, observe?: (e: string) => void) { said.push(t); observe?.("browser_start"); observe?.("browser_end"); }, cancel() { this.cancelled++; } }; }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("takeBatch: at least one sentence, more while within the limit", () => {
  assert.deepEqual(takeBatch(["一二三。", "四五。", "六七八九。"], 7), [["一二三。", "四五。"], ["六七八九。"]]);
  assert.deepEqual(takeBatch(["一二。", "三四。", "五六。"], 6)[0], ["一二。", "三四。"]);
  assert.deepEqual(takeBatch(["这一句已经超过上限了。"], 3)[0], ["这一句已经超过上限了。"]);
});

test("the first sentence goes alone at once; sentences arriving during its download go as one request; one player for the turn", async () => {
  const ctx = fakeContext(), tts = fakeTts({ delay: 40 }), events: string[] = [];
  const spk = new StreamSpeaker({ ctx, fetchImpl: tts.fetchImpl, fallback: fakeBrowser(), observe: (e: string) => events.push(e), wait });
  spk.add("第一句。");
  spk.add("第二句。"); spk.add("第三句。"); // written while the first is still downloading
  await wait(10);
  assert.deepEqual(tts.calls.map((c) => c.text), ["第一句。"], "only the first sentence is requested at first");
  spk.add("第四句。");
  let ended = false; spk.done.then(() => { ended = true; });
  await wait(200);
  assert.deepEqual(tts.calls.map((c) => c.text), ["第一句。", "第二句。第三句。第四句。"]);
  assert.equal(ended, false, "the player stays open until the turn is final");
  const player = spk.player;
  await spk.end();
  assert.equal(spk.player, player, "one player for the whole turn");
  assert.ok(ctx.sources.length >= 2 && ctx.sources.every((s: any, i: number) => i === 0 || s.when >= ctx.sources[i - 1].when), "all audio scheduled on one timeline, in order");
  assert.equal(events.filter((e) => e === "cloud_start").length, 1, "first sound reported once");
  assert.ok(events.includes("cloud_end"));
});

test("a segment failing before any of its audio: it and everything after go to the browser voice; nothing is read twice", async () => {
  const ctx = fakeContext(), browser = fakeBrowser(), tts = fakeTts({ fail: (i) => (i === 1 ? "status" : null) }), events: string[] = [];
  const spk = new StreamSpeaker({ ctx, fetchImpl: tts.fetchImpl, fallback: browser, observe: (e: string) => events.push(e), wait });
  spk.add("第一句。");
  await wait(60);
  spk.add("第二句。");
  await wait(60);
  spk.add("第三句。");
  await spk.end();
  assert.deepEqual(tts.calls.map((c) => c.text), ["第一句。", "第二句。"], "after the failure no more cloud requests");
  assert.deepEqual(browser.said, ["第二句。", "第三句。"]);
  assert.ok(events.includes("fallback"));
});

test("a segment failing after its audio began is not read again, and the next one still goes to the cloud", async () => {
  const ctx = fakeContext(), browser = fakeBrowser(), tts = fakeTts({ fail: (i) => (i === 0 ? "midstream" : null) });
  const spk = new StreamSpeaker({ ctx, fetchImpl: tts.fetchImpl, fallback: browser, wait });
  spk.add("第一句。");
  await wait(60);
  spk.add("第二句。");
  await spk.end();
  assert.deepEqual(browser.said, [], "nothing re-read by the browser voice");
  assert.deepEqual(tts.calls.map((c) => c.text), ["第一句。", "第二句。"]);
});

test("caption clock: segment by segment, never ahead of the audio, all of it at the end", async () => {
  const ctx = fakeContext(), tts = fakeTts({ ms: () => 1000 });
  const spk = new StreamSpeaker({ ctx, fetchImpl: tts.fetchImpl, fallback: fakeBrowser(), wait });
  spk.add("一二三四。"); // 5 characters, 1 s of audio
  await wait(60);
  spk.add("五六七八九。"); // 6 characters, 1 s
  await wait(80);
  ctx.frozen = true;
  const start = spk.player.startAt;
  ctx.currentTime = start + 0.5;
  assert.equal(spk.spokenChars(), 2, "half of the first segment");
  ctx.currentTime = start + 1.5;
  assert.equal(spk.spokenChars(), 5 + 3, "first in full, half of the second");
  ctx.currentTime = start + 5;
  assert.equal(spk.spokenChars(), 11);
  ctx.frozen = false;
  await spk.end();
  assert.equal(spk.spokenChars(), [...spk.text].length);
});

test("cancel: silent at once, no more requests, the browser voice cancelled, done resolves", async () => {
  const ctx = fakeContext(), browser = fakeBrowser(), tts = fakeTts({ delay: 30 }), events: string[] = [];
  const spk = new StreamSpeaker({ ctx, fetchImpl: tts.fetchImpl, fallback: browser, observe: (e: string) => events.push(e), wait });
  spk.add("第一句。");
  await wait(80);
  spk.cancel();
  spk.add("第二句。");
  await spk.done;
  assert.equal(tts.calls.length, 1);
  assert.equal(browser.cancelled, 1);
  assert.ok(events.includes("tts_cancelled"));
  const quiet = new StreamSpeaker({ ctx: fakeContext(), fetchImpl: tts.fetchImpl, fallback: fakeBrowser(), observe: (e: string) => events.push(e), wait });
  events.length = 0; quiet.cancel(false);
  assert.deepEqual(events, [], "a quiet cancel leaves the timing row open (a refusal goes on to speak)");
});

test("PcmPlayer.currentTime counts played audio only: a gap after the network ran dry is not counted", () => {
  const ctx = fakeContext(); ctx.frozen = true;
  const p = new PcmPlayer(ctx, { setTimer: () => 0, clearTimer: () => {} });
  p.write(pcm(500)); // starts at 0.01, plays 0.5 s
  ctx.currentTime = 3; // ran dry for ~2.5 s
  p.segmentEnd(); p.write(pcm(500)); p.segmentEnd(); // the next segment starts at 3.01
  ctx.currentTime = 3.21;
  assert.ok(Math.abs(p.currentTime - 0.7) < 1e-6, `got ${p.currentTime}`);
  assert.ok(Math.abs(p.writtenSec - 1.0) < 1e-6);
});
