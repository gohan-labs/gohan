import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { DocsStore } from "../src/core/docsStore";
import { WebReader, webConnector, linkForModel, maskLinkParams } from "../src/core/web";

// docs/gohan/70 A2 — the [Links the author gave] note the MODEL sees has no `user:pass@` and no token-like query values;
// read_web still reads the server's stored original link by number. Proves: what is in the model request (a stubbed
// model records every request). Does not prove: anything about a real model or a real web site (the fetch is faked).

const TOK = "a1B2c3D4e5F6g7H8i9J0kLmN";

test("linkForModel: strips user:pass@, masks token-like values and secret-named params, keeps ordinary ones", () => {
  assert.equal(linkForModel("https://bob:hunter2@example.com/a?x=1"), "https://example.com/a?x=1");
  assert.equal(linkForModel(`https://example.com/a?id=42&ref=${TOK}&q=hello`), "https://example.com/a?id=42&ref=***&q=hello");
  assert.equal(linkForModel("https://example.com/a?access_token=abc&X-Amz-Signature=zz&page=2"), "https://example.com/a?access_token=***&X-Amz-Signature=***&page=2");
  assert.equal(linkForModel("https://example.com/cb#access_token=abc&state=x"), "https://example.com/cb#access_token=***&state=x");
  assert.equal(linkForModel("https://example.com/wiki/Foo_(bar)#History"), "https://example.com/wiki/Foo_(bar)#History");
  assert.equal(linkForModel("not a url"), "not a url");
});

const msg = (content: any[], stop: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: stop, stop_sequence: null, usage: {} } as any as Anthropic.Message);

test("A2: the model request never carries the link's password or token, every turn; read_web fetches the original link", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "a2-"));
  try {
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    const store = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async () => {} });
    const fetched: string[] = [];
    const page = `<html><head><title>T</title></head><body><article><h1>正文</h1>${"<p>这是一篇正常文章的一段，讲的是一件具体的事情。</p>".repeat(20)}</article></body></html>`;
    const fetch = (async (url: string) => { fetched.push(url); return { url, finalUrl: url, status: 200, contentType: "text/html; charset=utf-8", body: Buffer.from(page), truncated: false }; }) as any;
    const web = new WebReader({ budgetFile: path.join(dir, "web", "b.json"), fetch });
    const reg = new Registry();
    reg.register(webConnector({ store: () => store }));
    const sessions = new Sessions();
    const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
    const requests: string[] = [];
    const script: Anthropic.Message[] = [];
    const create: CreateMessage = async (p: any) => { requests.push(JSON.stringify(p.messages)); return script.shift() ?? msg([{ type: "text", text: "好。" }], "end_turn"); };
    const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log"), actions, web });
    const s = sessions.get(undefined);
    const withPass = "https://bob:hunter2pass@example.com/private";
    const withTok = `https://example.com/article?ref=${TOK}&page=2`;
    script.push(msg([{ type: "tool_use", id: "u1", name: "read_web", input: { link: 2 } }], "tool_use"));
    await a.turn(s.id, `看一下 ${withPass} 和 ${withTok}`, s);
    await a.turn(s.id, "好的，谢谢", s); // the next turn re-sends the history
    assert.ok(requests.length >= 3, `expected several model requests, got ${requests.length}`);
    for (const r of requests) {
      assert.ok(r.includes("[Links the author gave"), "the links note is in every request (it stays in the history)");
      const note = r.slice(r.indexOf("[Links the author gave"));
      assert.ok(!note.includes("hunter2pass"), "no password in the links note");
      assert.ok(!r.includes("hunter2pass"), "no password anywhere in the request (the author's words go through redactText)");
      assert.ok(!note.includes("bob:"), "no userinfo in the links note");
      assert.ok(!note.includes(TOK), "no token-like value in the links note");
    }
    assert.match(requests[0]!, /1 = https:\/\/example\.com\/private; 2 = https:\/\/example\.com\/article\?ref=\*\*\*&page=2/);
    assert.deepEqual(fetched, [withTok], "read_web reads the server's stored original link, token included");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// 70 A2 follow-up (author 12-29): the author's OWN words (the user text in the request, the log line) — a token in a link's
