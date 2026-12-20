// docs/gohan/38: speech defaults off the shutdown list and the "voice" health check. Proves: the defaults, that a setting
// the user wrote is respected, that the warnings use the one date table, and that the check reads local state only.
// Does not prove: a real OpenAI or Azure account, real dates passing on a real machine, or a real microphone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenAiSttProvider } from "../src/core/sttProvider";
import { createTtsProvider } from "../src/core/ttsProvider";
import { SHUTDOWNS, SystemVoiceByDesign, VoiceRecent, WARN_DAYS, NO_AZURE_LINE, shutdownState, statusOf, ttsChoice, voiceAlerts } from "../src/core/voiceShutdown";
import { buildHealth } from "../src/core/healthChecks";
import { Connections, fakeProviderFetch } from "../src/core/connections";
import { MemorySecrets } from "../src/core/google";

const at = (d: string) => new Date(`${d}T12:00:00`);
const KEYS = ["STT_MODEL", "TTS_PROVIDER", "TTS_MODEL", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"];
function withEnv(env: Record<string, string>, fn: () => void) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, env); fn(); }
  finally { for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
}

test("STT: unset uses gpt-transcribe; a model she set is kept, even one being shut down", () => {
  withEnv({ OPENAI_API_KEY: "o" }, () => {
    assert.equal(new OpenAiSttProvider().id(), "openai:gpt-transcribe");
    process.env.STT_MODEL = "gpt-4o-transcribe";
    assert.equal(new OpenAiSttProvider().id(), "openai:gpt-4o-transcribe");
  });
});

test("TTS: Azure key (.env) → Azure; no Azure key → the system voice, no OpenAI call; TTS_PROVIDER=openai is respected", () => {
  withEnv({ OPENAI_API_KEY: "o", AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" }, () => {
    assert.match(createTtsProvider().id(), /^azure:eastus:/);
  });
  withEnv({ OPENAI_API_KEY: "o" }, () => {
    assert.throws(() => createTtsProvider(), SystemVoiceByDesign);
    assert.deepEqual(ttsChoice(), { provider: "browser", why: "no-azure" });
    process.env.TTS_PROVIDER = "openai";
    assert.equal(createTtsProvider().id(), "openai:gpt-4o-mini-tts:onyx");
  });
});

test("shutdown dates: one table; soon within 60 days, closed from the date on, unknown models never warn", () => {
  assert.equal(new Set(SHUTDOWNS.map((s) => s.model)).size, SHUTDOWNS.length);
  assert.equal(WARN_DAYS, 60);
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2026-11-06")), null, "61 days before");
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2026-11-07"))?.daysLeft, 60);
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2026-11-08"))?.daysLeft, 59);
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2026-11-26"))?.state, "soon");
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2027-01-05"))?.state, "soon");
  assert.equal(shutdownState("gpt-4o-mini-tts", at("2027-01-06"))?.state, "closed");
  assert.equal(shutdownState("gpt-4o-transcribe", at("2026-11-26")), null, "92 days away");
  assert.equal(shutdownState("gpt-4o-transcribe", at("2026-12-28"))?.state, "soon");
  assert.equal(shutdownState("gpt-transcribe", at("2030-01-01")), null);
});

test("alerts: a model being shut down, then shut down — with what to do", () => {
  const r = new VoiceRecent();
  const stt = voiceAlerts({ OPENAI_API_KEY: "o", STT_MODEL: "whisper-1" }, r, at("2027-01-10"));
  assert.equal(stt.length, 1);
  assert.equal(stt[0]!.level, "warning");
  assert.match(stt[0]!.line, /whisper-1 将在 2027-02-26 停用（还有 47 天）/);
  assert.match(stt[0]!.line, /STT_MODEL/);
  assert.equal(voiceAlerts({ OPENAI_API_KEY: "o", STT_MODEL: "whisper-1" }, r, at("2027-02-26"))[0]!.level, "error");
  const tts = voiceAlerts({ OPENAI_API_KEY: "o", TTS_PROVIDER: "openai" }, r, at("2026-11-26"));
  assert.match(tts[0]!.line, /OpenAI 朗读模型 gpt-4o-mini-tts 将在 2027-01-06 停用/);
  assert.match(tts[0]!.line, /Azure/);
  const closed = voiceAlerts({ OPENAI_API_KEY: "o", TTS_PROVIDER: "openai" }, r, at("2027-01-06"))[0]!;
  assert.equal(closed.level, "error");
  assert.match(closed.line, /已在 2027-01-06 停用/);
  assert.deepEqual(voiceAlerts({ OPENAI_API_KEY: "o" }, r, at("2027-03-01")), [], "new defaults: nothing to warn about");
});

