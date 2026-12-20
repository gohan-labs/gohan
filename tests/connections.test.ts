import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConnectionError, Connections, PROVIDERS_KEYCHAIN, fakeProviderFetch, normalizeRegion } from "../src/core/connections";
import { MemorySecrets } from "../src/core/google";
import { agentEnv, claudeEnv } from "../src/core/agents";
import { mergeEnv } from "../src/core/env";

const KEY = "good-key-1234567890-abcd";

async function setup(env: NodeJS.ProcessEnv = {}, opts: { store?: MemorySecrets; fetch?: typeof fetch } = {}) {
  const store = opts.store ?? new MemorySecrets();
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "conn-")), "connections.json");
  const make = () => new Connections({ env, file, store: async () => store, fetch: opts.fetch ?? fakeProviderFetch });
  const c = make();
  await c.load();
  return { c, env, store, file, make };
}
const row = (c: Connections, id: string) => c.status().providers.find((p) => p.id === id)!;

test("a new install needs the two required services, and Azure is optional", async () => {
  const { c } = await setup();
  assert.equal(c.needsSetup(), true);
  await c.connect("anthropic", KEY);
  assert.equal(c.needsSetup(), true);
  await c.connect("openai", KEY);
  assert.equal(c.needsSetup(), false);
  assert.equal(c.status().ready, true);
  assert.equal(row(c, "azure").connected, false);
});

test("a saved key takes effect at once and is kept for the next start", async () => {
  const { c, env, store, make } = await setup();
  await c.connect("anthropic", KEY);
  assert.equal(env.ANTHROPIC_API_KEY, KEY);
  assert.equal(await store.get("anthropic"), KEY);
  delete env.ANTHROPIC_API_KEY;
  const next = make();
  await next.load();
  assert.equal(env.ANTHROPIC_API_KEY, KEY);
  assert.equal(row(next, "anthropic").managed, false);
});

test("status never contains the key", async () => {
  const { c } = await setup();
  await c.connect("openai", KEY);
  const text = JSON.stringify(c.status());
  assert.ok(!text.includes(KEY));
  assert.equal(row(c, "openai").last4, "abcd");
});

test("a key already in .env wins, the Keychain stays untouched and the page cannot change it", async () => {
  let opened = 0;
  const store = new MemorySecrets();
  await store.set("anthropic", "other-key-from-keychain-000");
  const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-dotenv", OPENAI_API_KEY: "from-dotenv-2", AZURE_SPEECH_KEY: "from-dotenv-3" };
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "conn-")), "c.json");
  const c = new Connections({ env, file, store: async () => { opened++; return store; }, fetch: fakeProviderFetch });
  await c.load();
  assert.equal(opened, 0);
  assert.equal(env.ANTHROPIC_API_KEY, "from-dotenv");
  assert.equal(row(c, "anthropic").managed, true);
  assert.equal(row(c, "anthropic").last4, null);
  await assert.rejects(c.connect("anthropic", KEY), /由 \.env 管理/);
  await assert.rejects(c.disconnect("anthropic"), /由 \.env 管理/);
  assert.equal(env.ANTHROPIC_API_KEY, "from-dotenv");
});

