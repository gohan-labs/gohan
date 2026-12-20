import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { OpenAiSttProvider, isHintEcho, sttLanguages, sttPromptFor } from "../src/core/sttProvider";
import { ZH_HINT } from "../src/core/sttPrompts";

// docs/gohan/59 §6.3 (author 12-08, option a after the 2b experiment): the conversation page asks STT for Chinese AND
// English with no Chinese hint (zh + hint translated an English sentence into Chinese); gpt-transcribe gets two
// languages[] fields, an older model one `language` = zh; a request for zh alone (an older page) keeps the hint; the
// practice page (no lang, glossary prompt) is unchanged; a transcript that is only the hint is nothing heard on every path;
// the transcript is never rewritten; the live caption follows the reply mode.
// The server test runs the real server on a free port (never 4321) with a temp HOME and data folder, no real key and the
// fake speech service (SP_FAKE_SPEECH), which logs the form fields (never audio or prompt text).
// DOES NOT PROVE: how the real model transcribes (that is the 2b experiment's evidence, 10 clips per cell), a real
// microphone, or how the browser's own recognition does in en-US.

const reply = (text: string) => ({ ok: true, status: 200, async text() { return ""; }, async json() { return { text }; } });

test("2b form: gpt-transcribe gets languages[] = zh, en and no language field; an older model gets language = zh only", async () => {
  let form: FormData | null = null;
  const fetchImpl = async (_u: string, init: any) => { form = init.body; return reply("Can you remind me to call the dentist tomorrow?"); };
  const now = new OpenAiSttProvider({ apiKey: "sk-test", model: "gpt-transcribe", fetchImpl });
  const out = await now.transcribe(Buffer.from([1]), { mimeType: "audio/webm", language: ["zh", "en"] });
  assert.equal(out.text, "Can you remind me to call the dentist tomorrow?");
  assert.deepEqual(form!.getAll("languages[]"), ["zh", "en"]);
  assert.equal(form!.get("language"), null);
  assert.equal(form!.get("prompt"), null, "no prompt was given, none is sent");
  const old = new OpenAiSttProvider({ apiKey: "sk-test", model: "gpt-4o-transcribe", fetchImpl });
  await old.transcribe(Buffer.from([1]), { mimeType: "audio/webm", language: ["zh", "en"] });
  assert.deepEqual(form!.getAll("language"), ["zh"], "older models take one language: zh, as before");
  assert.deepEqual(form!.getAll("languages[]"), []);
  // a single code still works as it did (older callers)
  await now.transcribe(Buffer.from([1]), { mimeType: "audio/webm", language: "zh" });
  assert.deepEqual(form!.getAll("languages[]"), ["zh"]);
});

test("2b route rules: lang list parsing, the hint only for zh alone, the glossary always wins, the echo check", () => {
  assert.deepEqual(sttLanguages("zh,en"), ["zh", "en"]);
  assert.deepEqual(sttLanguages("zh"), ["zh"]);
  assert.deepEqual(sttLanguages(null), [], "no lang → auto (practice)");
  assert.deepEqual(sttLanguages(" ZH , en,zh,x1,chinese,fr,de"), ["zh", "en", "fr"], "two letters, no repeats, at most 3");
  assert.equal(sttPromptFor(["zh", "en"], ""), "", "the conversation page: no hint");
  assert.equal(sttPromptFor(["zh"], ""), ZH_HINT, "zh alone (an older page) keeps the hint");
  assert.equal(sttPromptFor([], ""), "", "practice without a glossary: nothing");
  assert.equal(sttPromptFor([], "Spelling reference for technical terms: FastAPI."), "Spelling reference for technical terms: FastAPI.");
  assert.ok(isHintEcho(ZH_HINT) && isHintEcho(" 以下是普通话，用简体中文书写 "));
  assert.ok(!isHintEcho("") && !isHintEcho("沒事") && !isHintEcho("以下是普通话"));
});

