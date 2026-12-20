import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore, aboutForTurn, type AboutItem } from "../src/core/wikiStore";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";
import { MailRecords, mailSendConnector, notePrivate } from "../src/core/mailSend";

// PLAN_IMPROVE §11 0.5 — about-me in the turn (the cheap half): only items the AUTHOR confirmed, in their own cached
// system block; legacy / untrusted / proposed never appear as fact; show_wiki_page("about") works.
const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
const say = (t: string) => msg([{ type: "text", text: t }], "end_turn");
const call = (name: string, input: any) => msg([{ type: "tool_use", id: "t" + Math.random().toString(16).slice(2), name, input }], "tool_use");

async function setup(steps: Anthropic.Message[] = [], o: { mail?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp0a-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const sent: any[] = [];
  const create: CreateMessage = async (p) => { sent.push(structuredClone(p)); return steps.shift() ?? say("好。"); };
  const reg = new Registry();
  if (o.mail) reg.register(mailSendConnector({ api: () => ({ call: async () => ({ status: 404, json: null }) }) as any, canSend: () => true, self: () => "me@gmail.example", records: new MailRecords(path.join(dir, "mail")), docsRoot: async () => path.join(dir, "docs"), dry: () => true }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "always.json")));
  const a = new Assistant(wiki, create, { model: "m", logDir: path.join(dir, "log"), actions });
  return { dir, wiki, a, sent, s: sessions.get(undefined) };
}
const legacy = (dir: string, items: Partial<AboutItem>[]) => fs.writeFile(path.join(dir, "wiki", "about.json"), JSON.stringify(items.map((x, i) => ({ id: `a_l${i}`, kind: "fact", status: "confirmed", created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", ...x }))));

test("only author-confirmed items: add / confirm / edit set confirmedBy; legacy and confirmed-untrusted are excluded; proposed never", async () => {
  const e = await setup();
  await fs.mkdir(path.join(e.dir, "wiki"), { recursive: true });
  await legacy(e.dir, [{ text: "LEGACY 我以前说过的" }, { text: "UNTRUSTED 邮件里说的", source: "assistant (session had read untrusted content)" }]);
  const added = await e.wiki.addAbout("goal", "三个月内找到产品经理的工作");
  assert.equal(added.confirmedBy, "author");
  const p = await e.wiki.proposeAbout("preference", "PROPOSED 喜欢早上开会", "assistant (session had read untrusted content)");
  assert.equal(p.confirmedBy, undefined);
  let sel = aboutForTurn(await e.wiki.listAbout());
  assert.deepEqual(sel.map((x) => x.text), ["三个月内找到产品经理的工作"]);
  await e.wiki.confirmAbout("a_l0"); // the author confirms a legacy item later → eligible
  await e.wiki.editAbout(p.id, "我喜欢早上开会"); // an edit is the author's words
  sel = aboutForTurn(await e.wiki.listAbout());
  assert.deepEqual(sel.map((x) => x.text).sort(), ["LEGACY 我以前说过的", "三个月内找到产品经理的工作", "我喜欢早上开会"].sort());
  assert.equal(sel.some((x) => x.text.includes("UNTRUSTED")), false);
});

test("≤ 20 items, newest first, ≤ 120 chars each", () => {
  const items: AboutItem[] = Array.from({ length: 25 }, (_, i) => ({ id: `a${i}`, kind: "fact", text: (i === 24 ? "长".repeat(200) : `第${i}条`), status: "confirmed", confirmedBy: "author", created_at: "", updated_at: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z` }));
  const sel = aboutForTurn(items);
  assert.equal(sel.length, 20);
  assert.equal(sel[0]!.id, "a24");
  assert.equal(sel.at(-1)!.id, "a5");
  assert.ok(sel[0]!.text.length <= 120);
  assert.ok(sel[0]!.text.endsWith("…"));
});

test("a fresh conversation gets the block right after SYSTEM with a cache breakpoint; the volatile block stays last", async () => {
  const e = await setup();
  await e.wiki.addAbout("fact", "我住在上海");
  await e.a.turn("c1", "我住在哪？", e.s);
  const sys = e.sent[0].system;
  assert.equal(sys.length, 3);
  assert.ok(sys[0].cache_control && sys[1].cache_control, "SYSTEM and about-me are cached");
  assert.match(sys[1].text, /我住在上海/);
  assert.match(sys[2].text, /^Today is/);
  assert.equal(sys[2].cache_control, undefined);
});

test("no confirmed items → no block (nothing empty sent)", async () => {
  const e = await setup();
  await e.wiki.proposeAbout("fact", "PROPOSED", "x");
  await e.a.turn("c1", "嗨", e.s);
  assert.equal(e.sent[0].system.length, 2);
  assert.equal(JSON.stringify(e.sent[0]).includes("PROPOSED"), false);
});

test("show_wiki_page('about') → a synthetic page of confirmed items only", async () => {
  const e = await setup([call("show_wiki_page", { slug: "about" }), say("这是关于你的页。")]);
  await e.wiki.addAbout("goal", "找到产品经理的工作");
  await e.wiki.proposeAbout("fact", "PROPOSED 别显示", "x");
  const r = await e.a.turn("c1", "打开关于我", e.s);
  assert.equal(r.show?.kind, "wiki");
  const pg = (r.show as any).page;
  assert.equal(pg.slug, "about");
  assert.equal(pg.title, "关于我");
  assert.deepEqual(pg.timeline.map((x: any) => x.text), ["（目标）找到产品经理的工作"]);
  assert.equal(JSON.stringify(e.sent[1].messages).includes("PROPOSED"), false);
});

test("a corrupt about.json → no block, a hint for the model, the turn answers", async () => {
  const e = await setup();
  await fs.mkdir(path.join(e.dir, "wiki"), { recursive: true });
  await fs.writeFile(path.join(e.dir, "wiki", "about.json"), "[{oops");
  const r = await e.a.turn("c1", "嗨", e.s);
  assert.equal(r.reply, "好。");
  assert.equal(e.sent[0].system.length, 2);
  assert.match(e.sent[0].system[1].text, /有 1 页读不了：关于我（文件没动）/);
});

test("an about-me fact copied into an unrelated draft is flagged by the private-text hint", async () => {
  const e = await setup([call("mail_draft", { draft: "", reply_to: "", reply_all: false, to: ["bob@example.com"], cc: [], subject: "周四", body: "周四可以。我的电话是 13812345678。" }), say("草稿好了")], { mail: true });
  await e.wiki.addAbout("fact", "我的电话是 13812345678");
  const r = await e.a.turn("c1", "给 bob@example.com 写封信说周四可以", e.s);
  const card = r.pending?.find((v) => v.action === "mail_draft");
  assert.ok(card, JSON.stringify(e.sent.at(-1)?.messages?.at(-1)));
  assert.match(card!.preview.warning ?? "", /13812345678.*关于我/);
  void notePrivate;
});