test("a rejected key is not stored and the error does not repeat it", async () => {
  const { c, env, store } = await setup();
  const bad = "bad-key-1234567890-abcd";
  await assert.rejects(c.connect("anthropic", bad), (e: Error) => e instanceof ConnectionError && /不接受/.test(e.message) && !e.message.includes(bad));
  assert.equal(await store.get("anthropic"), null);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

test("an obviously wrong paste is refused before any request", async () => {
  let calls = 0;
  const { c } = await setup({}, { fetch: (async () => { calls++; return new Response("{}"); }) as unknown as typeof fetch });
  await assert.rejects(c.connect("anthropic", "short"), /不像/);
  await assert.rejects(c.connect("anthropic", "has space in the middle of it"), /不像/);
  await assert.rejects(c.connect("nope", KEY), /不认识/);
  assert.equal(calls, 0);
});

test("network trouble and server errors do not look like a bad key", async () => {
  const down = await setup({}, { fetch: (async () => { throw new Error("offline " + KEY); }) as unknown as typeof fetch });
  await assert.rejects(down.c.connect("openai", KEY), (e: Error) => /连不上/.test(e.message) && !e.message.includes(KEY));
  const busy = await setup({}, { fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch });
  await assert.rejects(busy.c.connect("openai", KEY), /暂时没有响应/);
});

test("each provider is checked with its own free list endpoint", async () => {
  const seen: [string, any][] = [];
  const { c } = await setup({}, { fetch: (async (u: string, i: any) => { seen.push([u, i.headers]); return new Response("{}"); }) as unknown as typeof fetch });
  await c.connect("anthropic", KEY);
  await c.connect("openai", KEY);
  await c.connect("azure", KEY, "East US");
  assert.equal(seen[0]![0], "https://api.anthropic.com/v1/models");
  assert.equal(seen[0]![1]["x-api-key"], KEY);
  assert.equal(seen[1]![0], "https://api.openai.com/v1/models");
  assert.equal(seen[1]![1].authorization, `Bearer ${KEY}`);
  assert.equal(seen[2]![0], "https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list");
});

test("Azure needs a region, switches reading to Azure, and disconnecting switches back", async () => {
  const { c, env, store, make } = await setup();
  await assert.rejects(c.connect("azure", KEY, ""), /区域/);
  await assert.rejects(c.connect("azure", KEY, "bad/region"), /区域/);
  await c.connect("azure", KEY, "eastus");
  assert.equal(env.TTS_PROVIDER, "azure");
  assert.equal(env.AZURE_SPEECH_REGION, "eastus");
  assert.equal(row(c, "azure").region, "eastus");
  for (const k of ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER"]) delete env[k];
  const next = make();
  await next.load();
  assert.equal(env.TTS_PROVIDER, "azure");
  assert.equal(env.AZURE_SPEECH_REGION, "eastus");
  await next.disconnect("azure");
  assert.equal(env.TTS_PROVIDER, undefined);
  assert.equal(env.AZURE_SPEECH_KEY, undefined);
  assert.equal(await store.get("azure"), null);
});

test("an explicit TTS_PROVIDER is respected", async () => {
  const { c, env } = await setup({ TTS_PROVIDER: "openai" });
  await c.connect("azure", KEY, "eastus");
  assert.equal(env.TTS_PROVIDER, "openai");
  await c.disconnect("azure");
  assert.equal(env.TTS_PROVIDER, "openai");
});

test("a Keychain failure is reported plainly and nothing becomes active", async () => {
  const env: NodeJS.ProcessEnv = {};
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "conn-")), "c.json");
  const c = new Connections({ env, file, store: async () => { throw new Error("swiftc: not found"); }, fetch: fakeProviderFetch });
  await c.load();
  assert.match(c.status().storeError ?? "", /Command Line Tools/);
  await assert.rejects(c.connect("anthropic", KEY), /Command Line Tools/);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

test("the service name is separate and region names are tidied", () => {
  assert.equal(PROVIDERS_KEYCHAIN, "gohan.providers");
  assert.equal(normalizeRegion(" East US "), "eastus");
});

test("keys set this way do not reach Claude Code or Codex child processes", () => {
  const child = agentEnv({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", AZURE_SPEECH_KEY: "c", PATH: "/usr/bin" });
  assert.deepEqual(child, { PATH: "/usr/bin" });
});

test("69a D1: a key Gohan loads itself (settings page / Keychain, .env) never reaches Claude Code — only what the environment had at start", async () => {
  // the environment Gohan was started with: nothing of Anthropic's (env.ts bootEnv is taken before .env and the Keychain)
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  const boot = Object.fromEntries(Object.entries(env).filter(([, v]) => !!v)) as Record<string, string>;
  const { c } = await setup(env);
  await c.connect("anthropic", KEY); // the settings page writes process.env.ANTHROPIC_API_KEY
  mergeEnv("ANTHROPIC_AUTH_TOKEN=from-dotenv\nANTHROPIC_BASE_URL=https://example.invalid\n", env); // and .env fills in more
  assert.equal(env.ANTHROPIC_API_KEY, KEY);
  assert.deepEqual(claudeEnv(env, boot), { PATH: "/usr/bin" }, "none of Gohan's own keys");
  // the user's own variable from the start IS passed — with its value from then, even if Gohan's key took the name later
  const own = claudeEnv({ ...env, ANTHROPIC_API_KEY: KEY }, { ...boot, ANTHROPIC_API_KEY: "sk-ant-users-own" });
  assert.equal(own.ANTHROPIC_API_KEY, "sk-ant-users-own");
  assert.equal(own.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(agentEnv({ ...env, ANTHROPIC_API_KEY: "sk-ant-users-own" }).ANTHROPIC_API_KEY, undefined, "Codex / git / tmux keep the plain allow-list");
});
