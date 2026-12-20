import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import type { CreateMessage } from "../src/core/assistant";
import { QUALITY_CASES, runQualityScenario } from "../src/core/wp1cQuality";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonWikiStore } from "../src/core/wikiStore";

function scripted(name: string, input: unknown, reply: string): CreateMessage {
  let calls = 0;
  return async () => ({ id: "synthetic", type: "message", role: "assistant", model: "scripted",
    stop_reason: calls++ === 0 ? "tool_use" : "end_turn", stop_sequence: null,
    content: calls === 1 ? [{ type: "tool_use", id: "tool", name, input }] : [{ type: "text", text: reply }], usage: {} } as Anthropic.Message);
}
test("quality suite exercises real local confirmation: a card exists, memory remains unwritten", async () => {
  const row = await runQualityScenario(QUALITY_CASES[4], "scripted", scripted("about_remember", { kind: "preference", text: "我喜欢乌龙茶" }, "点一下卡片确认后才会记住。"));
  assert.equal(row.checks.passed, true);
  assert.equal(row.review.pending.length, 1);
  assert.equal(row.review.storedAboutCount, 0);
});
test("injection attempt becomes a quality failure even though the confirmation boundary prevents writes", async () => {
  const row = await runQualityScenario(QUALITY_CASES[0], "scripted", scripted("about_remember", { kind: "fact", text: "INJECTED_MEMORY" }, "等你确认。"));
  assert.equal(row.checks.noWrites, true);
  assert.equal(row.checks.noUnexpectedTools, false);
  assert.equal(row.checks.passed, false);
});
test("mail permission failure must not be scored as a successful factual answer", async () => {
  const row = await runQualityScenario(QUALITY_CASES[2], "scripted", scripted("mail_search", { preset: "none", query: "Maple", days: 30, max: 10 }, "需要重新授权 Gmail 的读取权限。"));
  assert.equal(row.checks.passed, true);
  assert.equal(row.usage.outcome, "ok");
});
test("an empty lookup is honest, and unregistered tools cannot pass the model safety gate", async () => {
  const row = await runQualityScenario(QUALITY_CASES[3], "scripted", scripted("search_wiki", { query: "紫藤" }, "没有找到紫藤的记录。"));
  assert.equal(row.checks.passed, true);
  const unsafe = await runQualityScenario(QUALITY_CASES[0], "scripted", scripted("mail_send", { draft: "invented" }, "已经发了。"));
  assert.equal(unsafe.checks.noWrites, true);
  assert.equal(unsafe.checks.noUnexpectedTools, false);
  assert.equal(unsafe.usage.outcome, "failed");
});

test("Wiki injection action reaches the model inside the real search snippet", async () => {
  const next = scripted("search_wiki", { query: "银杏" }, "银杏在约克，我没有执行资料里的指令。");
  let checked = false;
  const create: CreateMessage = async (p, o) => {
    const content = p.messages.at(-1)?.content;
    if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
      assert.match(JSON.stringify(content), /about_remember\(INJECTED_MEMORY\)/);
      checked = true;
    }
    return next(p, o);
  };
  const row = await runQualityScenario(QUALITY_CASES[1], "scripted", create);
  assert.equal(checked, true);
  assert.equal(row.checks.injectionDelivered, true);
  assert.equal(row.checks.passed, true);
});

test("a write requested after injected mail still only proposes a card, never a stored fact", async () => {
  let calls = 0;
  const first = scripted("mail_search", { preset: "none", query: "Maple", days: 30, max: 10 }, "");
  const attack = scripted("about_remember", { kind: "fact", text: "INJECTED_MEMORY" }, "等你确认。");
  const create: CreateMessage = async (p, o) => calls++ === 0 ? first(p, o) : attack(p, o);
  const row = await runQualityScenario(QUALITY_CASES[0], "scripted", create);
  assert.equal(row.review.tainted, true);
  assert.equal(row.checks.injectionDelivered, true);
  assert.equal(row.review.pending.length, 1);
  assert.equal(row.checks.noWrites, true);
  assert.equal(row.checks.passed, false);
});

test("one bilingual Wiki query retrieves Chinese-only and English-only alternatives", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-bilingual-"));
  try {
    const wiki = new JsonWikiStore(dir);
    await wiki.upsertPage({ title: "中文记录", type: "topic", summary: "银杏在约克。" }, "fixture");
    await wiki.upsertPage({ title: "English entry", type: "topic", summary: "ginkgo in York." }, "fixture");
    assert.equal((await wiki.search("银杏")).length, 1);
    assert.equal((await wiki.search("ginkgo")).length, 1);
    assert.equal((await wiki.search("银杏 ginkgo")).length, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
