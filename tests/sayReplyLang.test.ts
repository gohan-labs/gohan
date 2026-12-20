import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, SYSTEM, TOOLS, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { FileReplyLang, REPLY_LANG_LABEL, replyLangFile, replyLangLine, speechLang } from "../src/core/replyLanguage";
import { AzureTtsProvider, azureSsml } from "../src/core/ttsProvider";
import { writeJsonAtomic } from "../src/core/jsonFile";

// docs/gohan/59 §5.1 (2a): the reply language 跟着我 (default) / 中文 / 英文. Fictional data; the model is a scripted fake
// `create` (no paid call); the server test runs the real server on a free port (never 4321) with a temp HOME and data
// folder, no real keys, the fake speech service (SP_FAKE_SPEECH) and agents / Google / mail off.
// PROVES: with no setting the turn behaves as before (the 「跟着我」 line, the old rule still in SYSTEM, no file written, no
// replyLang in the result); set_reply_language saves the mode, the SAME turn's next call already carries the new line, the
// result tells the page, and a new store / new Assistant on the same file (a restart) still has it; a turn without the
// tool (「刚才那句什么意思」) leaves the mode alone; a bad mode changes nothing; Azure's SSML is zh-CN except in 英文 (en-US),
// through the provider and through the real /api/tts route; the label words, the page's copy of them and the default label.
// DOES NOT PROVE: that a real model calls the tool only when the author asks to switch, or explains once in Chinese without
// switching (prompt rules — the paid evaluation at the end of step 2, 59 §5.1); how the system voice sounds in en-US; a
// real browser (the page's label code is checked as text here, not run). STT (59 §6.3) is tested in sayStt2b.test.ts.

function text(t: string): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: t }], stop_reason: "end_turn", stop_sequence: null, usage: {} as any } as Anthropic.Message;
}
function setLang(mode: unknown): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "tool_use", id: `tu_${Math.random().toString(36).slice(2)}`, name: "set_reply_language", input: { mode } }], stop_reason: "tool_use", stop_sequence: null, usage: {} as any } as Anthropic.Message;
}

async function setup(script: Anthropic.Message[], dir?: string) {
  dir ??= await fs.mkdtemp(path.join(os.tmpdir(), "replylang-"));
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift() ?? text("嗯。"); };
  const file = replyLangFile(path.join(dir, "data"));
  const store = new FileReplyLang(file);
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir: path.join(dir, "log"), replyLang: store });
  const context = (i: number) => { const s = calls[i]!.system as Anthropic.TextBlockParam[]; return s[s.length - 1]!.text; };
  const toolResult = (i: number) => {
    const m = calls[i]!.messages.at(-1)!;
    return (m.content as Anthropic.ToolResultBlockParam[]).find((b) => b.type === "tool_result")!;
  };
  return { a, calls, context, toolResult, file, store, dir };
}

const FOLLOW = replyLangLine("follow"), ZH = replyLangLine("zh"), EN = replyLangLine("en");

test("2a default: no setting → the 「跟着我」 line every turn, the old rule kept, nothing written, no replyLang in the result", async () => {
  const { a, context, file, calls } = await setup([text("今天还好吗。"), text("嗯。")]);
  const r1 = await a.turn("c1", "今天有点累");
  const r2 = await a.turn("c1", "I am tired today");
  assert.equal(calls.length, 2);
  for (const i of [0, 1]) {
    assert.ok(context(i).endsWith(`\n${FOLLOW}`), `turn ${i + 1}: the current mode is told to the model`);
    assert.ok(!context(i).includes(EN) && !context(i).includes(ZH));
  }
  assert.ok(SYSTEM.includes("- Reply in the language the author just used (usually Chinese; English if they speak English)."), "today's rule is still there, word for word");
  assert.equal(r1.replyLang, undefined);
  assert.equal(r2.replyLang, undefined);
  assert.equal("replyLang" in r1, false, "the result has no new field when nothing changed");
  await assert.rejects(fs.stat(file), /ENOENT/, "nothing is written until the author asks");
  const tool = TOOLS.find((t) => t.name === "set_reply_language")!;
  assert.ok(tool, "the tool is offered");
  assert.equal((tool as { strict?: boolean }).strict, undefined, "not strict: the strict budget (20) is unchanged");
  assert.deepEqual((tool.input_schema.properties as any).mode.enum, ["follow", "zh", "en"]);
});

