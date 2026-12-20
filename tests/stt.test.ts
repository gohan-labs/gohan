import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAiSttProvider, sttPromptFromGlossary } from "../src/core/sttProvider";
import type { ProjectGlossary } from "../src/core/types";

const glossary: ProjectGlossary = {
  project_id: "p",
  built_at: "",
  terms: [
    { canonical: "FastAPI", aliases: [], category: "framework", sourceRefs: [] },
    { canonical: "pgvector", aliases: [], category: "library", sourceRefs: [] },
    { canonical: "Celery", aliases: [], category: "library", sourceRefs: [] },
  ],
};

test("STT prompt is a SPELLING-ONLY term list built from the glossary (anti-hallucination)", () => {
  const p = sttPromptFromGlossary(glossary);
  assert.match(p, /FastAPI/);
  assert.match(p, /pgvector/);
  assert.match(p, /Celery/);
  // No descriptive SENTENCES for the model to parrot back on silent audio.
  assert.doesNotMatch(p, /explaining|out loud|the product is|backend system/i);
  // Empty glossary → empty prompt (safest — nothing to echo).
  assert.equal(sttPromptFromGlossary(null), "");
});

test("OpenAiSttProvider posts audio + model + glossary prompt, parses transcript", async () => {
  let captured: any = null;
  const fetchImpl = async (url: string, init: any) => {
    captured = { url, init };
    return { ok: true, status: 200, async text() { return ""; }, async json() { return { text: "Tidewell Core is a FastAPI backend." }; } };
  };
  const provider = new OpenAiSttProvider({ apiKey: "sk-test", model: "gpt-4o-transcribe", fetchImpl });
  const out = await provider.transcribe(Buffer.from("fake-audio-bytes"), {
    mimeType: "audio/webm",
    prompt: sttPromptFromGlossary(glossary),
  });

  assert.equal(out.text, "Tidewell Core is a FastAPI backend.");
  assert.match(captured.url, /openai\.com\/v1\/audio\/transcriptions/);
  assert.equal(captured.init.headers.Authorization, "Bearer sk-test");
  const body: FormData = captured.init.body;
  assert.equal(body.get("model"), "gpt-4o-transcribe");
  assert.match(String(body.get("prompt")), /pgvector/);
  assert.ok(body.get("file") instanceof Blob, "audio file must be attached");
  assert.equal(provider.id(), "openai:gpt-4o-transcribe");
});

test("OpenAiSttProvider surfaces API errors (so the browser can fall back)", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, async text() { return "bad key"; }, async json() { return {}; } });
  const provider = new OpenAiSttProvider({ apiKey: "sk-test", fetchImpl });
  await assert.rejects(() => provider.transcribe(Buffer.from("x"), { mimeType: "audio/webm" }), /401/);
});

test("OpenAiSttProvider requires a key", () => {
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.throws(() => new OpenAiSttProvider({}), /OPENAI_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  }
});

test("a language hint is sent when given (the assistant pins zh — auto-detect once heard Finnish)", async () => {
  let form: any = null;
  const fetchImpl = async (_u: string, init: any) => { form = init.body; return { ok: true, status: 200, async text() { return ""; }, async json() { return { text: "你好" }; } }; };
  const p = new OpenAiSttProvider({ apiKey: "sk-test", model: "gpt-4o-transcribe", fetchImpl }); // the older models take one language field
  await p.transcribe(Buffer.from([1, 2, 3]), { mimeType: "audio/webm", language: "zh" });
  assert.equal(form.get("language"), "zh");
  await p.transcribe(Buffer.from([1, 2, 3]), { mimeType: "audio/webm" });
  assert.equal(form.get("language"), null, "no hint by default (practice stays auto)");
});

test("gpt-transcribe gets the language as a list, and never the fields it replaces", async () => {
  let form: any = null;
  const fetchImpl = async (_u: string, init: any) => { form = init.body; return { ok: true, status: 200, async text() { return ""; }, async json() { return { text: "你好", languages: [{ code: "zh" }] }; } }; };
  const provider = new OpenAiSttProvider({ apiKey: "sk-test", model: "gpt-transcribe", fetchImpl });
  const out = await provider.transcribe(Buffer.from([1]), { mimeType: "audio/webm", language: "zh", prompt: "青松" });
  assert.equal(out.text, "你好");
  assert.deepEqual(form.getAll("languages[]"), ["zh"]);
  assert.equal(form.get("language"), null, "the guide says not to send both");
  assert.equal(form.get("response_format"), null);
  assert.equal(form.get("prompt"), "青松");
  await provider.transcribe(Buffer.from([1]), { mimeType: "audio/webm" });
  assert.equal(form.get("languages[]"), null, "no hint by default (practice stays auto)");
});
