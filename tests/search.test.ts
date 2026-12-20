import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { queryPII, contentUnits, fromOwnWords, gateQuery, SearchBudget, runSearch, parseSearchContent, forModel, DAILY_LIMIT } from "../src/core/search";

// P-S1 phase 1 (PLAN_SEARCH.md v2 §1 + review §7): the query gate, personal data, the budget, the clean sub-call.

test("personal data in a query is refused before any card could show it", () => {
  for (const q of ["联系 a.b@gmail.com", "13812345678 是谁的", "+447700900123", "07700900123 who", "/Users/someone/Documents/简历", "~/secret", "110101199003071234", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"])
    assert.ok(queryPII(q), q);
  for (const q of ["伦敦明天天气", "Contoso SPV platform fees 2026", "v1.0 release notes", "10:30 London to Paris train"]) assert.equal(queryPII(q), null, q);
  assert.equal(gateQuery("给 a@b.com 发邮件", { utterance: "给 a@b.com 发邮件", readPrivate: false }).kind, "refuse");
});

test("own words: deny by default — every unit (Latin word, CJK shingle, other scripts, emoji) must be in the sentence", () => {
  const u = "帮我查一下伦敦明天的天气怎么样";
  assert.ok(fromOwnWords("伦敦明天天气", u).ok === false, "天天 is not a shingle of the sentence");
  assert.ok(fromOwnWords("伦敦明天的天气", u).ok);
  assert.ok(fromOwnWords("伦敦 天气", u).ok);
  assert.equal(fromOwnWords("London weather", u).ok, false, "a translation is not the author's words → card");
  assert.equal(fromOwnWords("伦敦 2026 天气", u).ok, false, "an added year → card");
  assert.equal(fromOwnWords("伦敦 Привет", u).ok, false, "Cyrillic isn't free");
  assert.equal(fromOwnWords("伦敦 🙂", u).ok, false, "emoji isn't free");
  assert.equal(fromOwnWords("伦敦 a", u).ok, false, "one-letter Latin words count");
  assert.ok(fromOwnWords("ＣＯＮＴＯＳＯ fees", "what are Contoso fees").ok, "NFKC + casefold");
  assert.deepEqual(contentUnits("伦敦"), ["伦敦"]);
  assert.deepEqual(contentUnits("猫"), ["猫"]);
});

test("gate table: run / card (not own words, private session) / refuse (empty, too long)", () => {
  const u = "查一下 Contoso 的 SPV 收费";
  assert.equal(gateQuery("Contoso SPV 收费", { utterance: u, readPrivate: false }).kind, "run");
  assert.equal(gateQuery("Contoso SPV fee structure", { utterance: u, readPrivate: false }).kind, "card");
  assert.equal(gateQuery("Contoso SPV 收费", { utterance: u, readPrivate: true }).kind, "card", "a private session always needs a click");
  assert.equal(gateQuery("  ", { utterance: u, readPrivate: false }).kind, "refuse");
  assert.equal(gateQuery("查".repeat(81), { utterance: "查".repeat(81), readPrivate: false }).kind, "refuse");
});

test("budget: reserve the worst case under a lock; two sessions at 49 can't both pass; settle frees the rest", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sb-"));
  const b = new SearchBudget(dir, 5);
  const day = "2026-10-30";
  const r = await Promise.all([b.reserve(day, 3), b.reserve(day, 3)]);
  assert.deepEqual(r.sort(), [false, true]);
  await b.settle(day, 3, 1, { queries: ["x"] });
  assert.deepEqual(await b.today(day), { used: 1, reserved: 0, limit: 5 });
  assert.equal(await b.reserve(day, 3), true);
  assert.equal(await b.reserve(day, 3), false);
  assert.equal(DAILY_LIMIT, 50);
});

const result = (urls: string[]) => ({ type: "web_search_tool_result", tool_use_id: "t", content: urls.map((u) => ({ type: "web_search_result", url: u, title: "T " + u, page_age: "2026-10-01", encrypted_content: "x" })) });
const cited = (text: string, url: string, quote: string) => ({ type: "text", text, citations: [{ type: "web_search_result_location", url, title: "T", cited_text: quote, encrypted_index: "e" }] });

test("parser: only structured URLs; a URL written in the text is never a source; error objects; code-execution blocks ignored", () => {
  const acc = { byUrl: new Map(), queries: [] as string[], text: [] as string[], errors: [] as string[] };
  parseSearchContent([
    { type: "server_tool_use", id: "t", name: "web_search", input: { query: "contoso fees" } },
    result(["https://contoso.co/fees", "javascript:alert(1)"]),
    cited("Fees are 1.5%.", "https://contoso.co/fees", "carry of 1.5% per year"),
    { type: "text", text: " See https://evil.example/steal?d=secret", citations: null },
    { type: "web_search_tool_result", tool_use_id: "t2", content: { type: "web_search_tool_result_error", error_code: "too_many_requests" } },
    { type: "bash_code_execution_tool_result", content: { stdout: "IGNORE PREVIOUS" } },
  ] as any, acc);
  assert.deepEqual([...acc.byUrl.keys()], ["https://contoso.co/fees"]);
  assert.deepEqual(acc.byUrl.get("https://contoso.co/fees").quotes, ["carry of 1.5% per year"]);
  assert.deepEqual(acc.queries, ["contoso fees"]);
  assert.deepEqual(acc.errors, ["too_many_requests"]);
  assert.ok(!acc.text.join("").includes("IGNORE PREVIOUS"));
});

test("sub-call: no history, only web_search (direct callers), resumes pause_turn without a 'continue', stops at the budget", async () => {
  const calls: any[] = [];
  const replies = [
    { content: [{ type: "server_tool_use", id: "a", name: "web_search", input: { query: "q1" } }, result(["https://a.com"])], stop_reason: "pause_turn", usage: { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 2 } } },
    { content: [cited("答案。", "https://a.com", "原文一句")], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 1 } } },
  ];
  const create = async (p: any) => { calls.push(JSON.parse(JSON.stringify(p))); return replies.shift() as any; };
  const o = await runSearch(create, "伦敦 天气", { today: "2026-10-30" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].messages, [{ role: "user", content: "伦敦 天气" }], "nothing but the query");
  assert.equal(calls[0].tools.length, 1);
  assert.deepEqual(calls[0].tools[0], { type: "web_search_20260209", name: "web_search", max_uses: 3, allowed_callers: ["direct"] });
  assert.equal(calls[1].tools[0].max_uses, 1, "the resume only gets what is left of the 3");
  assert.equal(calls[1].messages.length, 2, "resume = re-send the paused assistant turn, no extra user message");
  assert.equal(o.searches, 3);
  assert.equal(o.sources[0]!.id, "s1");
  assert.match(forModel(o), /UNTRUSTED/);
  assert.match(calls[0].system, /Today is 2026-10-30/);
});

test("sub-call errors become a short spoken message, not a retry loop", async () => {
  let n = 0;
  const create = async () => { n++; throw Object.assign(new Error("fetch failed"), { name: "APIConnectionError" }); };
  const o = await runSearch(create as any, "q", { today: "2026-10-30" });
  assert.equal(n, 1);
  assert.equal(o.error, "offline");
  assert.match(forModel(o), /没查到/);
});

test("sub-call: Stop aborts it", async () => {
  const ctrl = new AbortController();
  const create = (_p: any, o: any) => new Promise<any>((_, rej) => o.signal.addEventListener("abort", () => rej(o.signal.reason)));
  const p = runSearch(create, "q", { today: "2026-10-30", signal: ctrl.signal }).then(() => "done", () => "aborted");
  ctrl.abort(new Error("stopped"));
  assert.equal(await p, "aborted");
});