test("alerts: Azure 401/403 and 429, and repeated fallback to the system voice", () => {
  const env = { OPENAI_API_KEY: "o", AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" };
  const r = new VoiceRecent();
  r.ttsFailed("azure:eastus:v", 401);
  assert.match(voiceAlerts(env, r)[0]!.line, /Azure 语音拒绝了密钥（401）.*订阅/);
  r.ttsFailed("azure:eastus:v", 403);
  assert.match(voiceAlerts(env, r)[0]!.line, /（403）/);
  r.ttsFailed("azure:eastus:v", 429);
  const quota = voiceAlerts(env, r);
  assert.equal(quota.length, 1, "the 429 line covers the three fallbacks, said once");
  assert.match(quota[0]!.line, /429.*可能是免费额度（每月 50 万字）用完了，也可能是请求太多/);
  r.ttsOk("azure:eastus:v");
  assert.deepEqual(voiceAlerts(env, r), [], "a later success clears it");
  for (let i = 0; i < 2; i++) r.ttsFailed("azure:eastus:v", null);
  assert.deepEqual(voiceAlerts(env, r), [], "two timeouts are not yet a pattern");
  r.ttsFailed("azure:eastus:v", null);
  assert.match(voiceAlerts(env, r)[0]!.line, /连续 3 次朗读没成功/);
  assert.equal(statusOf(new Error("TTS request failed (429): slow down")), 429);
  assert.equal(statusOf(new Error("The operation was aborted due to timeout")), null);
});

test("review S2: an old Azure refusal goes once the key is removed or replaced", () => {
  const withKey = { OPENAI_API_KEY: "o", AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" };
  const r = new VoiceRecent();
  r.ttsFailed("azure:eastus:v", 401);
  assert.match(voiceAlerts(withKey, r)[0]!.line, /401/);
  assert.equal(voiceAlerts({ OPENAI_API_KEY: "o" }, r).some((a) => /Azure 语音拒绝/.test(a.line)), false, "key removed: Azure no longer reads replies");
  r.resetTts();
  assert.deepEqual(voiceAlerts(withKey, r), [], "a new key starts clean");
});

test("review S3: an unknown TTS_PROVIDER is named at once, with the values that work", () => {
  for (const name of ["Azure", "azur"]) {
    const a = voiceAlerts({ OPENAI_API_KEY: "o", TTS_PROVIDER: name }, new VoiceRecent());
    assert.equal(a.length, 1);
    assert.equal(a[0]!.level, "error");
    assert.match(a[0]!.line, new RegExp(`TTS_PROVIDER=${name} 不认识，可用的值是 azure / openai`));
  }
});

test("health: the voice check shows on doctor and the settings page, from local state only", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-voice-health-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: "o", AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" };
  const recent = new VoiceRecent();
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("no network in this check"); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const h = buildHealth({ dataDir: dir, grant: () => null, notion: () => null, agentSaveError: () => null, recoveries: async () => [], agentsEnabled: false,
    now: () => Date.parse("2026-11-26T12:00:00Z"), voice: { env: () => env, recent } });
  await h.refresh(true, ["voice"]);
  assert.deepEqual(h.snapshot().checks.find((c) => c.id === "voice")!.line, "语音识别和朗读检查正常");
  recent.ttsFailed("azure:eastus:v", 401);
  await h.refresh(true, ["voice"]);
  const v = h.snapshot().checks.find((c) => c.id === "voice")!;
  assert.equal(v.ok, false);
  assert.equal(v.level, "error");
  assert.match(v.line, /Azure 语音拒绝了密钥/);
  assert.equal(calls, 0, "no network call");
});

test("settings card: no Azure key says the system voice reads replies; gone once Azure or TTS_PROVIDER is set", async () => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "conn-voice-")), "connections.json");
  const note = async (env: NodeJS.ProcessEnv) => {
    const c = new Connections({ env, file, store: async () => new MemorySecrets(), fetch: fakeProviderFetch });
    await c.load();
    return { c, note: () => c.status().providers.find((p) => p.id === "azure")!.note };
  };
  const none = await note({ OPENAI_API_KEY: "o" });
  assert.equal(none.note(), NO_AZURE_LINE);
  assert.equal(NO_AZURE_LINE, "没有 Azure 密钥：回复用系统自带的声音。想要更自然的声音，可以填 Azure 密钥。");
  await none.c.connect("azure", "good-key-1234567890-abcd", "eastus");
  assert.equal(none.note(), null);
  assert.equal((await note({ AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" })).note(), null);
  assert.equal((await note({ TTS_PROVIDER: "openai" })).note(), null);
  assert.doesNotMatch(none.c.status().providers.find((p) => p.id === "openai")!.purpose, /朗读/);
});
