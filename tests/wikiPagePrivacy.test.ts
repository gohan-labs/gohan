import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { Sessions, type SessionState } from "../src/core/actions";
import { NightlyPaths, writeJsonAtomic } from "../src/core/nightly";
import { type DayTraces, type Trace } from "../src/core/traces";
import { createDaySendable } from "../src/core/daySendable";
import { JsonWikiStore, type DayReview, type DaySendableCheck, type PageInput } from "../src/core/wikiStore";

// docs/gohan/68 (S1 + S2, author 12-20: 1c = c1, 2a, 3a): show_wiki_page sends a topic page's entries only as search_wiki
// would (one function: topicEntryCheck), and earlier search_wiki / show_wiki_page results in a conversation are checked
// again before every turn. Fictional data in temp folders; the model is a fake `create`; every 「不送」 is asserted on the
// WHOLE tool_result string the fake model received (or the whole `messages` of a later call), with a control that the
// passing text is there.
// PROVES: a pointed entry shows its item's CURRENT words or nothing (never the snapshot) — held item, gone item, excluded
// day, excluded days unreadable, no daySendable; older entries without itemRef follow the nightly's heldSources rule (a
// memory-off project's record → not sent; no sources / unstored ids → sent; a fully revoked project's kept record → sent,
// author-approved c1); team-file lines (origin drive:) never; filter before the 8; taint only on what is sent; `read`
// gets the projects behind sent entries; 「关于我」 unchecked; the screen gets the resolved, unfiltered page; after a memory
// switch-off the next turn's messages no longer hold the earlier results' text, other tool results untouched; a
// conversation without wiki results builds no check.
// DOES NOT PROVE: what a real model does with the results; the model's own earlier replies retelling the text (they stay
// in the history — known issue); quote_own_words / week_summary earlier results (3a: not rechecked — known issue).

const TODAY = "2026-12-08";
const Y = "2026-12-07";
const D2 = "2026-12-06";
const at = (day: string, hh: number) => new Date(`${day}T${String(hh).padStart(2, "0")}:00:00.000`).toISOString();

async function world() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wpp-"));
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const p = new NightlyPaths(dir);
  const secret = `proj:${path.join(dir, "code", "quiet-heron")}`;
  const open = `proj:${path.join(dir, "code", "open-kite")}`;
  return { dir, w, p, secret, open };
}
type W = Awaited<ReturnType<typeof world>>;
async function consent(x: W, secret: "granted" | "revoked" | "memory-off") {
  await writeJsonAtomic(path.join(x.dir, "consent.json"), {
    [x.open]: { granted: true, at: "x", label: "open-kite", path: x.open.slice(5) },
    [x.secret]: { granted: secret !== "revoked", at: "x", label: "quiet-heron", path: x.secret.slice(5) },
    ...(secret === "memory-off" ? { [`memory:${x.secret}`]: { granted: false, at: "x", label: "quiet-heron", path: x.secret.slice(5) } } : {}),
  });
}
const traces = (x: W, day: string, ts: Trace[]) => writeJsonAtomic(x.p.traces(day), { date: day, collectedAt: "", sources: [], traces: ts } satisfies DayTraces);
const said = (conv: string, when: string, text: string): Trace => ({ id: `chat:${conv}:${when}`, source: "assistant", at: when, text: `author said: ${text}`, untrusted: false, meta: { session: conv } });
const cc = (project: string, id: string, when: string): Trace => ({ id, source: "claude-code", projectId: project, at: when, text: "改了登录", untrusted: true });
const dayPage = (date: string, items: DayReview["items"]): DayReview =>
  ({ date, summary: `SUMMARY-${date}`, summarySources: [], items, observed: [], questions: [], answers: [], status: "done", created_at: `${date}T22:00:00Z` });
const topic = (x: W, slug: string, timeline: PageInput["timeline"], over: Partial<PageInput> = {}) => x.w.upsertPage({ title: `页-${slug}`, slug, type: "topic", summary: `摘要-${slug}`, timeline, ...over }, "test");

