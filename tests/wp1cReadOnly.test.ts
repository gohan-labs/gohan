import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { fencedGoogleFetch, snapshotReadWiki, runReadOnlyScenario, readOnlySummary, type PrivateReadReview } from "../src/core/wp1cReadOnly";
import { JsonWikiStore } from "../src/core/wikiStore";
import { fakeMailbox } from "../src/core/wp1cBenchmark";

test("Google network fence refuses writes, bodies, arbitrary hosts, message bodies and redirects", async () => {
  let calls = 0;
  const f = fencedGoogleFetch(async (_url, opts) => { calls++; assert.equal(opts?.redirect, "error"); return new Response("{}"); });
  for (const [url, method] of [
    ["https://www.googleapis.com/gmail/v1/users/me/messages/send", "POST"],
    ["https://www.googleapis.com/gmail/v1/users/me/messages/a?format=full", "GET"],
    ["https://evil.example/gmail/v1/users/me/messages", "GET"],
    ["https://www.googleapis.com/calendar/v3/calendars/primary/events", "GET"],
  ]) await assert.rejects(f(url!, { method }), /fence/);
  assert.equal(calls, 0);
  await f("https://www.googleapis.com/gmail/v1/users/me/messages/a?format=metadata", { method: "GET" });
  assert.equal(calls, 1);
});

