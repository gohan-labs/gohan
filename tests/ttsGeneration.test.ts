import { test } from "node:test";
import assert from "node:assert/strict";

// Regression (found in the V2 design review, 2026-10-29): a typed interruption while the old
// reply's TTS was still fetching → the new speakAll reset `_cancelled`, and the old clip played
// over the new turn. Each speakAll is now a generation; only the newest may make a sound.

test("a stale TTS clip (cancelled mid-fetch, then a new reply started) never plays", async () => {
  const played: string[] = [];
  const pending: ((v: any) => void)[] = [];
  (globalThis as any).fetch = (_u: string, o: any) => new Promise((res) => pending.push(() => res({ ok: true, blob: async () => JSON.parse(o.body).text })));
  (globalThis as any).URL.createObjectURL = (b: string) => b;
  (globalThis as any).URL.revokeObjectURL = () => {};
  (globalThis as any).Audio = class { src: string; onplaying: any; onended: any; onerror: any; constructor(u: string) { this.src = u; } play() { played.push(this.src); setTimeout(() => this.onended?.(), 0); return Promise.resolve(); } pause() {} };
  const { CloudTtsProvider }: any = await import("../src/web/" + "voice.js"); // browser module, untyped
  const tts = new CloudTtsProvider({ speak: async () => {}, cancel() {} });
  const old = tts.speakAll(["旧回答"]); // fetch in flight
  tts.cancel(); // the author types
  const fresh = tts.speakAll(["新回答"]); // the new turn speaks
  pending[0]!(null); // the OLD fetch completes late
  pending[1]!(null);
  await Promise.all([old, fresh]);
  assert.deepEqual(played, ["新回答"]);
});
