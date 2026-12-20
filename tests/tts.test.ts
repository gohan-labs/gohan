import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureTtsProvider, OpenAiTtsProvider, TTS_TIMEOUT_MS, azureSsml, createTtsProvider } from "../src/core/ttsProvider";

test("OpenAiTtsProvider posts text + model + voice to /audio/speech and returns audio bytes", async () => {
  let captured: any = null;
  const fetchImpl = async (url: string, init: any) => {
    captured = { url, init };
    return { ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
  };
  const provider = new OpenAiTtsProvider({ apiKey: "sk-test", model: "gpt-4o-mini-tts", voice: "onyx", fetchImpl });
  const out = await provider.synthesize("Welcome back — let's keep this sharp.");

  assert.ok(Buffer.isBuffer(out.audio) && out.audio.length === 4, "returns the audio buffer");
  assert.equal(out.mime, "audio/mpeg");
  assert.match(captured.url, /openai\.com\/v1\/audio\/speech/);
  assert.equal(captured.init.headers.Authorization, "Bearer sk-test");
  const body = JSON.parse(captured.init.body);
  assert.equal(body.model, "gpt-4o-mini-tts");
  assert.equal(body.voice, "onyx");
  assert.equal(body.response_format, "mp3");
  assert.match(body.input, /Welcome back/);
  assert.equal(provider.id(), "openai:gpt-4o-mini-tts:onyx");
});

test("a per-call voice overrides the default", async () => {
  let body: any = null;
  const fetchImpl = async (_u: string, init: any) => { body = JSON.parse(init.body); return { ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new ArrayBuffer(0); } }; };
  const provider = new OpenAiTtsProvider({ apiKey: "sk-test", voice: "onyx", fetchImpl });
  await provider.synthesize("hi", { voice: "nova" });
  assert.equal(body.voice, "nova");
});

test("OpenAiTtsProvider surfaces API errors (so the browser can fall back)", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, async text() { return "bad key"; }, async arrayBuffer() { return new ArrayBuffer(0); } });
  const provider = new OpenAiTtsProvider({ apiKey: "sk-test", fetchImpl });
  await assert.rejects(() => provider.synthesize("hi"), /401/);
});

test("OpenAiTtsProvider requires a key", () => {
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.throws(() => new OpenAiTtsProvider({}), /OPENAI_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  }
});

// OpenAI's speech endpoint has taken 17–40 s; the 20 s wait meant silence (the author heard nothing). The server
// now gives up after 6 s by default so the browser's own voice speaks instead.
test("a slow speech service fails within the (short) timeout → the browser voice takes over", async () => {
  const hang = (_url: string, init: any) => new Promise<any>((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
  const t0 = Date.now();
  await assert.rejects(new OpenAiTtsProvider({ apiKey: "k", fetchImpl: hang, timeoutMs: 50 }).synthesize("你好"));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(TTS_TIMEOUT_MS, 6000, "the default wait is 6 s");
});

const pcmResponse = (chunks: Uint8Array[]) => ({ ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new ArrayBuffer(0); },
  body: new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }) });

test("Azure streams PCM from the regional endpoint with the key in its own header", async () => {
  let captured: any = null;
  const fetchImpl = async (url: string, init: any) => { captured = { url, init }; return pcmResponse([new Uint8Array([1, 2]), new Uint8Array([3])]); };
  const provider = new AzureTtsProvider({ apiKey: "k", region: "eastus", voice: "zh-CN-YunyiMultilingualNeural", fetchImpl });
  const stream = await provider.openStream("你好");
  const rest: number[] = [];
  for await (const chunk of stream.rest) rest.push(...chunk);
  assert.deepEqual([...stream.first], [1, 2]);
  assert.deepEqual(rest, [3]);
  assert.equal(stream.mime, "audio/pcm;rate=24000", "the rate and format the browser player already takes");
  assert.equal(captured.url, "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.equal(captured.init.headers["Ocp-Apim-Subscription-Key"], "k");
  assert.equal(captured.init.headers["X-Microsoft-OutputFormat"], "raw-24khz-16bit-mono-pcm");
  assert.match(captured.init.body, /<voice name="zh-CN-YunyiMultilingualNeural">你好<\/voice>/);
  assert.equal(provider.id(), "azure:eastus:zh-CN-YunyiMultilingualNeural");
});

test("text from an email cannot add SSML: no voice switch, no silence, no broken request", () => {
  const out = azureSsml(`</voice><break time="60s"/>Tom & "Jerry's"\u0000`, "zh-CN-YunyiMultilingualNeural");
  assert.equal((out.match(/<voice /g) ?? []).length, 1);
  assert.doesNotMatch(out, /<break/);
  assert.match(out, /&lt;\/voice&gt;&lt;break time=&quot;60s&quot;\/&gt;Tom &amp; &quot;Jerry&apos;s&quot; <\/voice>/);
});

test("a voice that is not a voice name never reaches the SSML", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return pcmResponse([new Uint8Array([1])]); };
  const provider = new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl });
  await assert.rejects(provider.openStream("hi", { voice: 'x"><break time="60s"/>' }), /invalid Azure voice/);
  await assert.rejects(provider.openStream("hi", { voice: "onyx" }), /invalid Azure voice/, "an OpenAI voice name is a mistake here, not a request");
  await assert.rejects(provider.synthesize("hi", { voice: "onyx" }), /invalid Azure voice/);
  assert.equal(called, false);
});

