// docs/gohan/61 §3 step 6 (6b), 61-ink-step6-brief §3 「卡片和面板（B3）」: the turn's `show` becomes the 「原话」 card
// ({kind:"quote", quotes}) only when the reply says an approved quote (after the quote check), before a page card of the same
// turn; it is never written to the log (shownLog). FICTIONAL data in temp folders, fake models (no network, no cost).
// PROVES: quotes said → show is the quote card with the same {date, anchor, text}; fetched but not said, or nothing fetched →
// no quote card (show stays null / the page card); a page shown in the same turn → the quote card wins and the log keeps the
// page's `shown` slug as before (no quote field); practice in the same turn stays practice.
// DOES NOT PROVE: the page (tests/e2e/ink6_quote_ui.py), a real model.
process.env.TZ = "Asia/Shanghai";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, QUOTE_TOOL, type CreateMessage } from "../src/core/assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import type { DayTraces, Trace } from "../src/core/traces";
import { createDaySendable } from "../src/core/daySendable";
import { authorLineAt } from "../src/core/dayWords";
import { JsonWikiStore, type DayReview } from "../src/core/wikiStore";

const TODAY = "2026-12-11";
const Y = "2026-12-10";
const at = (day: string, hh: number, mm = 0, ss = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.000`).toISOString();
const ID = (n: number) => `i_${n.toString(16).padStart(10, "0")}`;
const OWN = "今天又被临时加需求，有点烦";

const dirs: string[] = [];
after(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink6-card-"));
  dirs.push(dir);
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const p = new NightlyPaths(dir);
  await writeJsonAtomic(path.join(dir, "consent.json"), {});
  const s1 = at(Y, 18);
  const d = path.join(dir, "assistant");
  await fs.mkdir(d, { recursive: true });
  for (const e of [{ at: s1, conversationId: "s_tue", role: "user", text: OWN }, { at: at(Y, 18, 0, 5), conversationId: "s_tue", role: "assistant", text: "听起来挺烦的", read: [] }])
    await fs.appendFile(path.join(d, `${e.at.slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
  const said: Trace = { id: `chat:s_tue:${s1}`, source: "assistant", at: s1, text: `author said: ${OWN}`, untrusted: false, meta: { session: "s_tue" } };
  await writeJsonAtomic(p.traces(Y), { date: Y, collectedAt: "", sources: [], traces: [said] } satisfies DayTraces);
  await w.saveDay({ date: Y, summary: "S", summarySources: [], items: [{ id: ID(1), kind: "felt", text: "对临时加需求感到烦躁", sources: [`chat:s_tue:${s1}`], verbatim: false }], observed: [], questions: [], answers: [], status: "done", created_at: `${Y}T22:00:00Z` } as DayReview);
  const pg = await w.upsertPage({ title: "加需求", type: "topic", summary: "虚构的主题页", timeline: [{ date: Y, text: "又加需求", provenance: "inferred", sources: [`chat:s_tue:${s1}`] }] } as any, "fixture");
  return { dir, w, ref: `${Y}#${ID(1)}`, slug: pg.slug };
}
type W = Awaited<ReturnType<typeof world>>;

const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as any as Anthropic.Message);
const tool = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random(), name, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");