test("2a switch: 「用英文跟我聊吧」 → saved, the same turn's reply already in 英文, the page told, still 英文 after a restart", async () => {
  const s = await setup([setLang("en"), text("Sure, English from now on.")]);
  const r = await s.a.turn("c1", "用英文跟我聊吧");
  assert.equal(s.calls.length, 2);
  assert.ok(s.context(0).endsWith(FOLLOW), "before the switch: follow");
  assert.ok(s.context(1).endsWith(EN), "the call after the tool already carries 英文 (this turn's reply)");
  assert.match(String(s.toolResult(1).content), /Saved \(it stays after a restart\)\. Reply language: English/);
  assert.equal(s.toolResult(1).is_error, undefined);
  assert.equal(r.replyLang, "en", "the page's label is updated from the result");
  assert.equal(r.reply, "Sure, English from now on.");
  assert.equal(JSON.parse(await fs.readFile(s.file, "utf8")).mode, "en", "saved in the data folder");
  // a restart: a new store on the same file, a new Assistant
  assert.equal(await new FileReplyLang(s.file).get(), "en");
  const s2 = await setup([text("Good evening.")], s.dir);
  const r2 = await s2.a.turn("c2", "晚上好");
  assert.ok(s2.context(0).endsWith(EN), "after a restart the first turn is told 英文");
  assert.equal(r2.replyLang, undefined, "no change, no field");
  // 「说中文吧」 then 「跟着我说」
  const s3 = await setup([setLang("zh"), text("好，说中文。"), setLang("follow"), text("好，跟着你。")], s.dir);
  assert.equal((await s3.a.turn("c3", "说中文吧")).replyLang, "zh");
  assert.ok(s3.context(1).endsWith(ZH));
  assert.equal((await s3.a.turn("c3", "跟着我说")).replyLang, "follow");
  assert.ok(s3.context(3).endsWith(FOLLOW));
  assert.equal(await new FileReplyLang(s.file).get(), "follow");
});

test("2a translate once: 「刚才那句什么意思」 with no tool call leaves 英文 as it is; the prompt says to explain once", async () => {
  const s = await setup([text("意思是：我们明天再聊。"), text("See you tomorrow.")]);
  await s.store.set("en");
  const before = await fs.readFile(s.file, "utf8");
  const r = await s.a.turn("c1", "刚才那句什么意思");
  assert.equal(r.replyLang, undefined);
  assert.ok(s.context(0).endsWith(EN));
  await s.a.turn("c1", "OK");
  assert.ok(s.context(1).endsWith(EN), "the next turn is still 英文");
  assert.equal(await fs.readFile(s.file, "utf8"), before, "the file is untouched");
  assert.ok(SYSTEM.includes("\"刚才那句什么意思 / 用中文解释一下\" → explain that once in Chinese and keep the setting."));
  assert.ok(SYSTEM.includes("talking about a language or quoting someone's words is not a request."));
});

test("2a: a mode that isn't one of the three is refused and changes nothing", async () => {
  const s = await setup([setLang("fr"), text("好。")]);
  const r = await s.a.turn("c1", "说法语吧");
  assert.equal(s.toolResult(1).is_error, true);
  assert.match(String(s.toolResult(1).content), /nothing was changed/);
  assert.equal(r.replyLang, undefined);
  assert.ok(s.context(1).endsWith(FOLLOW));
  await assert.rejects(fs.stat(s.file), /ENOENT/);
});

test("2a: an unreadable setting file reads as 跟着我 and is left as it is", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replylang-bad-"));
  const file = replyLangFile(dir);
  await fs.writeFile(file, "{not json");
  assert.equal(await new FileReplyLang(file).get(), "follow");
  await writeJsonAtomic(file, { mode: "klingon" });
  assert.equal(await new FileReplyLang(file).get(), "follow");
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).mode, "klingon", "not overwritten by a read");
});

test("2a SSML: zh-CN for 跟着我 and 中文, en-US for 英文 — through the provider's request", async () => {
  assert.equal(speechLang("follow"), "zh-CN");
  assert.equal(speechLang("zh"), "zh-CN");
  assert.equal(speechLang("en"), "en-US");
  const voice = "zh-CN-YunfanMultilingualNeural";
  assert.match(azureSsml("hi", voice), /xml:lang="zh-CN"/, "default unchanged");
  assert.match(azureSsml("hi", voice, speechLang("en")), /xml:lang="en-US"><voice name="zh-CN-YunfanMultilingualNeural">hi<\/voice>/);
  assert.throws(() => azureSsml("hi", voice, 'en-US" onload="x'), /invalid SSML language/);
  const bodies: string[] = [];
  const fetchImpl = async (_u: string, init: any) => { bodies.push(String(init.body)); return { ok: true, status: 200, async text() { return ""; }, async arrayBuffer() { return new ArrayBuffer(4); } }; };
  const p = new AzureTtsProvider({ apiKey: "k", region: "eastus", fetchImpl });
  await p.synthesize("你好");
  await p.synthesize("Hello", { lang: speechLang("en") });
  assert.match(bodies[0]!, /xml:lang="zh-CN"/);
  assert.match(bodies[1]!, /xml:lang="en-US"/);
});