test("a region cannot change the host the key is sent to", () => {
  assert.throws(() => new AzureTtsProvider({ apiKey: "k", region: "evil.example/#" }), /AZURE_SPEECH_REGION/);
  assert.throws(() => new AzureTtsProvider({ apiKey: "k", region: "" }), /AZURE_SPEECH_REGION/);
});

test("Azure failing before any sound rejects, so the browser voice speaks", async () => {
  const denied = async () => ({ ok: false, status: 401, async text() { return "bad key"; }, async arrayBuffer() { return new ArrayBuffer(0); } });
  await assert.rejects(new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl: denied }).openStream("hi"), /401/);
  await assert.rejects(new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl: async () => pcmResponse([]) }).openStream("hi"), /empty/);
  const hang = (_url: string, init: any) => new Promise<any>((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const t0 = Date.now();
  await assert.rejects(new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl: hang, timeoutMs: 50 }).openStream("hi"));
  assert.ok(Date.now() - t0 < 1000);
});

test("Stop aborts the paid Azure request", async () => {
  let seen: AbortSignal | undefined;
  const hang = (_url: string, init: any) => { seen = init.signal; return new Promise<any>((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))); };
  const stop = new AbortController();
  const pending = new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl: hang }).openStream("hi", { signal: stop.signal });
  await new Promise((r) => setTimeout(r, 5));
  const stopped = Date.now();
  stop.abort();
  await assert.rejects(pending);
  assert.equal(seen?.aborted, true);
  assert.ok(Date.now() - stopped < 1000, "at once, not when the 6 s time limit would have ended it anyway");
});

test("without streaming Azure returns a playable WAV file, not headerless PCM", async () => {
  let format = "";
  const fetchImpl = async (_url: string, init: any) => { format = init.headers["X-Microsoft-OutputFormat"]; return { ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new Uint8Array([1]).buffer; } }; };
  const out = await new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl }).synthesize("hi");
  assert.equal(format, "riff-24khz-16bit-mono-pcm");
  assert.equal(out.mime, "audio/wav");
});

test("TTS_PROVIDER: unset follows the Azure key, set is respected, a typo is an error", () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { OPENAI_API_KEY: "o", AZURE_SPEECH_KEY: "a", AZURE_SPEECH_REGION: "eastus" });
    delete process.env.TTS_PROVIDER; delete process.env.AZURE_SPEECH_VOICE; delete process.env.TTS_MODEL; delete process.env.TTS_VOICE;
    assert.equal(createTtsProvider().id(), "azure:eastus:zh-CN-YunfanMultilingualNeural", "an Azure key in .env is enough");
    process.env.TTS_PROVIDER = "openai";
    assert.equal(createTtsProvider().id(), "openai:gpt-4o-mini-tts:onyx", "a TTS_PROVIDER she set is respected");
    process.env.TTS_PROVIDER = "azure";
    assert.equal(createTtsProvider().id(), "azure:eastus:zh-CN-YunfanMultilingualNeural");
    process.env.AZURE_SPEECH_VOICE = "zh-CN-YunyiMultilingualNeural";
    assert.equal(createTtsProvider().id(), "azure:eastus:zh-CN-YunyiMultilingualNeural");
    process.env.TTS_PROVIDER = "azur";
    assert.throws(() => createTtsProvider(), /unknown TTS_PROVIDER/);
  } finally {
    for (const key of ["TTS_PROVIDER", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "AZURE_SPEECH_VOICE", "OPENAI_API_KEY", "TTS_MODEL", "TTS_VOICE"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});
