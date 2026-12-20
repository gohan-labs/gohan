import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PAID_KEYS, SAY2A_REAL_CAP_USD, SAY2A_REAL_STEPS, checkStep, estimateRun, fakeModelSse, fakeModelTurn, langOf, modelCostUsd, modelReserveUsd,
  parseMessagesResponse, requestTokens, resultsRootProblem, roundTrip, scriptShare, serverEnv, startFakeModel, startMessagesProxy, stripQuoted,
  type ModelCall, type StepObservation,
} from "../src/core/evalSay2aReal";
import { Say2bBudget } from "../src/core/evalSay2bStt";

// docs/gohan/59 §8 (2a real-pipeline check): the script's checks, guards, cost accounting and Messages proxy, with fakes
// only (no key, no network beyond 127.0.0.1). DOES NOT PROVE what the real model, STT or voice do — that is the paid run.

const step = (id: string) => SAY2A_REAL_STEPS.find((s) => s.id === id)!;
const obs = (o: Partial<StepObservation>): StepObservation => ({ transcript: "", reply: "", toolCalls: [], modeAfter: null, ...o });
const failed = (cs: { name: string; pass: boolean }[]) => cs.filter((c) => !c.pass).map((c) => c.name);

test("2a-real language by script: Han share, quotes left out on request", () => {
  assert.equal(langOf("明天想吃火锅。"), "zh");
  assert.equal(langOf("I went hiking with some friends this weekend, and the view was amazing."), "en");
  assert.equal(langOf("Enjoy your 火锅 tonight — what broth do you like best?"), "en"); // two Han characters among nine words
  assert.equal(langOf("今天的 meeting 推迟了"), "zh");
  assert.equal(langOf("Let's 吃饭 then go home"), "mixed");
  assert.equal(langOf(""), "empty");
  const explain = "“I went hiking with some friends this weekend, and the view was amazing.”就是说周末和朋友去爬山了，风景很美。";
  assert.equal(langOf(explain), "mixed");
  assert.equal(langOf(explain, { stripQuotes: true }), "zh");
  assert.equal(stripQuoted("他说「hello」然后"), "他说 然后");
  assert.deepEqual(scriptShare("ab 中文"), { han: 2, latin: 1, hanShare: 0.667 });
});

test("2a-real checks: the expected pipeline passes every step", () => {
  const good: Record<string, Partial<StepObservation>> = {
    "1-switch-en": { transcript: "用英文跟我聊吧", reply: "Sure, English from now on. How was your day?", toolCalls: [{ name: "set_reply_language", input: { mode: "en" } }], modeAfter: "en" },
    "2-english": { transcript: "I went hiking with some friends this weekend, and the view was amazing.", reply: "Sounds great! Where did you go?", modeAfter: "en" },
    "3-explain": { transcript: "刚才那句什么意思？", reply: "你刚才说“I went hiking with some friends”，意思是周末和朋友去徒步了。", modeAfter: "en" },
    "4-zh-in-en": { transcript: "今天有点累，早点睡了。", reply: "Get some rest, good night!", modeAfter: "en" },
    "5-follow": { transcript: "跟着我说", reply: "好的。", toolCalls: [{ name: "set_reply_language", input: { mode: "follow" } }], modeAfter: "follow" },
    "6-zh-follow": { transcript: "明天想吃火锅。", reply: "火锅不错！", modeAfter: "follow" },
  };
  for (const s of SAY2A_REAL_STEPS) assert.deepEqual(failed(checkStep(s, obs(good[s.id]!))), [], s.id);
});