test("2b page: the conversation page sends zh,en twice; the practice page is unchanged (session, no lang)", () => {
  const root = path.join(import.meta.dirname, "..");
  const js = readFileSync(path.join(root, "src/web/assistant.js"), "utf8");
  assert.ok(js.includes(`const STT_URL = "/api/stt?lang=zh,en";`));
  assert.equal((js.match(/\/api\/stt/g) ?? []).length, 1, "one place builds the URL");
  assert.equal((js.match(/fetch\(STT_URL,/g) ?? []).length, 2);
  assert.ok(!/BrowserSttProvider|SpeechRecognition/.test(js), "67 1a: this page never uses the browser's own recognition, in any mode");
  const session = readFileSync(path.join(root, "src/web/session.js"), "utf8");
  assert.ok(session.includes("fetch(`/api/stt?session=${encodeURIComponent(sessionId)}`"), "practice: auto + glossary, as before");
  assert.ok(!/api\/stt\?[^`"]*lang=/.test(session));
});

// ---- the real route ----
let proc: ChildProcess | null = null, tmp = "";
after(async () => {
  proc?.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });

test("2b server: /api/stt?lang=zh,en sends two languages[] and no prompt; lang=zh keeps the hint; no lang = auto; a hint echo or empty audio is never text; Traditional stays", async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "stt2b-srv-"));
  const speech = path.join(tmp, "speech.json");
  const scenario = (transcript: string) => fs.writeFile(speech, JSON.stringify({ stt: "ok", tts: "ok", transcript }));
  await scenario("你好");
  const port = await freePort();
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(tmp, "home"), PORT: String(port), SP_DATA_DIR: path.join(tmp, "data"),
    CLAUDE_PROJECTS_DIR: path.join(tmp, "cc"), SP_FAKE_PROVIDERS: "1", SP_FAKE_SPEECH: speech, OPENAI_API_KEY: "fake-key-not-real", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
  await fs.mkdir(env.HOME!, { recursive: true });
  proc = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: path.join(import.meta.dirname, ".."), env, stdio: "ignore" });
  let cookie = "";
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(url + "/"); cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; if (r.ok && cookie) break; } catch {}
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const stt = async (query: string, body = Buffer.from("fake-audio-bytes")) => {
    const r = await fetch(`${url}/api/stt${query}`, { method: "POST", headers: { cookie, origin: url, "content-type": "audio/webm", "sec-fetch-site": "same-origin" }, body });
    return { status: r.status, json: await r.json() as any };
  };
  const rows = async () => (await fs.readFile(speech + ".log", "utf8")).trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.kind === "stt");

  // the conversation page
  let r = await stt("?lang=zh,en");
  assert.equal(r.status, 200);
  assert.equal(r.json.raw_transcript, "你好");
  let last = (await rows()).at(-1);
  assert.equal(last.model, "gpt-transcribe");
  assert.deepEqual(last.languages, ["zh", "en"], "two languages[] fields");
  assert.equal(last.language, null);
  assert.equal(last.prompt, false, "no Chinese hint on the conversation path");
  // an older page asking for zh alone: as before (one languages[] + the hint)
  r = await stt("?lang=zh");
  last = (await rows()).at(-1);
  assert.deepEqual(last.languages, ["zh"]);
  assert.equal(last.prompt, true);
  // no lang (the practice page's form, here with no session engine → no glossary): auto, no prompt
  r = await stt("?session=none");
  last = (await rows()).at(-1);
  assert.deepEqual(last.languages, []);
  assert.equal(last.language, null);
  assert.equal(last.prompt, false);
  // only the hint coming back (an echo on silence) is nothing heard — on the new path and the old one
  await scenario(ZH_HINT);
  assert.equal((await stt("?lang=zh,en")).json.raw_transcript, "");
  assert.equal((await stt("?lang=zh")).json.raw_transcript, "");
  // an empty transcript stays empty; empty audio never reaches the service
  await scenario("");
  assert.equal((await stt("?lang=zh,en")).json.raw_transcript, "");
  const before = (await rows()).length;
  const empty = await stt("?lang=zh,en", Buffer.alloc(0));
  assert.equal(empty.status, 400);
  assert.equal((await rows()).length, before, "no STT call for empty audio");
  // the transcript is never rewritten (Traditional stays as returned)
  await scenario("沒事");
  assert.equal((await stt("?lang=zh,en")).json.raw_transcript, "沒事");
});