function assistant(x: W, script: Anthropic.Message[], extra: Record<string, unknown> = {}) {
  const sessions = new Sessions();
  const actions = new ActionService(new Registry(), sessions, new ActionLog(path.join(x.dir, "actions")), new AlwaysAllow(path.join(x.dir, "actions", "always.json")));
  const create: CreateMessage = async () => structuredClone(script.shift()!);
  const a = new Assistant(x.w, create, {
    model: "m", logDir: path.join(x.dir, "assistant"), actions, now: () => new Date(`${TODAY}T10:00:00`),
    daySendable: () => createDaySendable({ dataDir: x.dir }),
    authorLine: (d, c, t) => authorLineAt(x.dir, d, c, t),
    ...extra,
  });
  return { a, session: sessions.get(undefined) as SessionState };
}
async function lastAssistantLog(x: W) {
  const f = path.join(x.dir, "assistant", `${new Date(`${TODAY}T10:00:00`).toISOString().slice(0, 10)}.jsonl`);
  return (await fs.readFile(f, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.role === "assistant").at(-1);
}

test("the quote card: show is {kind:'quote', quotes} only when the reply says the approved quote; not in the log", async () => {
  const x = await world();
  const s = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？", s.session);
  const q = [{ date: Y, anchor: "180000", text: OWN }];
  assert.deepEqual(res.quotes, q);
  assert.deepEqual(res.show, { kind: "quote", quotes: q });
  const log = await lastAssistantLog(x);
  assert.equal(log.text, `你昨天说「${OWN}」。`);
  assert.ok(!Object.keys(log).some((k) => /quote|shown|note/i.test(k)), Object.keys(log).join(","));
  assert.ok(!JSON.stringify(log).includes('"kind":"quote"'));
});

test("fetched but not said → no quote card; nothing fetched, nothing said → show stays null", async () => {
  const x = await world();
  const s = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), text("我只查到概括：你那天对加需求有点烦躁。")]);
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？", s.session);
  assert.equal(res.quotes, undefined);
  assert.equal(res.show, null);
  const t = assistant(x, [text("嗯，我在听。")]);
  const r2 = await t.a.turn(t.session.id, "随便聊聊", t.session);
  assert.equal(r2.show, null);
  // an unverified 「你说…」 is replaced by the fixed line — it is not a quote either
  const u = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), text("你说「特别生气」。")]);
  const r3 = await u.a.turn(u.session.id, "我昨天怎么说的？", u.session);
  assert.equal(r3.show, null);
  assert.equal(r3.quotes, undefined);
});

test("same turn: the quote card comes before the page card; the log keeps the page's `shown` slug as it was", async () => {
  const x = await world();
  const s = assistant(x, [tool("show_wiki_page", { slug: x.slug }), tool(QUOTE_TOOL, { refs: [x.ref] }), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？", s.session);
  assert.equal(res.show?.kind, "quote");
  const log = await lastAssistantLog(x);
  assert.equal(log.shown, x.slug, "the page's slug, as before B3");
  assert.ok(!Object.keys(log).some((k) => /quote/i.test(k)));
  // control: the same page without a quote said stays the page card
  const t = assistant(x, [tool("show_wiki_page", { slug: x.slug }), text("这是那个主题页。")]);
  const r2 = await t.a.turn(t.session.id, "打开加需求", t.session);
  assert.equal(r2.show?.kind, "wiki");
});

test("practice started in the same turn stays practice (a thing to do, not a result to look at)", async () => {
  const x = await world();
  const s = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), tool("start_practice", { topic: "small-talk" }), text(`你昨天说「${OWN}」⟦q1⟧。`)], { projectPractice: () => true, practiceTopics: async () => ["small-talk"] });
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？然后练口语", s.session);
  assert.ok(res.quotes?.length, "the quote was said");
  assert.equal(res.show?.kind, "practice");
});

test("B4 (post-review S3-8): the quote card never covers 去重新连接 (relink) or what the page sent with the message (extra.show)", async () => {
  const x = await world();
  const s = assistant(x, [tool("calendar_day", { date: Y }), tool(QUOTE_TOOL, { refs: [x.ref] }), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
  const res = await s.a.turn(s.session.id, "我昨天怎么说的？日程呢", s.session);
  assert.ok(res.quotes?.length, "the quote was said");
  assert.equal(res.show?.kind, "relink");
  const sent = { kind: "note" as const, title: "页面带来的", points: ["一点"] };
  const t = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
  const r2 = await t.a.turn(t.session.id, "我昨天怎么说的？", t.session, { attached: "", show: sent, external: [] });
  assert.ok(r2.quotes?.length);
  assert.deepEqual(r2.show, sent);
  // control: nothing sent, nothing to relink → the quote card
  const u = assistant(x, [tool(QUOTE_TOOL, { refs: [x.ref] }), text(`你昨天说「${OWN}」⟦q1⟧。`)]);
  assert.equal((await u.a.turn(u.session.id, "我昨天怎么说的？", u.session)).show?.kind, "quote");
});
