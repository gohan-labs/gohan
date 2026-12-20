import { test } from "node:test";
import assert from "node:assert/strict";
const { VoiceTiming }: any = await import("../src/web/" + "voiceTiming.js");
const { CloudTtsProvider, BrowserTtsProvider }: any = await import("../src/web/" + "voice.js");

test("voice timings separate capture/STT/turn/fetch/actual first sound/playback, without text or identifiers", () => {
  let now = 0;
  const meter = new VoiceTiming({ clock: () => now });
  const t = meter.begin("voice");
  now = 20; t.mark("captureReady"); now = 25; t.mark("sttStart"); now = 125; t.mark("sttEnd");
  now = 130; t.mark("turnStart"); now = 1130; t.mark("responseEnd"); t.mark("replyReady");
  now = 1140; t.mark("ttsStart"); t.onTtsEvent("cloud_fetch_start"); now = 1240; t.onTtsEvent("cloud_fetch_end");
  assert.equal(meter.snapshot().length, 0, "fetch completion cannot invent first sound");
  now = 1290; t.onTtsEvent("cloud_start"); now = 1350; t.onTtsEvent("cloud_start"); // buffering resumes: keep FIRST start
  now = 2290; t.onTtsEvent("cloud_end"); t.finish();
  const [r] = meter.snapshot();
  assert.equal(r.captureMs, 20); assert.equal(r.sttMs, 100); assert.equal(r.turnMs, 1000);
  assert.equal(r.replyToFirstSoundMs, 160); assert.equal(r.sendToFirstSoundMs, 1290); assert.equal(r.playbackMs, 1000);
  assert.deepEqual(r.fetches, [{ ms: 100, outcome: "ok" }]); assert.equal(r.firstSoundTargetMet, true);
  assert.equal(meter.summary().firstSound.median, 160);
});

test("missing audio, watchdog failure, cancellation and server timeout never become fast successes", () => {
  let now = 0; const meter = new VoiceTiming({ clock: () => now });
  for (const event of [null, "browser_timeout", "tts_cancelled"]) {
    const t = meter.begin(); t.mark("replyReady"); t.mark("ttsStart"); if (event) t.onTtsEvent(event); now += 10; t.finish();
  }
  const t = meter.begin(); t.mark("replyReady"); t.mark("ttsStart"); t.flag("turn_timeout"); t.onTtsEvent("cloud_start"); t.onTtsEvent("cloud_end"); t.finish();
  assert.equal(meter.summary().successfulTimed, 0);
  assert.deepEqual(meter.snapshot().map((r: any) => r.outcome), ["no_sound", "tts_error", "stopped", "turn_timeout"]);
  assert.ok(meter.snapshot().every((r: any) => r.firstSoundTargetMet === null));
  assert.equal(meter.snapshot()[0].replyToFirstSoundMs, null);
});

test("fallback includes failed cloud wait; stale callbacks cannot mutate a newer row; storage is bounded and copies detached", () => {
  let now = 0; const meter = new VoiceTiming({ clock: () => now, limit: 2 });
  const old = meter.begin(); old.mark("replyReady"); old.mark("ttsStart"); old.onTtsEvent("cloud_fetch_start");
  now = 6000; old.onTtsEvent("cloud_fetch_error"); old.onTtsEvent("fallback");
  now = 6100; old.onTtsEvent("browser_start"); now = 6200; old.onTtsEvent("browser_end"); old.finish();
  const r = meter.snapshot()[0]; assert.equal(r.fallback, true); assert.equal(r.firstSoundProvider, "browser"); assert.equal(r.replyToFirstSoundMs, 6100); assert.equal(r.firstSoundTargetMet, false);
  const fresh = meter.begin("synthetic"); old.onTtsEvent("cloud_start"); old.finish("ok");
  fresh.mark("replyReady"); fresh.mark("ttsStart"); fresh.onTtsEvent("cloud_start"); fresh.onTtsEvent("cloud_end"); fresh.finish();
  assert.equal(meter.summary().syntheticExcluded, 1);
  const secret = meter.begin("SECRET_WORDS"); secret.mark("SECRET_WORDS"); secret.onTtsEvent("SECRET_WORDS"); secret.finish("SECRET_WORDS");
  assert.equal(meter.snapshot().length, 2); assert.equal(JSON.stringify(meter.snapshot()).includes("SECRET"), false);
  const copy = meter.snapshot(); copy[0].outcome = "tampered"; assert.notEqual(meter.snapshot()[0].outcome, "tampered");
});

