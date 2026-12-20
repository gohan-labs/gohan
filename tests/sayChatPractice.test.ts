import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, SYSTEM, TOOLS, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { FileReplyLang, replyLangFile, replyLangLine } from "../src/core/replyLanguage";
import { CHAT_PRACTICE_LABEL, PRACTICE_LINE, PRACTICE_NO_PROJECT, PRACTICE_STARTED, englishOf, practiceSpeechLang } from "../src/core/chatPractice";
import { AzureTtsProvider } from "../src/core/ttsProvider";

// docs/gohan/59 §7 (2c): English chat practice in the conversation, without a project. Fictional sentences; the model is a
// scripted fake `create` (no paid call); no server, no browser (the label is tests/e2e/say2c_chat_practice_ui.py).
// PROVES: english_practice "start" turns practice on for THIS conversation only, from the call right after the tool; every
// call while it is on carries PRACTICE_LINE after the reply-language line, and none after "end" (same turn and later turns);
// the "end" result hands the model exactly the English sentences the author said during the practice — not the sentence
// that started it, not Chinese ones, not the one that ended it — or says there are none (no list to pick from); the 2a
// reply-language setting comes back in the context and its file is byte-for-byte untouched; a failed turn changes nothing;
// without a project start_practice starts chat practice (no practice page, no REPO_NOT_CONFIGURED); with a project it
// still opens the practice page; the result carries chatPractice: true while on; the page's label words.
// DOES NOT PROVE: that a real model starts / ends at the right words, chats without correcting, or picks only the listed
// sentences (prompt rules — the paid evaluation at the end of step 2, 59 §7); how English sounds in the current voice.

type Block = Anthropic.ContentBlock;
function msg(content: Block[], stop: Anthropic.Message["stop_reason"]): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: stop, stop_sequence: null, usage: {} as any } as Anthropic.Message;
}
const text = (t: string) => msg([{ type: "text", text: t } as Block], "end_turn");
const tool = (name: string, input: unknown) => msg([{ type: "tool_use", id: `tu_${Math.random().toString(36).slice(2)}`, name, input } as Block], "tool_use");
const practice = (action: string) => tool("english_practice", { action });

async function setup(script: Anthropic.Message[], opts: { lang?: "follow" | "zh" | "en"; project?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chatpractice-"));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => {
    calls.push(structuredClone(p));
    const next = script.shift();
    if (next instanceof Error) throw next;
    return next ?? text("Nice.");
  };
  const file = replyLangFile(path.join(dir, "data"));
  const store = new FileReplyLang(file);
  if (opts.lang) await store.set(opts.lang);
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, {
    model: "m", logDir: path.join(dir, "log"), replyLang: store,
    ...(opts.project === undefined ? {} : { projectPractice: () => opts.project!, practiceTopics: async () => (opts.project ? ["product-overview"] : []) }),
  });
  const context = (i: number) => { const s = calls[i]!.system as Anthropic.TextBlockParam[]; return s[s.length - 1]!.text; };
  const toolResult = (i: number) => (calls[i]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[]).find((b) => b.type === "tool_result")!;
  return { a, calls, context, toolResult, file, store, dir };
}

const ZH = replyLangLine("zh"), FOLLOW = replyLangLine("follow");