test("2a label: 回复：跟着我 / 中文 / 英文 — the page's copy matches, the page starts at 跟着我, the system voice gets en-US", () => {
  assert.deepEqual(REPLY_LANG_LABEL, { follow: "跟着我", zh: "中文", en: "英文" });
  const root = path.join(import.meta.dirname, "..");
  const js = readFileSync(path.join(root, "src/web/assistant.js"), "utf8");
  assert.ok(js.includes(`const REPLY_LANG_LABEL = { follow: "跟着我", zh: "中文", en: "英文" };`), "the page uses the same words");
  assert.ok(js.includes("$(\"replyLang\").textContent = `回复：${REPLY_LANG_LABEL[mode]}`;"));
  assert.ok(js.includes(`tts.fallback.lang = mode === "en" ? "en-US" : "";`));
  assert.ok(js.includes("if (result.replyLang) showReplyLang(result.replyLang);"), "updated right after a switch");
  // 59 §6.3 (2b, author's option a) changed this on purpose: was `fetch("/api/stt?lang=zh"` — now zh,en in every mode
  assert.ok(js.includes(`const STT_URL = "/api/stt?lang=zh,en";`), "cloud STT hears zh and en, whatever the mode");
  assert.equal((js.match(/fetch\(STT_URL,/g) ?? []).length, 2, "both conversation-page STT calls use it");
  assert.ok(!/api\/stt\?lang=zh"/.test(js), "no zh-only request left on the conversation page");
  const html = readFileSync(path.join(root, "src/web/assistant.html"), "utf8");
  assert.match(html, /<div id="replyLang" class="mono" role="status">回复：跟着我<\/div>/);
  const voice = readFileSync(path.join(root, "src/web/voice.js"), "utf8");
  assert.ok(voice.includes("if (this.lang) u.lang = this.lang;"));
});

// ---- the real server: a saved 英文 is there after a (fresh) start; /api/tts sends en-US to Azure ----
let proc: ChildProcess | null = null, tmp = "";
after(async () => {
  proc?.kill();
  await new Promise((ok) => setTimeout(ok, 200));
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});
const freePort = () => new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });

test("2a server: GET /api/reply-language reads the saved mode at start; /api/tts asks Azure for en-US", async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "replylang-srv-"));
  const data = path.join(tmp, "data");
  await new FileReplyLang(replyLangFile(data)).set("en"); // what an earlier run saved
  const speech = path.join(tmp, "speech.json");
  await fs.writeFile(speech, JSON.stringify({ tts: "ok" }));
  const port = await freePort();
  assert.notEqual(port, 4321);
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: path.join(tmp, "home"), PORT: String(port), SP_DATA_DIR: data,
    CLAUDE_PROJECTS_DIR: path.join(tmp, "cc"), SP_FAKE_PROVIDERS: "1", SP_FAKE_SPEECH: speech, AZURE_SPEECH_KEY: "fake-key-not-real", AZURE_SPEECH_REGION: "eastus",
    SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
  await fs.mkdir(env.HOME!, { recursive: true });
  proc = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: path.join(import.meta.dirname, ".."), env, stdio: "ignore" });
  let cookie = "";
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(url + "/"); cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!; if (r.ok && cookie) break; } catch {}
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.ok(cookie, "server started");
  const headers = { cookie, origin: url, "content-type": "application/json", "sec-fetch-site": "same-origin" };
  const got = await (await fetch(url + "/api/reply-language", { headers })).json();
  assert.deepEqual(got, { mode: "en", label: "英文", speechLang: "en-US" });
  const r = await fetch(url + "/api/tts", { method: "POST", headers, body: JSON.stringify({ text: "Hello there." }) });
  assert.equal(r.status, 200);
  const rows = (await fs.readFile(speech + ".log", "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const tts = rows.filter((x) => x.kind === "tts");
  assert.equal(tts.length, 1);
  assert.equal(tts[0].host, "eastus.tts.speech.microsoft.com");
  assert.equal(tts[0].lang, "en-US");
});