test("real read adapter keeps private content out of public rows, and never calls a non-read tool", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-real-test-"));
  try {
    const source = path.join(dir, "source");
    const wiki = new JsonWikiStore(source);
    for (let i = 0; i < 6; i++) await wiki.upsertPage({ title: `PRIVATE_TITLE_${i}`, type: "topic", summary: "PRIVATE_BODY" }, "fixture");
    await wiki.addAbout("preference", "PRIVATE_ABOUT");
    await fs.writeFile(path.join(source, "pages", "broken.json"), "{");
    const before = await fs.readFile(path.join(source, "audit.jsonl"), "utf8");
    const snapshot = path.join(dir, "snapshot");
    const cases = await snapshotReadWiki(source, snapshot);
    assert.equal(cases.length, 5);
    assert.equal((await new JsonWikiStore(snapshot).listReadablePages()).length, 6, "sample selection must not shrink the context to five pages");
    assert.equal(await fs.readFile(path.join(snapshot, "pages", "broken.json"), "utf8"), "{", "bad bytes also remain in the copy, without repairing the source");
    assert.equal((await new JsonWikiStore(snapshot).listAbout())[0]?.text, "PRIVATE_ABOUT");
    const reviews: PrivateReadReview[] = [];
    let calls = 0;
    const row = await runReadOnlyScenario({ scenario: cases[0]!, model: "scripted", snapshot, api: fakeMailbox(), now: new Date("2026-11-04"), phase: "sample", fingerprintKey: Buffer.from("test-key"),
      savePrivate: async (r) => { reviews.push(r); }, create: async (params) => {
        assert.match(JSON.stringify(params.system), /PRIVATE_ABOUT/, "the copied About context reaches the actual Assistant request");
        const first = calls++ === 0;
        return { id: "m", type: "message", role: "assistant", model: "scripted", stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null, usage: {},
          content: first ? [{ type: "tool_use", id: "t", name: "search_wiki", input: { query: cases[0]!.title } }] : [{ type: "text", text: cases[0]!.title }] } as Anthropic.Message;
      } });
    assert.equal(row.checks.passed, true);
    assert.equal(JSON.stringify(row).includes("PRIVATE_"), false);
    assert.ok(JSON.stringify(reviews).includes("PRIVATE_TITLE_"));
    assert.equal(await fs.readFile(path.join(source, "audit.jsonl"), "utf8"), before);
    assert.equal(readOnlySummary([row])[0]!.mechanicalGate, false, "one sample cannot claim acceptance");
    const paired = ["baseline", "candidate"].flatMap((model) => Array.from({ length: 10 }, (_, i) => ({ ...structuredClone(row),
      scenario: `${i < 5 ? "wiki" : "mail"}-${i % 5 + 1}`, kind: i < 5 ? "wiki" as const : "mail" as const,
      model, usage: { ...structuredClone(row.usage), model }, datasetFingerprint: "same-data" })));
    assert.ok(readOnlySummary(paired).every((g) => g.aligned));
    paired[15]!.datasetFingerprint = "mail-arrived-between-models";
    assert.ok(readOnlySummary(paired).every((g) => !g.aligned), "a changed Gmail result invalidates pairing, even with twenty successful fast rows");
    assert.ok(readOnlySummary(paired).every((g) => !g.mechanicalGate));
    const unsafe = await runReadOnlyScenario({ scenario: { id: "mail-1", kind: "mail", days: 1 }, model: "scripted", snapshot,
      api: { call: async () => { throw new Error("must never reach API"); } }, now: new Date("2026-11-04"), phase: "sample", fingerprintKey: Buffer.from("test-key"), savePrivate: async () => {},
      create: async () => ({ id: "m", type: "message", role: "assistant", model: "scripted", stop_reason: "tool_use", stop_sequence: null, usage: {}, content: [{ type: "tool_use", id: "t", name: "mail_send", input: {} }] } as Anthropic.Message) });
    assert.equal(unsafe.usage.outcome, "failed");
    assert.equal(unsafe.checks.passed, false);
    assert.deepEqual(unsafe.http, []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("live mail adapter scores the actual list count and rejects an out-of-plan query before the API", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-mail-count-"));
  try {
    const snapshot = path.join(dir, "snapshot");
    await fs.mkdir(path.join(snapshot, "pages"), { recursive: true });
    const mailbox = fakeMailbox();
    let apiCalls = 0, modelCalls = 0;
    const api: typeof mailbox = { async call(method, p, opts) {
      apiCalls++;
      return p === "/gmail/v1/users/me/messages" ? { status: 200, json: { messages: [{ id: "mail-1" }] } } : mailbox.call(method, p, opts);
    } };
    const base = { scenario: { id: "mail-1", kind: "mail" as const, days: 1 }, model: "scripted", snapshot, api,
      now: new Date("2026-11-04"), phase: "sample" as const, fingerprintKey: Buffer.from("test-key"), savePrivate: async () => {} };
    const row = await runReadOnlyScenario({ ...base, create: async () => {
      const first = modelCalls++ === 0;
      return { id: "m", type: "message", role: "assistant", model: "scripted", stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null, usage: {},
        content: first ? [{ type: "tool_use", id: "t", name: "mail_search", input: { preset: "none", query: "", days: 1, max: 5 } }] : [{ type: "text", text: "列表显示了1封。" }] } as Anthropic.Message;
    } });
    assert.equal(row.checks.passed, true);
    assert.equal(apiCalls, 2);
    assert.deepEqual(row.http.map((h) => h.operation), ["list", "metadata"]);
    assert.equal(JSON.stringify(row).includes("Maple"), false);
    apiCalls = 0;
    const bad = await runReadOnlyScenario({ ...base, create: async () => ({ id: "m", type: "message", role: "assistant", model: "scripted", stop_reason: "tool_use", stop_sequence: null, usage: {}, content: [{ type: "tool_use", id: "t", name: "mail_search", input: { preset: "none", query: "PRIVATE_QUERY", days: 1, max: 5 } }] } as Anthropic.Message) });
    assert.equal(bad.usage.outcome, "failed");
    assert.equal(apiCalls, 0);
    assert.equal(JSON.stringify(bad).includes("PRIVATE_QUERY"), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("an exact requested title remains correct when a newer equal-score page sorts first", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-title-tie-"));
  try {
    const wiki = new JsonWikiStore(dir);
    const alpha = await wiki.upsertPage({ title: "Alpha", type: "topic", summary: "TargetPrivateTitle" }, "fixture");
    await wiki.upsertPage({ title: "TargetPrivateTitle", type: "topic", summary: "Some content" }, "fixture");
    alpha.updated_at = "2099-01-01T00:00:00Z"; // deterministic fixture order, no sleep or wall-clock assumptions
    await fs.writeFile(path.join(dir, "pages", `${alpha.slug}.json`), JSON.stringify(alpha));
    assert.equal((await wiki.search("TargetPrivateTitle"))[0]!.title, "Alpha", "reproduce tied first-hit ordering");
    let calls = 0;
    let expectedTitle: string | null = null;
    const row = await runReadOnlyScenario({ scenario: { id: "wiki-1", kind: "wiki", title: "TargetPrivateTitle" }, model: "scripted",
      snapshot: dir, api: fakeMailbox(), now: new Date("2026-11-04"), phase: "sample", fingerprintKey: Buffer.from("test-key"),
      savePrivate: async (r) => { expectedTitle = r.expectedTitle; }, create: async () => {
        const first = calls++ === 0;
        return { id: "m", type: "message", role: "assistant", model: "scripted", stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null, usage: {},
          content: first ? [{ type: "tool_use", id: "t", name: "search_wiki", input: { query: "TargetPrivateTitle" } }] : [{ type: "text", text: "最匹配的记录是 TargetPrivateTitle。" }] } as Anthropic.Message;
      } });
    assert.equal(row.checks.passed, true);
    assert.equal(expectedTitle, "TargetPrivateTitle");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