test("2c start → chat → end: practice line only while on, the end result lists the author's real English, 2a setting back and untouched", async () => {
  const s = await setup([
    practice("start"), text("Sure! How was your day?"),                   // turn 1: 陪我练练英语
    text("Hiking sounds fun. Where did you go?"),                          // turn 2
    text("Ha, that's fine."),                                              // turn 3 (Chinese)
    text("Sounds lovely."),                                                // turn 4
    practice("end"),                                                       // turn 5: 练完了
    tool("show_note", { title: "更地道的说法", points: ["I go hiking yesterday → I went hiking yesterday", "The weather were really nice → The weather was really nice"] }),
    text("今天聊得很顺，两句小地方改一下就更自然了。"),
    text("嗯，好的。"),                                                     // turn 6: back to normal
  ], { lang: "zh" });
  const before = await fs.readFile(s.file, "utf8");
  const mtime = (await fs.stat(s.file)).mtimeMs;

  const r1 = await s.a.turn("c1", "陪我练练英语");
  assert.ok(!s.context(0).includes(PRACTICE_LINE), "before the tool: no practice line");
  assert.ok(s.context(0).endsWith(ZH));
  assert.equal(String(s.toolResult(1).content), PRACTICE_STARTED);
  assert.ok(s.context(1).endsWith(`\n${ZH}\n${PRACTICE_LINE}`), "the call right after start carries the practice line after the reply-language line");
  assert.equal(r1.chatPractice, true, "the page is told: 英文陪练中");
  assert.equal(s.a.chatPracticeOn("c1"), true);

  const r2 = await s.a.turn("c1", "I go hiking yesterday with my friends");
  assert.ok(s.context(2).endsWith(PRACTICE_LINE), "every turn while on carries the practice line");
  assert.equal(r2.chatPractice, true);
  await s.a.turn("c1", "我也不知道怎么说");
  await s.a.turn("c1", "The weather were really nice");
  assert.ok(s.context(4).endsWith(PRACTICE_LINE));

  const r5 = await s.a.turn("c1", "练完了");
  assert.ok(s.context(5).endsWith(PRACTICE_LINE), "the turn that ends it starts with practice on");
  const end = String(s.toolResult(6).content);
  assert.match(end, /^English chat practice ended; replies go back to the reply-language setting/);
  assert.ok(end.includes(ZH), "the end result names the 2a mode it goes back to");
  assert.ok(end.includes("1. I go hiking yesterday with my friends\n2. The weather were really nice\n"), `exactly the author's English, in order: ${end}`);
  for (const not of ["陪我练练英语", "我也不知道怎么说", "练完了"]) assert.ok(!end.includes(not), `not an English sentence of the practice: ${not}`);
  assert.ok(!s.context(6).includes(PRACTICE_LINE), "the call after end: no practice line");
  assert.ok(s.context(6).endsWith(ZH), "back to the 2a mode (中文)");
  assert.ok(s.context(7).endsWith(ZH));
  assert.equal(r5.chatPractice, undefined, "the page is told it is over");
  assert.deepEqual(r5.show, { kind: "note", title: "更地道的说法", points: ["I go hiking yesterday → I went hiking yesterday", "The weather were really nice → The weather was really nice"] });
  assert.equal(r5.reply, "今天聊得很顺，两句小地方改一下就更自然了。");
  assert.equal(s.a.chatPracticeOn("c1"), false);

  const r6 = await s.a.turn("c1", "晚饭吃什么好");
  assert.ok(!s.context(8).includes(PRACTICE_LINE) && s.context(8).endsWith(ZH), "a later turn: no practice line, still 中文");
  assert.equal(r6.chatPractice, undefined);
  assert.equal(r1.replyLang, undefined, "practice is not a reply-language change");
  assert.equal(await fs.readFile(s.file, "utf8"), before, "the 2a setting file is byte-for-byte the same");
  assert.equal((await fs.stat(s.file)).mtimeMs, mtime, "and was not rewritten");
  assert.equal(await new FileReplyLang(s.file).get(), "zh");
});

test("2c end with no English said → the result says none and gives no sentences to pick", async () => {
  const s = await setup([practice("start"), text("Sure, how's it going?"), text("Take your time."), practice("end"), text("今天先到这儿，下次试着说几句英文吧。")]);
  await s.a.turn("c1", "练口语");
  await s.a.turn("c1", "今天好累，不想说英文");
  const r = await s.a.turn("c1", "不练了");
  const end = String(s.toolResult(4).content);
  assert.match(end, /The author said no English in this practice/);
  assert.match(end, /do NOT call show_note and do NOT make up any sentences/);
  assert.ok(!/\n1\. /.test(end), "no numbered sentences");
  assert.ok(!end.includes("今天好累") && !end.includes("练口语"), "no author words handed over as 'English'");
  assert.ok(s.context(4).endsWith(FOLLOW), "back to 跟着我");
  assert.equal(r.chatPractice, undefined);
  assert.equal(r.show, null, "nothing on screen");
});

test("2c: practice is per conversation, in memory; end without practice / bad action change nothing; a failed turn changes nothing", async () => {
  const s = await setup([practice("start"), text("Hi!"), text("嗯。"), practice("end"), text("嗯。"), practice("dance"), text("嗯。"), practice("start"), new Error("API 529 overloaded") as any]);
  await s.a.turn("c1", "let's practice English");
  assert.ok(s.context(1).endsWith(PRACTICE_LINE));
  const other = await s.a.turn("c2", "你好");
  assert.ok(!s.context(2).includes(PRACTICE_LINE), "another conversation is not in practice");
  assert.equal(other.chatPractice, undefined);
  await s.a.turn("c2", "结束");
  assert.match(String(s.toolResult(4).content), /No English chat practice is running — nothing ended/);
  await s.a.turn("c2", "跳个舞");
  assert.equal(s.toolResult(6).is_error, true);
  assert.match(String(s.toolResult(6).content), /nothing was changed/);
  await assert.rejects(s.a.turn("c2", "陪我练练英语"), /529/);
  assert.equal(s.a.chatPracticeOn("c2"), false, "a failed turn does not leave practice on");
  assert.equal(s.a.chatPracticeOn("c1"), true);
  await assert.rejects(fs.stat(s.file), /ENOENT/, "no reply-language file is written");
  const t = TOOLS.find((x) => x.name === "english_practice")!;
  assert.ok(t, "the tool is offered");
  assert.equal((t as { strict?: boolean }).strict, undefined, "not strict: the strict budget is unchanged");
  assert.deepEqual((t.input_schema.properties as any).action.enum, ["start", "end"]);
});