// query was sent as typed. Proves: what is in the model request and the log (stubbed model). Does not prove: a real model.
test("maskLinkParams: masks query and #k=v values in links inside the text, leaves the rest exactly as written", () => {
  assert.equal(maskLinkParams(`看一下 https://example.com/a?id=42&ref=${TOK}&q=hello，谢谢`), "看一下 https://example.com/a?id=42&ref=***&q=hello，谢谢");
  assert.equal(maskLinkParams("打开 example.com/cb?access_token=abcdef12345 吧"), "打开 example.com/cb?access_token=*** 吧");
  assert.equal(maskLinkParams("https://example.com/cb#access_token=abc&state=x."), "https://example.com/cb#access_token=***&state=x.");
  const plain = "读 https://例子.com/路径/Foo_(bar)?page=2#History 和 node.js 还有 v2.0?x=1";
  assert.equal(maskLinkParams(plain), plain, "nothing secret: not re-serialised, not touched");
});

test("A2 follow-up: a token in a link's query in the author's own words reaches neither the model request nor the log", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "a2b-"));
  try {
    const wiki = new JsonWikiStore(path.join(dir, "wiki"));
    const fetched: string[] = [];
    const page = `<html><head><title>T</title></head><body><article><h1>正文</h1>${"<p>这是一篇正常文章的一段，讲的是一件具体的事情。</p>".repeat(20)}</article></body></html>`;
    const fetch = (async (url: string) => { fetched.push(url); return { url, finalUrl: url, status: 200, contentType: "text/html; charset=utf-8", body: Buffer.from(page), truncated: false }; }) as any;
    const web = new WebReader({ budgetFile: path.join(dir, "web", "b.json"), fetch });
    const store = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async () => {} });
    const reg = new Registry();
    reg.register(webConnector({ store: () => store }));
    const sessions = new Sessions();
    const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
    const requests: string[] = [];
    const script: Anthropic.Message[] = [];
    const create: CreateMessage = async (p: any) => { requests.push(JSON.stringify(p.messages)); return script.shift() ?? msg([{ type: "text", text: "好。" }], "end_turn"); };
    const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log"), actions, web });
    const s = sessions.get(undefined);
    const ref = `https://example.com/article?ref=${TOK}&page=2`, short = "https://example.com/cb?access_token=abcdef12345";
    script.push(msg([{ type: "tool_use", id: "u1", name: "read_web", input: { link: 1 } }], "tool_use"));
    await a.turn(s.id, `看一下 ${ref} 还有 ${short}`, s);
    await a.turn(s.id, "好的，谢谢", s);
    assert.ok(requests.length >= 3, `expected several model requests, got ${requests.length}`);
    for (const r of requests) {
      assert.ok(!r.includes(TOK), "no ref token anywhere in the model request");
      assert.ok(!r.includes("abcdef12345"), "no access_token value anywhere in the model request");
      assert.ok(r.includes("https://example.com/article?ref=***&page=2"), "the author's words keep the link, value masked");
    }
    // the author's lines only: the reply's line keeps `external` (the page Gohan read, a local record never sent on)
    const userLines = (await Promise.all((await fs.readdir(path.join(dir, "log"))).map((f) => fs.readFile(path.join(dir, "log", f), "utf8")))).join("")
      .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((e) => e.role === "user").map((e) => e.text as string);
    assert.equal(userLines.length, 2);
    assert.ok(userLines[0]!.startsWith("看一下 https://example.com/article?ref=***&page=2"), "the logged line is the masked one");
    assert.ok(userLines.every((t) => !t.includes(TOK) && !t.includes("abcdef12345")), "no token in the author's logged lines");
    assert.deepEqual(fetched, [ref], "read_web still reads the original link, token included");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