const msg = (content: any[], stop_reason: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason, stop_sequence: null, usage: {} } as any as Anthropic.Message);
let n = 0;
const use = (name: string, input: any) => ({ type: "tool_use", id: `t${++n}`, name, input });
const tools = (...u: any[]) => msg(u, "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }], "end_turn");

function assistant(x: W, script: Anthropic.Message[], o: { sendable?: "none" | (() => DaySendableCheck) } = {}) {
  const sessions = new Sessions();
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = async (p) => { calls.push(structuredClone(p)); return script.shift()!; };
  let built = 0;
  const factory = o.sendable === "none" ? undefined : o.sendable ?? (() => createDaySendable({ dataDir: x.dir }));
  const a = new Assistant(x.w, create, { model: "m", logDir: path.join(x.dir, "assistant"), now: () => new Date(`${TODAY}T12:00:00`), ...(factory ? { daySendable: () => { built++; return factory(); } } : {}) });
  return { a, calls, session: sessions.get(undefined) as SessionState, built: () => built };
}
/** every tool_result the fake model got in call n, as one string (the whole content) */
function results(calls: Anthropic.MessageCreateParamsNonStreaming[], k = 1): string[] {
  return (calls[k]!.messages.at(-1)!.content as any[]).filter((c) => c.type === "tool_result").map((c) => (typeof c.content === "string" ? c.content : JSON.stringify(c.content)));
}
async function showPage(x: W, slug: string, o: Parameters<typeof assistant>[2] = {}) {
  const r = assistant(x, [tools(use("show_wiki_page", { slug })), text("好。")], o);
  const res = await r.a.turn(r.session.id, "打开", r.session);
  return { ...r, res, raw: results(r.calls)[0]! };
}
async function searchWiki(x: W, query: string) {
  const r = assistant(x, [tools(use("search_wiki", { query })), text("好。")]);
  await r.a.turn(r.session.id, query, r.session);
  return { ...r, raw: results(r.calls)[0]! };
}
async function lastLog(x: W) {
  const d = path.join(x.dir, "assistant");
  const lines = (await Promise.all((await fs.readdir(d)).map((f) => fs.readFile(path.join(d, f), "utf8")))).join("\n").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return lines.filter((l) => l.role === "assistant").at(-1);
}

/** a day with an item citing the secret project's record (POINTED-SECRET) and one of the author's own words (POINTED-OWN),
 * and a topic page pointing at both with old snapshots (SNAP-*) */
async function pointed(x: W) {
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x"), cc(x.secret, "cc:heron-1", at(Y, 10))]);
  await x.w.saveDay(dayPage(Y, [
    { id: "i_sec", kind: "did", text: "POINTED-SECRET quiet-heron 登录改完", sources: [`chat:s_a:${a1}`, "cc:heron-1"] },
    { id: "i_own", kind: "felt", text: "POINTED-OWN 又加需求", sources: [`chat:s_a:${a1}`], verbatim: true },
  ]));
  await topic(x, "work", [
    { date: Y, text: "SNAP-SECRET 旧快照", provenance: "inferred", sources: ["cc:heron-1"], itemRef: { date: Y, itemId: "i_sec" } },
    { date: Y, text: "SNAP-OWN 旧快照", provenance: "inferred", sources: [], itemRef: { date: Y, itemId: "i_own" } },
  ]);
}

test("68 S1-1: show_wiki_page — a held day item's entry is nowhere (neither snapshot nor words); a passing one shows its CURRENT words", async () => {
  const x = await world();
  await pointed(x);
  await consent(x, "granted");
  const c = await showPage(x, "work");
  assert.match(c.raw, /POINTED-SECRET/, "control: memory on → the entry shows the item's words");
  assert.doesNotMatch(c.raw, /SNAP-/, "never the snapshot");
  await consent(x, "memory-off");
  const r = await showPage(x, "work");
  assert.doesNotMatch(r.raw, /POINTED-SECRET|quiet-heron|SNAP-SECRET/);
  assert.match(r.raw, /POINTED-OWN/);
  assert.doesNotMatch(r.raw, /SNAP-OWN/);
  assert.doesNotMatch(r.raw, /按设置|未显示|not shown/, "nothing said about what was left out");
  // the screen: the resolved page, unfiltered (the author's own data)
  assert.equal(r.res.show?.kind, "wiki");
  const shownText = JSON.stringify((r.res.show as any).page.timeline.map((e: any) => e.text));
  assert.match(shownText, /POINTED-SECRET/);
  assert.match(shownText, /POINTED-OWN/);
  assert.doesNotMatch(shownText, /SNAP-/);
});

test("68 S1-1: an entry whose day item is gone sends nothing (no snapshot, no 「找不到了」 line)", async () => {
  const x = await world();
  await consent(x, "granted");
  const a1 = at(Y, 9);
  await traces(x, Y, [said("s_a", a1, "x")]);
  await x.w.saveDay(dayPage(Y, [{ id: "i_own", kind: "felt", text: "LIVE-OWN 好累", sources: [`chat:s_a:${a1}`], verbatim: true }]));
  await topic(x, "gone", [
    { date: Y, text: "SNAP-GONE 旧快照", provenance: "inferred", sources: [], itemRef: { date: Y, itemId: "i_missing" } },
    { date: Y, text: "SNAP-LIVE", provenance: "inferred", sources: [], itemRef: { date: Y, itemId: "i_own" } },
  ]);
  const r = await showPage(x, "gone");
  assert.doesNotMatch(r.raw, /SNAP-GONE|找不到了/);
  assert.match(r.raw, /LIVE-OWN/);
});

test("68 S1-3: excluded days — entries dated or pointing there are not sent; an unreadable exclusion list sends no entry at all", async () => {
  const x = await world();
  await pointed(x);
  await consent(x, "granted");
  await topic(x, "old", [{ date: D2, text: "OLD-D2 没有指向", provenance: "observed", sources: [] }]);
  await writeJsonAtomic(x.p.config(), { enabled: true, skippedDays: [Y] });
  const r = await showPage(x, "work");
  assert.doesNotMatch(r.raw, /POINTED-|SNAP-/);
  assert.match(r.raw, /页-work/, "control: the page itself is there");
  assert.match((await showPage(x, "old")).raw, /OLD-D2/, "control: another day's entry goes");
  await fs.writeFile(x.p.config(), "{ broken");
  for (const slug of ["work", "old"]) {
    const b = await showPage(x, slug);
    assert.doesNotMatch(b.raw, /Timeline|POINTED-|SNAP-|OLD-D2/, slug);
    assert.match(b.raw, new RegExp(`页-${slug}`), slug);
  }
});

test("68 S1-3: without a daySendable, pointed entries are not sent; older entries without itemRef are, as before", async () => {
  const x = await world();
  await pointed(x);
  await consent(x, "granted");
  await topic(x, "work", [{ date: D2, text: "PLAIN-ENTRY 写过", provenance: "observed", sources: [] }]);
  const r = await showPage(x, "work", { sendable: "none" });
  assert.doesNotMatch(r.raw, /POINTED-|SNAP-/);
  assert.match(r.raw, /PLAIN-ENTRY/);
});

test("68 S2-1 (1c = c1): entries without itemRef follow the nightly's heldSources rule — on the page and in search", async () => {
  const x = await world();
  await traces(x, D2, [cc(x.secret, "cc:heron-9", at(D2, 10)), cc(x.open, "cc:kite-9", at(D2, 11))]);
  await topic(x, "legacy", [
    { date: D2, text: "LEGACY-HELD 旧条目 加需求", provenance: "observed", sources: ["cc:heron-9"] },
    { date: D2, text: "LEGACY-KITE 旧条目 加需求", provenance: "observed", sources: ["cc:kite-9"] },
    { date: D2, text: "LEGACY-NOSRC 旧条目 加需求", provenance: "confirmed", sources: [] },
    { date: D2, text: "LEGACY-SEED 旧条目 加需求", provenance: "observed", sources: ["git:abc1234"] },
  ]);
  await consent(x, "memory-off");
  const r = await showPage(x, "legacy");
  assert.doesNotMatch(r.raw, /LEGACY-HELD/);
  for (const k of ["KITE", "NOSRC", "SEED"]) assert.match(r.raw, new RegExp(`LEGACY-${k}`), k);
  const l = await lastLog(x);
  assert.ok(l.read.includes(x.open), "the project behind a sent older entry joins the turn's read");
  assert.ok(!l.read.includes(x.secret));
  for (const q of ["加需求", "前天", "LEGACY-HELD"]) {
    const s = await searchWiki(x, q);
    assert.doesNotMatch(s.raw, /LEGACY-HELD/, q);
  }
  assert.match((await searchWiki(x, "LEGACY-KITE")).raw, /LEGACY-KITE/, "control: search still finds a passing older entry");
  // c1, author 12-20: a project revoked with its records kept is NOT held (revoking stops new collecting; delete to stop use)
  await consent(x, "revoked");
  assert.match((await showPage(x, "legacy")).raw, /LEGACY-HELD/, "known and intended: heldSources holds only while a project is read-only");
  // consent unreadable → held (fail closed)
  await fs.writeFile(path.join(x.dir, "consent.json"), "{ broken");
  assert.doesNotMatch((await showPage(x, "legacy")).raw, /LEGACY-/);
});

test("68 S2-2: team-file lines (origin drive:) never reach the model — page or search", async () => {
  const x = await world();
  await consent(x, "granted");
  await topic(x, "team", [{ date: D2, text: "DRIVE-LINE 别人起的文件名 季度计划", provenance: "observed", sources: [] }], { origin: "drive:D1" } as any);
  await topic(x, "team", [{ date: Y, text: "OWN-LINE 季度计划", provenance: "observed", sources: [] }]);
  const r = await showPage(x, "team");
  assert.doesNotMatch(r.raw, /DRIVE-LINE/);
  assert.match(r.raw, /OWN-LINE/);
  assert.doesNotMatch((await searchWiki(x, "季度计划")).raw, /DRIVE-LINE/);
  assert.match((await searchWiki(x, "季度计划")).raw, /OWN-LINE|页-team/);
});

test("68 Q5-7: filtered before the 8 are taken — held entries at the top still leave 8 sendable ones", async () => {
  const x = await world();
  await traces(x, Y, [cc(x.secret, "cc:heron-1", at(Y, 10))]);
  const held = [0, 1, 2].map((i) => ({ date: Y, text: `HELD-${i}`, provenance: "observed" as const, sources: ["cc:heron-1"] }));
  const ok = Array.from({ length: 9 }, (_, i) => ({ date: D2, text: `OK-${i}`, provenance: "observed" as const, sources: [] }));
  await topic(x, "many", [...held, ...ok]);
  await consent(x, "memory-off");
  const r = await showPage(x, "many");
  assert.doesNotMatch(r.raw, /HELD-/);
  assert.equal((r.raw.match(/OK-\d/g) ?? []).length, 8);
});

test("68 S2-3: taint only when a SENT entry is transcript-derived", async () => {
  const x = await world();
  await traces(x, Y, [cc(x.secret, "cc:heron-1", at(Y, 10))]);
  await topic(x, "tainted", [{ date: Y, text: "UNTRUSTED-HELD", provenance: "inferred", sources: ["cc:heron-1"], derivedFrom: "untrusted" }, { date: D2, text: "TRUSTED-OK", provenance: "observed", sources: [] }]);
  await consent(x, "memory-off");
  const r = await showPage(x, "tainted");
  assert.doesNotMatch(r.raw, /UNTRUSTED-HELD/);
  assert.match(r.raw, /TRUSTED-OK/);
  assert.equal(r.session.tainted, false, "an entry that was not sent can't inject");
  await consent(x, "granted");
  const s = await showPage(x, "tainted");
  assert.match(s.raw, /UNTRUSTED-HELD/);
  assert.equal(s.session.tainted, true);
});

test("68 S2-4: 「关于我」 is not checked — an unreadable exclusion list still shows every confirmed item", async () => {
  const x = await world();
  await consent(x, "granted");
  await x.w.addAbout("preference", "ABOUT-ONE 喜欢早起");
  await x.w.addAbout("preference", "ABOUT-TWO 不喝咖啡");
  await fs.mkdir(path.dirname(x.p.config()), { recursive: true });
  await fs.writeFile(x.p.config(), "{ broken");
  const r = await showPage(x, "about");
  assert.match(r.raw, /ABOUT-ONE/);
  assert.match(r.raw, /ABOUT-TWO/);
});

test("68 S1-2 (2a): after a memory switch-off, the next turn's messages no longer hold earlier wiki results; other tool results stay as they were", async () => {
  const x = await world();
  await pointed(x);
  await consent(x, "granted");
  const r = assistant(x, [
    tools(use("search_wiki", { query: "登录改完" }), use("show_wiki_page", { slug: "work" }), use("get_project_activity", { project: "x" })),
    text("好。"),
    text("嗯。"),
  ]);
  await r.a.turn(r.session.id, "看看工作", r.session);
  const first = JSON.stringify(r.calls[1]!.messages);
  assert.match(first, /POINTED-SECRET/, "control: turn 1 sent it");
  const other = results(r.calls)[2]!;
  await consent(x, "memory-off");
  await r.a.turn(r.session.id, "还有吗", r.session);
  const second = JSON.stringify(r.calls[2]!.messages);
  assert.doesNotMatch(second, /POINTED-SECRET|quiet-heron|SNAP-/);
  assert.match(second, /POINTED-OWN/, "control: what still passes stays");
  const after = (r.calls[2]!.messages[2]!.content as any[]).filter((c) => c.type === "tool_result");
  assert.equal(after.length, 3);
  assert.equal(after[2].content, other, "a non-wiki tool result is untouched");
  assert.ok(!after.some((c: any) => /收回|按设置|withdrawn/.test(String(c.content))), "no new words");
});

test("68 Q5-11: a conversation without wiki results builds no check before its next turn", async () => {
  const x = await world();
  await consent(x, "granted");
  const r = assistant(x, [tools(use("get_project_activity", { project: "x" })), text("好。"), text("嗯。")]);
  await r.a.turn(r.session.id, "一", r.session);
  await r.a.turn(r.session.id, "二", r.session);
  assert.equal(r.built(), 0);
});