test("2c no project: 「练口语」 → start_practice starts chat practice (no practice page, no REPO_NOT_CONFIGURED)", async () => {
  const s = await setup([tool("start_practice", { topic: "" }), text("No project yet — let's just chat in English. How was your day?"), text("Nice!")], { project: false });
  const r = await s.a.turn("c1", "练口语");
  assert.equal(String(s.toolResult(1).content), PRACTICE_NO_PROJECT);
  assert.ok(!String(s.toolResult(1).content).includes("REPO_PATH"));
  assert.equal(r.show, null, "no practice page is opened");
  assert.equal(r.chatPractice, true);
  assert.ok(s.context(1).endsWith(PRACTICE_LINE));
  await s.a.turn("c1", "I cooked dinner tonight");
  assert.ok(s.context(2).endsWith(PRACTICE_LINE));
});

test("2c with a project: 「练讲项目」 → start_practice still opens the practice page, no chat practice", async () => {
  const s = await setup([tool("start_practice", { topic: "product overview" }), text("好，开始练 product overview。")], { project: true });
  const r = await s.a.turn("c1", "我想练讲项目 product overview");
  assert.deepEqual(r.show, { kind: "practice", topic: "product-overview" });
  assert.equal(r.chatPractice, undefined);
  assert.ok(!s.context(1).includes(PRACTICE_LINE));
});

test("2c prompt: 练口语 → english_practice, start_practice only for explaining a project; safety rule kept; the label words", () => {
  assert.ok(SYSTEM.includes('- When they want to practise English or speaking (陪我练练英语 / 练口语 / let\'s practice English), call english_practice with "start"'));
  assert.ok(SYSTEM.includes("- Only when they ask to practise explaining a project or code (练讲项目 / 讲一下代码), or name one of the practice topics, call start_practice"));
  assert.ok(SYSTEM.includes("Don't ask follow-up questions"), "the companion rule stays; only the practice line allows a light question");
  assert.match(PRACTICE_LINE, /Never correct their English while chatting\./);
  assert.match(PRACTICE_LINE, /one light question now and then/);
  assert.equal(englishOf("OK"), null);
  assert.equal(englishOf("练完了"), null);
  assert.equal(englishOf("I went hiking"), "I went hiking");
  assert.equal(englishOf("今天我 went hiking"), "今天我 went hiking", "mostly English counts");
  assert.equal(englishOf("今天天气很好，我们去 park 了"), null, "one English word in Chinese does not");
  assert.equal(CHAT_PRACTICE_LABEL, "英文陪练中");
  const root = path.join(import.meta.dirname, "..");
  const html = readFileSync(path.join(root, "src/web/assistant.html"), "utf8");
  assert.ok(html.includes(`<div id="chatPractice" class="mono" role="status" hidden>${CHAT_PRACTICE_LABEL}</div>`));
  const js = readFileSync(path.join(root, "src/web/assistant.js"), "utf8");
  assert.ok(js.includes("showChatPractice(result.chatPractice === true);"));
});

