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
import { localConnector } from "../src/core/localActions";
import { timingTable } from "../src/core/usage";

// PLAN_IMPROVE §11 0.1 — per-step timings in each usage line: names / counts / outcome enums only.
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"], usage: any = { input_tokens: 10, output_tokens: 2 }) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage } as any as Anthropic.Message);
const tool = (name: string, input: any) => msg([{ type: "tool_use", id: "tu" + Math.random().toString(16).slice(2), name, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Step = Anthropic.Message | Error | ((o: { signal?: AbortSignal }) => Promise<Anthropic.Message>);

async function setup(steps: Step[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0t-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const reg = new Registry();
  reg.register(localConnector({ wiki, marksDir: path.join(dir, "marks") }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "actions", "always.json")));
  const create: CreateMessage = async (_p, o) => {
    const st = steps.shift();
    if (!st) return text("好。");
    if (st instanceof Error) throw st;
    if (typeof st === "function") return st({ signal: o?.signal });
    return st;
  };
  const usageDir = path.join(dir, "usage");
  const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log"), actions, usageDir });
  const s = sessions.get(undefined);
  const lines = async () => { const f = await fs.readdir(usageDir); return (await fs.readFile(path.join(usageDir, f[0]!), "utf8")).trim().split("\n").map((l) => JSON.parse(l)); };
  return { a, s, lines, dir, actions };
}

test("the speak-while-writing counts come from the first call only, and hold numbers only", async () => {
  const e = await setup([
    msg([{ type: "text", text: "SECRET 已经改好了。我再查一下。" }, { type: "tool_use", id: "tu1", name: "search_wiki", input: { query: "q" } }], "tool_use"),
    text("已经保存了。还有一句。"),
  ]);
  await e.a.turn(e.s.id, "SECRET-WORDS", e.s);
  const [l] = await e.lines();
  assert.deepEqual(l.timing.earlyRead, { preToolSentences: 2, falseClaimsHeld: 1 });
  assert.ok(!JSON.stringify(l).includes("SECRET"));
  const plain = await setup([text("好的。")]);
  await plain.a.turn(plain.s.id, "你好", plain.s);
  assert.deepEqual((await plain.lines())[0].timing.earlyRead, { falseClaimsHeld: 0 });
});

test("timing: route / queue / build / each attempt / each tool / after / remainder, adding up", async () => {
  const slow = (m: Anthropic.Message, ms: number) => async () => { await wait(ms); return m; };
  const e = await setup([slow(tool("search_wiki", { query: "SECRET-QUERY" }), 30), slow(text("SECRET-REPLY 好的。"), 20)]);
  const t0 = Date.now();
  await e.a.turn(e.s.id, "SECRET-WORDS", e.s, undefined, { receivedAt: t0 - 5 });
  const [l] = await e.lines();
  const t = l.timing;
  assert.equal(l.model, "m", "the running assistant records its configured model, without inferring old records");
  assert.ok(t, "a timing record");
  assert.equal(t.attempts.length, 2);
  assert.ok(t.attempts[0].ms >= 25 && t.attempts[1].ms >= 15, "attempts timed");
  assert.deepEqual(t.attempts.map((a: any) => a.outcome), ["tool_use", "end_turn"]);
  assert.equal(t.attempts[0].inTotal, 10); assert.equal(t.attempts[0].out, 2);
  assert.deepEqual(t.tools.map((x: any) => [x.name, x.outcome]), [["search_wiki", "ok"]]);
  assert.ok(t.routeMs >= 55, "route time includes the 5 ms before the turn started");
  for (const k of ["queueMs", "buildMs", "afterMs", "remainderMs"]) assert.equal(typeof t[k], "number", k);
  const sum = t.queueMs + t.buildMs + t.attempts.reduce((a: number, x: any) => a + x.ms, 0) + t.tools.reduce((a: number, x: any) => a + x.ms, 0) + t.afterMs + t.remainderMs;
  assert.equal(sum, t.routeMs, "the remainder makes the parts add up to the route time");
  const raw = await fs.readFile(path.join(e.dir, "usage", (await fs.readdir(path.join(e.dir, "usage")))[0]!), "utf8");
  for (const w of ["SECRET-QUERY", "SECRET-REPLY", "SECRET-WORDS", e.s.id]) assert.equal(raw.includes(w), false, `no ${w}`);
});

test("timing: a failed attempt is timed too (finally), with its outcome; a thrown tool → outcome error", async () => {
  const boom = async () => { await wait(10); throw Object.assign(new Error("overloaded SECRET"), { status: 529 }); };
  const e = await setup([tool("no_such_tool", {}), boom]);
  await assert.rejects(e.a.turn(e.s.id, "一", e.s));
  const [l] = await e.lines();
  assert.equal(l.outcome, "failed");
  assert.deepEqual(l.timing.attempts.map((a: any) => a.outcome), ["tool_use", "error"]);
  assert.ok(l.timing.attempts[1].ms >= 8);
  assert.deepEqual(l.timing.tools.map((x: any) => x.outcome), ["error"]);
  assert.equal(JSON.stringify(l).includes("SECRET"), false, "never the error text");
});

test("timing: Stop during a model call → that attempt is 'aborted'", async () => {
  let started = false; // stop once the model call has REALLY started (a fixed 15 ms was flaky when the prompt build took longer)
  const hang = ({ signal }: { signal?: AbortSignal }) => { started = true; return new Promise<Anthropic.Message>((_, rej) => signal?.addEventListener("abort", () => rej(signal.reason ?? new Error("aborted")))); };
  const e = await setup([hang]);
  const p = e.a.turn(e.s.id, "一", e.s);
  for (let i = 0; i < 200 && !started; i++) await wait(5);
  e.actions.inflight.abortSession(e.s.id);
  const r = await p;
  assert.equal(r.stopped, true);
  const [l] = await e.lines();
  assert.equal(l.outcome, "stopped");
  assert.deepEqual(l.timing.attempts.map((a: any) => a.outcome), ["aborted"]);
});

test("timing: queue wait is measured when a second turn waits for the first", async () => {
  const e = await setup([async () => { await wait(40); return text("一"); }, text("二")]);
  const p1 = e.a.turn(e.s.id, "a", e.s);
  const p2 = e.a.turn(e.s.id, "b", e.s);
  await Promise.all([p1, p2]);
  const ls = await e.lines();
  assert.ok(ls[1].timing.queueMs >= 30, `queued ${ls[1].timing.queueMs}`);
});

test("timing table: medians per step from usage lines (offline / live cohorts)", () => {
  const L = (route: number, build: number, a: number[], tools: [string, number][]) => ({ timing: { routeMs: route, queueMs: 0, buildMs: build, attempts: a.map((ms) => ({ ms, inTotal: 1, out: 1, outcome: "end_turn" })), tools: tools.map(([name, ms]) => ({ name, ms, outcome: "ok" })), afterMs: 1, remainderMs: 0 } });
  const t = timingTable([L(1000, 10, [400, 300], [["search_wiki", 5]]), L(2000, 30, [900, 600], [["search_wiki", 15]]), L(3000, 20, [500, 400], [["read_mail", 100]])] as any);
  assert.equal(t.turns, 3);
  assert.equal(t.route.median, 2000);
  assert.equal(t.build.median, 20);
  assert.equal(t.firstAttempt.median, 500);
  assert.equal(t.attemptsPerTurn.median, 2);
  assert.deepEqual(Object.keys(t.tools).sort(), ["read_mail", "search_wiki"]);
  assert.equal(t.tools.search_wiki!.median, 15);
});

test("read-only registry (timing runs on live accounts): only R0 actions are registered, so no write tool exists", () => {
  const ro = new Registry({ readOnly: true });
  const noop = async () => ({});
  ro.register({ id: "c", label: "c", actions: [
    { name: "look", description: "d", tier: "R0", inputSchema: { type: "object", properties: {} }, preview: () => ({ title: "t" }), execute: noop } as any,
    { name: "send", description: "d", tier: "R2", inputSchema: { type: "object", properties: {} }, preview: () => ({ title: "t" }), execute: noop } as any,
  ] });
  assert.deepEqual(ro.tools().map((t) => t.name), ["look"]);
  assert.equal(ro.get("send"), null);
});