test("real TTS provider events use playing rather than play() resolution, and late generations stay isolated", async (ctx) => {
  const saved = { fetch: globalThis.fetch, Audio: (globalThis as any).Audio, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  ctx.after(() => { globalThis.fetch = saved.fetch; (globalThis as any).Audio = saved.Audio; URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; });
  const pending: (() => void)[] = [], audios: any[] = [];
  (globalThis as any).fetch = (_u: string, opts: any) => new Promise((resolve) => pending.push(() => resolve({ ok: true, blob: async () => JSON.parse(opts.body).text })));
  (URL as any).createObjectURL = (b: string) => b; URL.revokeObjectURL = () => {};
  (globalThis as any).Audio = class { constructor(public src: string) { audios.push(this); } play() { return Promise.resolve(); } pause() {} };
  let now = 0; const meter = new VoiceTiming({ clock: () => now });
  const provider = new CloudTtsProvider({ speak: async () => {}, cancel() {} });
  const a = meter.begin(); a.mark("replyReady"); a.mark("ttsStart"); const p1 = provider.speakAll(["OLD_SECRET"], a.onTtsEvent);
  now = 10; provider.cancel(); const b = meter.begin(); b.mark("replyReady"); b.mark("ttsStart"); const p2 = provider.speakAll(["NEW_SECRET"], b.onTtsEvent);
  now = 60; pending[1]!(); await new Promise((r) => setImmediate(r));
  assert.equal(meter.snapshot().length, 1); assert.equal(audios.length, 1); // new play() resolved, no sound yet
  now = 90; audios[0].onplaying(); now = 200; audios[0].onended(); await p2; b.finish();
  now = 300; pending[0]!(); await p1;
  assert.equal(audios.length, 1); assert.equal(meter.snapshot()[1].replyToFirstSoundMs, 80);
  assert.equal(meter.snapshot()[0].outcome, "stopped"); assert.equal(JSON.stringify(meter.snapshot()).includes("SECRET"), false);
});

test("cloud failure is measured through actual browser fallback events, and observer exceptions cannot break speech", async (ctx) => {
  const saved = { fetch: globalThis.fetch, window: (globalThis as any).window, utterance: (globalThis as any).SpeechSynthesisUtterance };
  ctx.after(() => { globalThis.fetch = saved.fetch; (globalThis as any).window = saved.window; (globalThis as any).SpeechSynthesisUtterance = saved.utterance; });
  let utterance: any;
  (globalThis as any).window = { speechSynthesis: { speak: (u: any) => { utterance = u; }, cancel() {} } };
  (globalThis as any).SpeechSynthesisUtterance = class { constructor(public text: string) {} };
  (globalThis as any).fetch = async () => ({ ok: false, status: 503 });
  let now = 0; const meter = new VoiceTiming({ clock: () => now });
  const t = meter.begin(); t.mark("replyReady"); t.mark("ttsStart");
  const provider = new CloudTtsProvider(new BrowserTtsProvider());
  const p = provider.speakAll(["PRIVATE"], t.onTtsEvent); await new Promise((r) => setImmediate(r));
  now = 200; utterance.onstart(); now = 400; utterance.onend(); await p; t.finish();
  assert.equal(meter.snapshot()[0].firstSoundProvider, "browser"); assert.equal(meter.snapshot()[0].fallback, true); assert.equal(meter.snapshot()[0].outcome, "ok");
  const harmless = provider.speakAll(["PRIVATE"], () => { throw new Error("observer broke"); }); await new Promise((r) => setImmediate(r)); utterance.onstart(); utterance.onend(); await harmless;
});