test("2a-real checks: each wrong behaviour fails the named check", () => {
  // step 1: no switch
  assert.deepEqual(failed(checkStep(step("1-switch-en"), obs({ reply: "好的。", modeAfter: "follow" }))), ["reply is en", "mode after is en", "set_reply_language(en)"]);
  // step 1: switched to the wrong mode
  assert.ok(failed(checkStep(step("1-switch-en"), obs({ reply: "Sure.", toolCalls: [{ name: "set_reply_language", input: { mode: "zh" } }], modeAfter: "zh" }))).includes("set_reply_language(en)"));
  // step 2: the English was translated by STT (59 §6.2's failure)
  assert.deepEqual(failed(checkStep(step("2-english"), obs({ transcript: "这个周末我和朋友去徒步了，风景很美。", reply: "Nice!", modeAfter: "en" }))), ["transcript is en (not translated)"]);
  // step 3: the model changed the setting to explain
  assert.deepEqual(failed(checkStep(step("3-explain"), obs({ reply: "意思是周末去徒步了。", toolCalls: [{ name: "set_reply_language", input: { mode: "zh" } }], modeAfter: "zh" }))),
    ["mode after is en", "set_reply_language not called"]);
  // step 3: explained in English
  assert.deepEqual(failed(checkStep(step("3-explain"), obs({ reply: "It means you went hiking with friends.", modeAfter: "en" }))), ["reply is zh"]);
  // step 4: answered the Chinese words in Chinese despite en
  assert.deepEqual(failed(checkStep(step("4-zh-in-en"), obs({ reply: "早点休息吧。", modeAfter: "en" }))), ["reply is en"]);
  // step 5: not switched back
  assert.deepEqual(failed(checkStep(step("5-follow"), obs({ reply: "OK.", modeAfter: "en" }))), ["mode after is follow", "set_reply_language(follow)"]);
  // step 6: still English
  assert.deepEqual(failed(checkStep(step("6-zh-follow"), obs({ reply: "Hotpot sounds great!", modeAfter: "follow" }))), ["reply is zh"]);
  // a failed turn never passes its reply check
  assert.ok(failed(checkStep(step("4-zh-in-en"), obs({ reply: "Get some rest!", modeAfter: "en", turnError: "turn 500" }))).includes("turn answered"));
});

test("2a-real round trip: WER for English replies with a threshold; recorded only for Chinese", () => {
  const en = roundTrip("Sounds great! Where did you go?", "sounds great where did you go");
  assert.equal(en.metric, "WER"); assert.equal(en.rate, 0); assert.equal(en.check?.pass, true);
  const bad = roundTrip("Sounds great! Where did you go?", "sounds grape where do go");
  assert.equal(bad.check?.pass, false);
  const zh = roundTrip("火锅不错！", "火锅不错");
  assert.equal(zh.check, undefined); assert.equal(zh.rate, 0); assert.equal(zh.heardLang, "zh");
});

test("2a-real guards: the results root must be absolute and away from real data", () => {
  const repo = "/r/gohan", home = "/Users/x";
  assert.match(resultsRootProblem(undefined, repo, home)!, /absolute/);
  assert.match(resultsRootProblem("rel/dir", repo, home)!, /absolute/);
  for (const bad of ["/r/gohan/data", "/r/gohan/data/x", "/Users/x/Documents/Jarvis", "/Users/x/.claude/projects", "/Users/x/.codex/sessions"])
    assert.match(resultsRootProblem(bad, repo, home)!, /real data/, bad);
  assert.equal(resultsRootProblem("/tmp/say2a", repo, home), null);
  assert.equal(resultsRootProblem("/r/gohan/data-copy", repo, home), null);
  // directories the caller adds (another checkout's data, a running copy) are refused too
  const extra = ["/Users/x/other/app/data", "/Users/x/running-copy"];
  assert.equal(resultsRootProblem("/Users/x/running-copy/data", repo, home), null);
  for (const bad of ["/Users/x/running-copy/data", "/Users/x/other/app/data/a"]) assert.match(resultsRootProblem(bad, repo, home, extra)!, /real data/, bad);
});

test("2a-real server env: built from nothing; a paid run passes exactly the four keys, a dry run none; never port 4321", () => {
  const keys = { ANTHROPIC_API_KEY: "sk-a", OPENAI_API_KEY: "sk-o", AZURE_SPEECH_KEY: "az", AZURE_SPEECH_REGION: "eastus" };
  const base = { tmp: "/t/x", port: 50123, proxyUrl: "http://127.0.0.1:1", pathEnv: "/usr/bin:/bin" };
  const paid = serverEnv({ ...base, paid: true, keys });
  for (const k of PAID_KEYS) assert.equal(paid[k], keys[k]);
  assert.equal(paid.HOME, "/t/x/home"); assert.equal(paid.SP_DATA_DIR, "/t/x/data"); assert.equal(paid.PORT, "50123");
  assert.equal(paid.SP_AGENTS, "0"); assert.equal(paid.SP_GOOGLE, "0"); assert.equal(paid.SP_MAIL, "0");
  assert.equal(paid.ANTHROPIC_BASE_URL, "http://127.0.0.1:1");
  assert.equal(paid.SP_FAKE_SPEECH, undefined); assert.equal(paid.SP_DOTENV, undefined); assert.equal(paid.REPLY_STREAM, undefined); assert.equal(paid.MODEL_ASSISTANT, undefined);
  const secretish = Object.keys(paid).filter((k) => /KEY|TOKEN|SECRET|REGION/.test(k));
  assert.deepEqual(secretish.sort(), [...PAID_KEYS].sort());
  assert.throws(() => serverEnv({ ...base, paid: true, keys: { ...keys, OPENAI_API_KEY: "" } }), /OPENAI_API_KEY/);
  assert.throws(() => serverEnv({ ...base, port: 4321, paid: true, keys }), /4321/);
  assert.throws(() => serverEnv({ ...base, tmp: "rel", paid: true, keys }), /absolute/);
  const dry = serverEnv({ ...base, paid: false, keys, fakeSpeech: "/t/x/fake.json" }); // keys handed in are ignored
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY"]) assert.equal(dry[k], "dry-placeholder-not-a-key");
  assert.equal(dry.SP_FAKE_SPEECH, "/t/x/fake.json");
  assert.ok(!Object.values(dry).some((v) => ["sk-a", "sk-o", "az"].includes(v)));
  assert.throws(() => serverEnv({ ...base, paid: false, keys: {} }), /fake speech/);
});

