import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setupFix } from "../src/core/providerError";
import { agentConnections, claudeLoggedIn } from "../src/core/agentConnections";
import { sendTurn } from "../src/server/services";

test("a missing key names the service and points at 连接服务", () => {
  const f = setupFix(new Error("ANTHROPIC_API_KEY is not set — the assistant needs it (see .env.example)."), "anthropic")!;
  assert.equal(f.kind, "missing");
  assert.match(f.message, /Anthropic/);
  assert.doesNotMatch(f.message, /\.env/);
  assert.equal(f.href, "/connections");
  assert.equal(setupFix(new Error("AZURE_SPEECH_REGION is not set or is not a region name"), "azure")!.kind, "missing");
});

test("a rejected key is told apart from no credit, for each provider's real error shape", () => {
  assert.equal(setupFix(Object.assign(new Error("401 invalid x-api-key"), { status: 401 }), "anthropic")!.kind, "invalid");
  assert.equal(setupFix(new Error("STT request failed (401): Incorrect API key"), "openai")!.kind, "invalid");
  assert.equal(setupFix(new Error("TTS request failed (403): denied"), "azure")!.kind, "invalid");
  const credit = setupFix(Object.assign(new Error('400 {"error":{"message":"Your credit balance is too low"}}'), { status: 400 }), "anthropic")!;
  assert.equal(credit.kind, "credit");
  assert.equal(credit.label, "去充值");
  assert.match(credit.href, /^https:\/\/console\.anthropic\.com/);
  assert.equal(setupFix(new Error('STT request failed (429): {"error":{"code":"insufficient_quota"}}'), "openai")!.kind, "credit");
});

test("the provider's own text never reaches the message", () => {
  const f = setupFix(new Error("STT request failed (401): Incorrect API key provided: sk-abc***wxyz"), "openai")!;
  assert.doesNotMatch(JSON.stringify(f), /wxyz/);
});

test("anything else stays on the normal error path", () => {
  assert.equal(setupFix(Object.assign(new Error("overloaded"), { status: 529 }), "anthropic"), null);
  assert.equal(setupFix(Object.assign(new Error("rate limited"), { status: 429 }), "anthropic"), null);
  assert.equal(setupFix(new Error("TTS request failed (500): oops"), "openai"), null);
  assert.equal(setupFix(Object.assign(new Error("forbidden"), { status: 403 }), "anthropic"), null);
});

test("a failed turn carries the fix to the page; other failures do not", async () => {
  const srv = http.createServer((req, res) => sendTurn(res, { id: "s" }, async () => {
    throw req.url === "/nokey" ? new Error("ANTHROPIC_API_KEY is not set") : new Error("boom");
  }));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const port = (srv.address() as any).port;
  try {
    const a = await (await fetch(`http://127.0.0.1:${port}/nokey`)).json() as any;
    assert.equal(a.setup.provider, "anthropic");
    assert.equal(a.sessionId, "s");
    const b = await (await fetch(`http://127.0.0.1:${port}/other`)).json() as any;
    assert.equal(b.setup, undefined);
  } finally { srv.close(); }
});

const base = { enabled: true, dataDir: "/tmp/x", env: {} as NodeJS.ProcessEnv };
const ok = async () => ({});

test("Claude Code: not installed, not logged in, ready", async () => {
  const missing = (await agentConnections({ ...base, findClaude: async () => null, codex: ok }))[0]!;
  assert.equal(missing.state, "missing");
  assert.match(missing.message, /桌面 App/);
  assert.equal((await agentConnections({ ...base, findClaude: async () => "/c", claudeLoggedIn: async () => false, codex: ok }))[0]!.state, "login");
  const ready = (await agentConnections({ ...base, findClaude: async () => "/c", claudeLoggedIn: async () => true, codex: ok }))[0]!;
  assert.equal(ready.state, "ready");
  assert.match(ready.message, /Git/);
});

test("Codex states never tell her to run a terminal command", async () => {
  const run = (msg: string) => agentConnections({ ...base, findClaude: async () => null, codex: async () => { throw new Error(msg); } }).then((r) => r[1]!);
  const unverified = await run("Codex 升级了（或换了），需要重新验证——运行 npm run probe:codex");
  assert.equal(unverified.state, "unverified");
  assert.doesNotMatch(unverified.message, /npm|终端/);
  assert.equal((await run("没有找到 Codex（~/.local/bin/codex）")).state, "missing");
  const login = await run("Codex 没有用 ChatGPT 登录——在终端里运行 codex login（不会用 API 密钥）");
  assert.equal(login.state, "login");
  assert.doesNotMatch(login.message, /终端/);
});

test("nothing is probed in a data copy", async () => {
  let touched = 0;
  const rows = await agentConnections({ ...base, enabled: false, findClaude: async () => { touched++; return "/c"; }, codex: async () => { touched++; } });
  assert.deepEqual(rows.map((r) => r.state), ["off", "off"]);
  assert.equal(touched, 0);
});

test("a CLI that cannot answer counts as not logged in", async () => {
  assert.equal(await claudeLoggedIn("/nonexistent/claude", {}), false);
});