// ---- 59 §7 follow-up (coordinator 12-08): practice replies are English → speech en-US while practice is on ----
// PROVES: the language rule (practice → en-US; otherwise the 2a mode's), applied to a conversation driven through start / end
// in 跟着我 and 中文 and sent through the Azure provider's real request body; the page sends its session with every /api/tts
// request (both speakers) and sets the system voice / live caption from it; the real /api/tts route stays as before without
// a session, ignores an unknown or non-string session, and never takes a language from the request.
// The real route with practice ON (a real turn through a test-local fake model) is the last test below.
// DOES NOT PROVE: how English sounds in that voice.
test("2c speech: en-US while practice is on, back to the 2a mode's language after end (跟着我 and 中文), through Azure's request", async () => {
  assert.equal(practiceSpeechLang("follow", true), "en-US");
  assert.equal(practiceSpeechLang("zh", true), "en-US");
  assert.equal(practiceSpeechLang("en", true), "en-US");
  assert.equal(practiceSpeechLang("follow", false), "zh-CN");
  assert.equal(practiceSpeechLang("zh", false), "zh-CN");
  assert.equal(practiceSpeechLang("en", false), "en-US");
  const bodies: string[] = [];
  const fetchImpl = async (_u: string, init: any) => { bodies.push(String(init.body)); return { ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new ArrayBuffer(4); } }; };
  const azure = new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl });
  for (const mode of ["follow", "zh"] as const) {
    const s = await setup([practice("start"), text("Sure! How was your day?"), practice("end"), text("今天聊得不错。")], mode === "zh" ? { lang: "zh" } : {});
    const said = async () => { await azure.synthesize("x", { lang: practiceSpeechLang(await s.store.get(), s.a.chatPracticeOn("c1")) }); return /xml:lang="([^"]+)"/.exec(bodies.at(-1)!)![1]; };
    assert.equal(await said(), "zh-CN", `${mode}: before practice`);
    await s.a.turn("c1", "陪我练练英语");
    assert.equal(await said(), "en-US", `${mode}: during practice the reply is read in en-US`);
    await s.a.turn("c1", "练完了");
    assert.equal(await said(), "zh-CN", `${mode}: after end, back to the mode's zh-CN`);
  }
  const root = path.join(import.meta.dirname, "..");
  const js = readFileSync(path.join(root, "src/web/assistant.js"), "utf8");
  assert.ok(js.includes("const ttsExtra = () => (sessionId ? { session: sessionId } : {});"));
  assert.ok(js.includes("tts.extra = ttsExtra;"), "the cloud voice sends the session");
  assert.ok(js.includes("extra: ttsExtra });"), "the early-reading speaker sends it too");
  assert.ok(js.includes(`const en = on || $("replyLang").dataset.mode === "en";`) && js.includes(`tts.fallback.lang = en ? "en-US" : "";`));
  assert.ok(readFileSync(path.join(root, "src/web/voice.js"), "utf8").includes("{ text, stream: true, ...this.extra() }"));
  assert.ok(readFileSync(path.join(root, "src/web/wp1cStreamSpeech.js"), "utf8").includes("{ text: seg.said, stream: true, ...this.extra() }"));
});

const procs: ChildProcess[] = [], tmps: string[] = [], closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const p of procs) p.kill();
  for (const c of closers) await c();
  await new Promise((ok) => setTimeout(ok, 200));
  for (const t of tmps) await fs.rm(t, { recursive: true, force: true });
});
/** The real server on a free port (never 4321): temporary HOME and data folder, the fake speech service (SP_FAKE_SPEECH,
 * which logs Azure's xml:lang), a placeholder key, agents / Google / mail off; extra env (e.g. the fake model's URL). */
async function startServer(extraEnv: NodeJS.ProcessEnv = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chatpractice-srv-"));
  tmps.push(tmp);
  const speech = path.join(tmp, "speech.json");
  await fs.writeFile(speech, JSON.stringify({ tts: "ok" }));
  const port = await freePort();
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(tmp, "home"), PORT: String(port), SP_DATA_DIR: path.join(tmp, "data"),
    CLAUDE_PROJECTS_DIR: path.join(tmp, "cc"), JARVIS_DOCS_ROOT: path.join(tmp, "docs"), SP_FAKE_PROVIDERS: "1", SP_FAKE_SPEECH: speech, AZURE_SPEECH_KEY: "fake-key-not-real", AZURE_SPEECH_REGION: "eastus",
    SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0", ...extraEnv };
  await fs.mkdir(env.HOME!, { recursive: true });
  procs.push(spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: path.join(import.meta.dirname, ".."), env, stdio: "ignore" }));
  let cookie = "";
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(url + "/"); cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; if (r.ok && cookie) break; } catch {}
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const headers = { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" };
  const ttsLangs = async () => (await fs.readFile(speech + ".log", "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.kind === "tts").map((x) => x.lang as string);
  return { url, headers, ttsLangs };
}
const freePort = () => new Promise<number>((ok) => { const srv = net.createServer(); srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => ok(p)); }); });