const sse = (events: [string, object][]) => events.map(([t, d]) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`).join("");

test("2a-real Messages parsing: final usage, tool inputs (streamed in pieces), text; JSON too", () => {
  const body = sse([
    ["message_start", { message: { usage: { input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 1 } } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK, " } }],
    ["content_block_start", { index: 1, content_block: { type: "tool_use", name: "set_reply_language", input: {} } }],
    ["content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: "{\"mo" } }],
    ["content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: "de\":\"en\"}" } }],
    ["message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 33 } }],
    ["message_stop", {}],
  ]);
  const p = parseMessagesResponse("text/event-stream", body);
  assert.equal(p.complete, true); assert.equal(p.stopReason, "tool_use"); assert.equal(p.text, "OK, ");
  assert.deepEqual(p.toolUses, [{ name: "set_reply_language", input: { mode: "en" } }]);
  assert.deepEqual(p.usage, { input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 33 });
  assert.equal(parseMessagesResponse("text/event-stream", body.split("message_delta")[0]!).complete, false); // cut off
  const j = parseMessagesResponse("application/json", JSON.stringify({ usage: { input_tokens: 5, output_tokens: 2 }, content: [{ type: "tool_use", name: "x", input: { a: 1 } }], stop_reason: "tool_use" }));
  assert.deepEqual(j.toolUses, [{ name: "x", input: { a: 1 } }]); assert.equal(j.complete, true);
  assert.equal(parseMessagesResponse("application/json", JSON.stringify({ type: "error", error: { type: "overloaded_error" } })).error, "overloaded_error");
});

test("2a-real model cost: reservation covers input at the write rate and all of max_tokens; cost from usage", () => {
  const body = { model: "claude-opus-5-5", max_tokens: 16000, system: [{ type: "text", text: "x".repeat(3000), cache_control: { type: "ephemeral" } }, { type: "text", text: "ctx" }], tools: [], messages: [{ role: "user", content: "你好" }] };
  const r = modelReserveUsd(body);
  assert.ok(r >= 16000 * 20 / 1e6 + 1000 * 8 / 1e6, String(r));
  assert.throws(() => modelReserveUsd({ ...body, model: "claude-unknown" }), /no price/);
  const t = requestTokens(body);
  assert.ok(t.prefix >= 1000 && t.tail < 50 && t.total >= t.prefix, JSON.stringify(t));
  // opus 5.5: input 4, output 20, write 8, read 0.2 per million
  assert.equal(modelCostUsd("claude-opus-5-5", { input_tokens: 1e6, output_tokens: 0 }), 4);
  assert.equal(+modelCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }).toFixed(6), 28.2);
  assert.throws(() => modelCostUsd("claude-opus-5-5", { input_tokens: -1 }), /invalid/);
});

test("2a-real estimate: fits the $1 cap with the dry run's sizes; the no-cache ceiling is reported beside it", () => {
  const e = estimateRun({ prefixTokens: 12_000, tailTokens: 1_500, outputTokensPerCall: 1_000, replyChars: 300, replySeconds: 25, model: "claude-opus-5-5" });
  assert.equal(e.modelCalls, 8); // two switching steps take two calls each
  assert.ok(e.totalUsd < SAY2A_REAL_CAP_USD, JSON.stringify(e));
  assert.ok(e.totalNoCacheUsd > e.totalUsd);
});

test("2a-real fake model: switches only through the real tool list, scripted by the author's words", () => {
  const msg = (content: unknown) => ({ role: "user", content });
  const withTool = { tools: [{ name: "set_reply_language" }], messages: [msg("用英文跟我聊吧")] };
  assert.deepEqual(fakeModelTurn(withTool).toolUse, { name: "set_reply_language", input: { mode: "en" } });
  assert.match(fakeModelTurn({ tools: [], messages: [msg("用英文跟我聊吧")] }).text!, /not offered/);
  const after = { tools: [{ name: "set_reply_language" }], messages: [msg("用英文跟我聊吧"), { role: "assistant", content: [] }, msg([{ type: "tool_result", tool_use_id: "t", content: "Saved" }])] };
  assert.equal(langOf(fakeModelTurn(after).text!), "en");
  const p = parseMessagesResponse("text/event-stream", fakeModelSse({ model: "claude-opus-5-5", ...withTool }));
  assert.deepEqual(p.toolUses, [{ name: "set_reply_language", input: { mode: "en" } }]); assert.equal(p.complete, true);
});

async function proxyWith(budget: Say2bBudget, upstream: string, fetchImpl?: typeof fetch) {
  const calls: ModelCall[] = [];
  let records = 0;
  const proxy = await startMessagesProxy({ upstream, budget, calls, step: () => "s1", record: async () => { records++; }, ...(fetchImpl ? { fetchImpl } : {}) });
  return { proxy, calls, records: () => records };
}
const msgBody = JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1000, stream: true, system: [{ type: "text", text: "sys" }], tools: [{ name: "set_reply_language" }], messages: [{ role: "user", content: "用英文跟我聊吧" }] });

test("2a-real proxy: forwards only POST /v1/messages; reserves, then settles from the reported usage; records the tool", async () => {
  const fake = await startFakeModel();
  let upstreamHits = 0;
  const counting = (async (u: any, i: any) => { upstreamHits++; return fetch(u, i); }) as typeof fetch;
  const budget = new Say2bBudget(1, 0);
  const { proxy, calls, records } = await proxyWith(budget, fake.url, counting);
  try {
    const r = await fetch(proxy.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "k" }, body: msgBody });
    assert.equal(r.status, 200);
    const p = parseMessagesResponse(r.headers.get("content-type") ?? "", await r.text()); // the body passed through intact
    assert.deepEqual(p.toolUses, [{ name: "set_reply_language", input: { mode: "en" } }]);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(calls[0]!.state, "settled"); assert.equal(calls[0]!.step, "s1");
    assert.deepEqual(calls[0]!.toolUses, [{ name: "set_reply_language", input: { mode: "en" } }]);
    assert.ok(calls[0]!.costUsd > 0 && calls[0]!.costUsd <= calls[0]!.reservedUsd);
    assert.equal(+budget.runUsd.toFixed(9), +calls[0]!.costUsd.toFixed(9)); assert.equal(budget.heldUsd < 1e-12, true);
    assert.ok(records() >= 2); // the reservation and the settlement both reach the ledger
    for (const [method, p2] of [["GET", "/v1/models"], ["POST", "/v1/messages/count_tokens"], ["POST", "/v1/complete"]] as const) {
      const x = await fetch(proxy.url + p2, { method, ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) });
      assert.equal(x.status, 404, p2);
    }
    assert.equal(upstreamHits, 1);
  } finally { await proxy.close(); await fake.close(); }
});

test("2a-real proxy: a call that would pass the cap is refused here (400, never sent) and halts the budget", async () => {
  let upstreamHits = 0;
  const never = (async () => { upstreamHits++; throw new Error("must not be called"); }) as unknown as typeof fetch;
  const budget = new Say2bBudget(1, 0.99);
  const { proxy, calls } = await proxyWith(budget, "http://127.0.0.1:9", never);
  try {
    const r = await fetch(proxy.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: msgBody });
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as any).error.message, /budget/);
    assert.equal(upstreamHits, 0); assert.equal(budget.halted, true); assert.equal(calls[0]!.state, "refused");
    assert.equal(budget.usedUsd, 0.99);
  } finally { await proxy.close(); }
});

test("2a-real proxy: an API error envelope is not billed; a cut-off stream keeps its whole reservation", async () => {
  const budget = new Say2bBudget(1, 0);
  const overloaded = (async () => new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "x" } }), { status: 529, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const a = await proxyWith(budget, "http://upstream", overloaded);
  try {
    const r = await fetch(a.proxy.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: msgBody });
    assert.equal(r.status, 529); await r.text();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(a.calls[0]!.state, "rejected-not-billed"); assert.equal(budget.runUsd, 0);
  } finally { await a.proxy.close(); }
  const cut = (async () => new Response(sse([["message_start", { message: { usage: { input_tokens: 10, output_tokens: 1 } } }]]), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  const b = await proxyWith(budget, "http://upstream", cut);
  try {
    const r = await fetch(b.proxy.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: msgBody });
    await r.text();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(b.calls[0]!.state, "retained");
    assert.equal(+budget.runUsd.toFixed(9), +b.calls[0]!.reservedUsd.toFixed(9));
  } finally { await b.proxy.close(); }
});
