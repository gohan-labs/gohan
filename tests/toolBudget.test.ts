import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { Registry } from "../src/core/actions";
import { consentConnector, localConnector } from "../src/core/localActions";
import { docsConnector } from "../src/core/docsActions";
import { searchConnector } from "../src/core/search";
import { calendarConnector } from "../src/core/gcalActions";
import { agentConnector } from "../src/core/agents";
import { jobConnector } from "../src/core/jobTracker";
import { mailSendConnector } from "../src/core/mailSend";
import { webConnector } from "../src/core/web";
import { exportConnector } from "../src/core/cloudExport";
import { QUOTE_TOOL, STRICT_TOOL_LIMIT, TOOLS, WEEK_TOOL, modelTools } from "../src/core/assistant";

// The API rejects a request with more than 20 strict tools (400 "Too many strict tools (21)") — every message
// failed after agent_change was added (found in the P1 acceptance run, 2026-10-30). The SAME connectors as
// src/server/index.ts; construction only reads deps lazily, so stubs are enough.
const stub = {} as any;
function serverRegistry(o: { jobTracker: boolean }) {
  const reg = new Registry();
  reg.register(localConnector({ wiki: stub, marksDir: "/nonexistent" }));
  reg.register(docsConnector({ store: () => stub, create: stub, model: "m", transcript: () => [] }));
  reg.register(searchConnector(stub));
  reg.register(webConnector({ store: () => stub }));
  reg.register(exportConnector({ docs: () => stub, exporter: stub, available: () => [] })); // PLAN_CLOUD_DOCS review #11
  reg.register(calendarConnector({ api: () => null, records: stub }));
  reg.register(agentConnector({ svc: stub, allowed: async () => [] }));
  if (o.jobTracker) reg.register(jobConnector({ api: () => null, parse: () => stub, dataDir: "/nonexistent", docsRoot: async () => "/nonexistent", authorAddr: () => "" }));
  // mail drafts + send were missing here: the request was already at exactly 20 (found in PLAN_BROWSER P1)
  reg.register(mailSendConnector({ api: () => null, canSend: () => false, self: () => "", records: stub, docsRoot: async () => "/nonexistent", dry: () => true } as any));
  reg.register(consentConnector({ dataDir: "/nonexistent", findSource: async () => null }));
  return reg;
}
const strictCount = (ts: Anthropic.Tool[]) => ts.filter((t) => (t as { strict?: boolean }).strict).length;

test("the request the server sends has at most 20 strict tools (with and without the paused job tracker)", () => {
  for (const jobTracker of [false, true]) {
    const tools = modelTools(serverRegistry({ jobTracker }).tools() as Anthropic.Tool[]);
    const n = strictCount(tools);
    assert.ok(n <= STRICT_TOOL_LIMIT, `${n} strict tools (jobTracker=${jobTracker})`);
    assert.equal(new Set(tools.map((t) => t.name)).size, tools.length, "no duplicate tool names");
    for (const name of ["read_web", "read_web_part", "doc_save_web", "mail_draft", "mail_send", "cloud_doc_search", "cloud_doc_read", "doc_export"]) assert.ok(tools.some((t) => t.name === name), name);
    assert.ok(!tools.some((t) => ["agent_merge", "agent_ask_confirm", "project_read_permission", "search_query"].includes(t.name)), "server-only actions stay hidden");
  }
});

test("61 step 6 (B2): quote_own_words is in the request, NOT strict, and the strict count stays within 20", () => {
  for (const jobTracker of [false, true]) {
    const tools = modelTools(serverRegistry({ jobTracker }).tools() as Anthropic.Tool[]);
    const q = tools.find((t) => t.name === QUOTE_TOOL);
    assert.ok(q, "quote_own_words is sent");
    assert.notEqual((q as { strict?: boolean }).strict, true, "not strict (the handler checks its refs)");
    assert.ok(strictCount(tools) <= STRICT_TOOL_LIMIT, `${strictCount(tools)} strict tools (jobTracker=${jobTracker})`);
  }
});

test("61 step 7 (B2): week_summary is in the request, NOT strict, takes no input, and the strict count is still exactly 20", () => {
  for (const jobTracker of [false, true]) {
    const tools = modelTools(serverRegistry({ jobTracker }).tools() as Anthropic.Tool[]);
    const w = tools.find((t) => t.name === WEEK_TOOL);
    assert.ok(w, "week_summary is sent");
    assert.notEqual((w as { strict?: boolean }).strict, true, "not strict");
    assert.deepEqual(w!.input_schema, { type: "object", properties: {}, required: [], additionalProperties: false });
    if (!jobTracker) assert.equal(strictCount(tools), STRICT_TOOL_LIMIT, "the strict budget is unchanged (full at 20)");
    assert.ok(strictCount(tools) <= STRICT_TOOL_LIMIT, `${strictCount(tools)} strict tools (jobTracker=${jobTracker})`);
  }
});

test("modelTools refuses a request over the limit instead of sending one the API will reject", () => {
  const extra = Array.from({ length: STRICT_TOOL_LIMIT }, (_, i) => ({ name: `x${i}`, description: "", strict: true, input_schema: { type: "object" as const, properties: {} } }));
  assert.throws(() => modelTools(extra as Anthropic.Tool[]), /strict tools/);
  assert.ok(strictCount(TOOLS) < STRICT_TOOL_LIMIT);
});

test("the model has no terminal tool: no term* action in the server's registry or the tools it sends (PLAN_AGENTS §17f #6)", () => {
  for (const jobTracker of [false, true]) {
    const names = modelTools(serverRegistry({ jobTracker }).tools() as Anthropic.Tool[]).map((t) => t.name);
    assert.ok(!names.some((n) => /term|tmux|shell|terminal/i.test(n)), names.join(","));
  }
});