test("2c server: /api/tts without a session is as before; an unknown or odd session, or a lang in the body, never changes the language", async () => {
  const { url, headers, ttsLangs } = await startServer();
  for (const extra of [{}, { session: "no-such-session" }, { session: { x: 1 } }, { session: "x".repeat(500) }, { lang: "en-US", session: "" }, { lang: 'en-US" onload="x' }]) {
    const r = await fetch(url + "/api/tts", { method: "POST", headers, body: JSON.stringify({ text: "Hello there.", ...extra }) });
    assert.equal(r.status, 200, JSON.stringify(extra));
  }
  assert.deepEqual(await ttsLangs(), Array(6).fill("zh-CN"), "跟着我 and no practice: zh-CN whatever the body says");
  const got = (await (await fetch(url + "/api/reply-language?session=no-such-session", { headers })).json()) as { chatPractice?: boolean };
  assert.equal(got.chatPractice, false);
});

// ---- coordinator 12-08 (integration revert check): the REAL /api/tts route with practice ON ----
// A test-local fake Anthropic Messages endpoint (ANTHROPIC_BASE_URL; streamed SSE like the API; the approach of
// src/core/evalSay2aReal.ts's dry run on exp/say-2a-real): it answers from the request the real server built — 陪我练练英语 →
// english_practice start, 练完了 → english_practice end, then plain text. Nothing leaves the machine; the key is a placeholder.
function fakeModelSse(body: any): string {
  const tools: string[] = (body?.tools ?? []).map((t: any) => t?.name);
  const msgs: any[] = body?.messages ?? [];
  const last = msgs[msgs.length - 1];
  const afterTool = Array.isArray(last?.content) && last.content.some((b: any) => b?.type === "tool_result");
  const said = JSON.stringify([...msgs].reverse().find((m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_result")))?.content ?? "");
  const act = (action: string) => (tools.includes("english_practice") ? { tool: { name: "english_practice", input: { action } } } : { text: "FAKE: english_practice is not offered" });
  const t: { tool?: { name: string; input: unknown }; text?: string } =
    afterTool ? { text: said.includes("练完了") ? "今天练得不错。" : "Sure! How was your day?" }
    : said.includes("陪我练练英语") ? act("start") : said.includes("练完了") ? act("end") : { text: "That sounds nice." };
  const ev = (type: string, d: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
  let s = ev("message_start", { message: { id: "msg_fake", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  if (t.tool) {
    s += ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_fake_${Math.random().toString(36).slice(2)}`, name: t.tool.name, input: {} } });
    s += ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(t.tool.input) } });
  } else {
    s += ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    s += ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: t.text } });
  }
  s += ev("content_block_stop", { index: 0 });
  s += ev("message_delta", { delta: { stop_reason: t.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  s += ev("message_stop", {});
  return s;
}
async function startFakeModel() {
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push(`${req.method} ${req.url}`);
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(fakeModelSse(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, seen };
}

test("2c server, practice ON: a real turn starts practice → the real /api/tts with that session asks Azure for en-US; after end zh-CN (跟着我)", async () => {
  const model = await startFakeModel();
  const { url, headers, ttsLangs } = await startServer({ ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "fake-placeholder-not-a-key", MODEL_HEDGE_MS: "600000" });
  const turn = async (text: string, sessionId?: string) => {
    const r = await fetch(url + "/api/assistant/turn", { method: "POST", headers, body: JSON.stringify({ text, ...(sessionId ? { sessionId } : {}) }) });
    assert.equal(r.status, 200, `turn ${text}: ${r.status}`);
    return (await r.json()) as { reply: string; sessionId: string; chatPractice?: boolean };
  };
  const tts = async (session: string) => assert.equal((await fetch(url + "/api/tts", { method: "POST", headers, body: JSON.stringify({ text: "Hello there.", session }) })).status, 200);
  const t1 = await turn("陪我练练英语");
  assert.equal(t1.reply, "Sure! How was your day?", "the fake model drove the turn through english_practice start");
  assert.equal(t1.chatPractice, true);
  const sid = t1.sessionId;
  assert.ok(sid);
  assert.equal(((await (await fetch(url + `/api/reply-language?session=${encodeURIComponent(sid)}`, { headers })).json()) as any).chatPractice, true);
  await tts(sid);
  await tts("someone-else");
  assert.deepEqual(await ttsLangs(), ["en-US", "zh-CN"], "practice ON for this session → en-US; another session stays zh-CN");
  const t2 = await turn("练完了", sid);
  assert.equal(t2.reply, "今天练得不错。");
  assert.equal(t2.chatPractice, undefined);
  await tts(sid);
  assert.deepEqual(await ttsLangs(), ["en-US", "zh-CN", "zh-CN"], "after end → back to 跟着我's zh-CN");
  assert.ok(model.seen.length >= 4 && model.seen.every((x) => x.startsWith("POST /v1/messages")), `only the fake Messages endpoint was called: ${model.seen}`);
});
