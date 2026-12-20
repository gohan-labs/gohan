import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONSENT_UNREADABLE, NightlyPaths, heldSources, memoryOnly, readJsonStrict, runNight, sendScope, writeJsonAtomic, type RunRecord } from "../src/core/nightly";
import { assistantSource, fingerprint, type DayTraces, type Trace } from "../src/core/traces";
import type { DailyDraft, ParseCall } from "../src/core/dailyReview";
import { planMerge, type Candidate } from "../src/core/wikiMerge";
import { planStories, storyPrompt } from "../src/core/stories";
import { JsonWikiStore, type WikiPage } from "../src/core/wikiStore";

// docs/gohan/16 §13 B3 + docs/gohan/27a-2 (协调者核对): a project with reading ON and memory OFF keeps its stored records
// on disk (evidence), but re-reviewing a day must not send them to the model — not in call A (daily page), nor through A's
// draft into B (merge) and C (stories). Same for assistant replies that read that project (meta.read), and — fail-closed
// while such a project exists — for older untrusted assistant replies that can't say what they read.
//
// PROVES: the actual `user`/`system` strings of the A, B and C requests (a fake model that echoes EVERY record it was shown
// back as an item, so anything A sees flows on to B and C) hold none of the held-back text; the stored records stay on disk;
// a draft made before memory was switched off is not reused; with no read-only project nothing changes (draft reused, no
// extra call). Author 2026-11-24 (option a, (i)): wiki text written on EARLIER nights that cites those records — page
// entries, open 等我处理, earlier daily items, story steps; page summary / goal and story summary / goal as a whole, the
// author's own included — is not sent to B or C either, and B/C never write over a summary or goal they weren't shown.
// DOES NOT PROVE: projects with reading AND memory off (docs/gohan/31 §4.2, not changed); text that names the project
// without citing its records. No real data, no model, no network.

process.env.TZ = "Europe/London";
const D = "2026-11-20";
const EARLIER = "2026-11-18";
const MARK = { proj: "ZEBRA-SECRETPROJ", read: "OKAPI-READREPLY", legacy: "IBEX-LEGACYREPLY" };
const HELD = Object.values(MARK);

async function world(o: { memoryOffForSecret: boolean; seedWiki?: boolean; authorGoal?: boolean; mergeSlug?: string }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoff-"));
  const open = `proj:${path.join(dir, "code", "open-kite")}`;
  const secret = `proj:${path.join(dir, "code", "quiet-heron")}`;
  const consent = async (memoryOff: boolean) => writeJsonAtomic(path.join(dir, "consent.json"), {
    [open]: { granted: true, at: "x", label: "open-kite", path: open.slice(5) },
    [secret]: { granted: true, at: "x", label: "quiet-heron", path: secret.slice(5) },
    ...(memoryOff ? { [`memory:${secret}`]: { granted: false, at: "x", label: "quiet-heron", path: secret.slice(5) } } : {}),
  });
  await consent(o.memoryOffForSecret);
  const p = new NightlyPaths(dir);
  const at = (h: number) => `${D}T${String(h).padStart(2, "0")}:00:00Z`;
  const traces: Trace[] = [
    { id: "git:open-kite:aaaaaaaaaa", source: "git", project: "open-kite", projectId: open, at: at(9), text: "commit aaaaaaa: OPENWORK kite tail", untrusted: false },
    { id: "cc:u-secret", source: "claude-code", project: "quiet-heron", projectId: secret, at: at(10), text: `author asked: ${MARK.proj} plan`, untrusted: true },
    { id: `chat:c1:${at(11)}`, source: "assistant", at: at(11), text: "author said: 今天怎么样", untrusted: false, meta: { session: "c1" } },
    { id: `chat:c1:${at(12)}`, source: "assistant", at: at(12), text: `assistant replied: ${MARK.read}`, untrusted: true, meta: { session: "c1", read: [secret] } },
    { id: `chat:c2:${at(13)}`, source: "assistant", at: at(13), text: `assistant replied: ${MARK.legacy}`, untrusted: true, meta: { session: "c2" } },
  ];
  const day: DayTraces = { date: D, collectedAt: "", sources: [], traces };
  await writeJsonAtomic(p.traces(D), day);
  await writeJsonAtomic(p.run(D), { date: D, runId: "run_1", status: "collected", reason: "", fingerprint: fingerprint(day), counts: {}, truncated: 0, errors: [], at: "" });
  // an earlier daily page, so call C runs (it needs earlier items or active stories); invented, nothing from quiet-heron
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  await wiki.saveDay({ date: EARLIER, summary: "s", items: [{ id: "i_earlier0001", text: "open-kite 起草了风筝尾巴的设计", kind: "did", sources: ["git:open-kite:bbbbbbbbbb"] }, ...(o.seedWiki ? [{ id: "i_earlier0002", text: `quiet-heron ${W.earlyItem}`, kind: "did" as const, sources: ["cc:old-secret"] }] : [])], questions: [], answers: [], created_at: "" });
  if (o.seedWiki) await seed(dir, p, open, secret, o.authorGoal ?? true);

  const sent: { label: string; text: string }[] = [];
  let failMerge = false;
  // echoes every shown record back as an item: whatever A was given reaches B (items) and C (today's items)
  const call: ParseCall = async ({ label, system, user }) => {
    sent.push({ label, text: system + "\n" + user });
    if (label.startsWith("daily")) {
      const items = [...user.matchAll(/^\[([^\]]+)\] \S+ [^:]+: (.*)$/gm)].map((m) => ({ text: m[2]!, kind: "decided", sources: [m[1]!] }));
      // today's open-kite item names quiet-heron → its page becomes a merge candidate (titles may be sent)
      return { parsed: { noteworthy: true, summary: "一天", items, entities: [{ title: "open-kite", type: "project", items: items.map((_, i) => i) }, { title: "quiet-heron", type: "project", items: [0] }] } as any, usage: { input_tokens: 1, output_tokens: 1 } };
    }
    const cite = /\[(git:open-kite:aaaaaaaaaa)\]|sources: (git:open-kite:aaaaaaaaaa)/.test(user) ? ["git:open-kite:aaaaaaaaaa"] : [];
    if (label.startsWith("merge")) {
      if (failMerge) throw new Error("overloaded");
      // tries to write over what it may not have seen: quiet-heron's summary and goal, and a conflict on its summary
      return { parsed: { pages: [{ slug: o.mergeSlug ?? "quiet-heron", newTitle: "", newType: "project", timeline: [], summaryUpdate: { text: "模型的新摘要", sources: cite }, conflicts: [{ target: "summary", was: "", now: "模型说的冲突", sources: cite }], goal: { text: "模型的新目标", sources: cite }, pending: [] }], question: "" } as any, usage: { input_tokens: 1, output_tokens: 1 } };
    }
    const todayIds = [...user.matchAll(/^\[(i_[0-9a-f]+)\] 2026-11-20 /gm)].map((m) => m[1]!);
    return { parsed: { attach: [{ story: "kite-heron", items: todayIds.slice(0, 1) }], newStories: [], summaries: [{ story: "kite-heron", text: "模型的新故事摘要", items: todayIds.slice(0, 1) }] } as any, usage: { input_tokens: 1, output_tokens: 1 } };
  };
  return { dir, p, open, secret, call, sent, consent, setFailMerge: (v: boolean) => (failMerge = v), day };
}

// ---- earlier nights' wiki content citing quiet-heron's records (written while its memory was on) ----
const W = { summary: "SUMMARY-HERONSUM", goal: "GOAL-HERONGOAL", pending: "PENDING-HERONASK", entry: "ENTRY-HERONLOG", authorEntry: "AUTHORENTRY-HERONMINE",
  earlyItem: "EARLY-HERONITEM", storySum: "STORYSUM-HERONTALE", storyGoal: "STORYGOAL-HERONAIM", beat: "BEAT-HERONSTEP" };
const WIKI_HELD = Object.values(W);
const CLEAN = ["CLEAN-KITEENTRY", "CLEAN-KITEBEAT"];
async function seed(dir: string, p: NightlyPaths, open: string, secret: string, authorGoal: boolean) {
  await writeJsonAtomic(p.traces(EARLIER), { date: EARLIER, collectedAt: "", sources: [], traces: [
    { id: "git:open-kite:bbbbbbbbbb", source: "git", project: "open-kite", projectId: open, at: `${EARLIER}T09:00:00Z`, text: "commit bbbbbbb: kite", untrusted: false },
    { id: "cc:old-secret", source: "claude-code", project: "quiet-heron", projectId: secret, at: `${EARLIER}T10:00:00Z`, text: "author asked: heron", untrusted: true },
  ] });
  const base = { links: [], created_at: "", updated_at: "", summaryProvenance: "inferred" as const };
  const pages: WikiPage[] = [
    { ...base, slug: "quiet-heron", title: "quiet-heron", type: "project", summary: W.summary, summarySources: ["cc:old-secret"],
      goal: W.goal, goalSources: ["cc:old-secret"], ...(authorGoal ? { goalProvenance: "confirmed" as const, goalUserEdited: true } : { goalProvenance: "inferred" as const, goalOrigin: `nightly:${EARLIER}` }), // (i): the author's own words
      pending: [{ id: "q_h1", date: EARLIER, text: W.pending, sources: ["cc:old-secret"], status: "open", addedAt: "" }],
      timeline: [
        { id: "e_h1", date: EARLIER, text: W.entry, provenance: "inferred", sources: ["cc:old-secret"] },
        { id: "e_h2", date: EARLIER, text: W.authorEntry, provenance: "confirmed", userEdited: true, sources: ["cc:old-secret", "git:open-kite:bbbbbbbbbb"] },
        { id: "e_h3", date: EARLIER, text: CLEAN[0]!, provenance: "inferred", sources: ["git:open-kite:bbbbbbbbbb"] },
      ] },
    { ...base, slug: "kite-heron", title: "kite-heron", type: "story", status: "active", goal: W.storyGoal, summary: W.storySum, summarySources: ["cc:old-secret"], timeline: [],
      beats: [
        { id: "b1", date: EARLIER, itemId: "i_earlier0002", text: W.beat, sources: ["cc:old-secret"], provenance: "inferred" },
        { id: "b2", date: EARLIER, itemId: "i_earlier0001", text: CLEAN[1]!, sources: ["git:open-kite:bbbbbbbbbb"], provenance: "inferred" },
      ] },
  ];
  for (const pg of pages) await writeJsonAtomic(path.join(dir, "wiki", "pages", `${pg.slug}.json`), pg);
}

const leaks = (sent: { label: string; text: string }[]) => sent.flatMap((s) => HELD.filter((m) => s.text.includes(m)).map((m) => `${s.label}: ${m}`));
const labels = (sent: { label: string }[]) => sent.map((s) => s.label.split(" ")[0]);

test("B3: reading on, memory off — A, B and C requests hold none of the project's text; the stored records stay on disk", async () => {
  const w = await world({ memoryOffForSecret: true });
  assert.equal(await runNight(w.p, D, { call: w.call, model: "claude-opus-5-5" }), "done");
  assert.deepEqual(labels(w.sent), ["daily", "merge", "stories"], "all three calls ran");
  assert.deepEqual(leaks(w.sent), [], "nothing from the memory-off project, the reply that read it, or the legacy untrusted reply was sent");
  for (const s of w.sent) assert.ok(s.text.includes("OPENWORK"), `${s.label}: the memory-on project's record still reaches the model`);
  const onDisk = (await readJsonStrict<DayTraces>(w.p.traces(D)))!;
  assert.deepEqual(onDisk.traces.map((t) => t.id), w.day.traces.map((t) => t.id), "local evidence unchanged");
});

test("B3: a draft made while memory was on is not reused after memory is switched off", async () => {
  const w = await world({ memoryOffForSecret: false });
  w.setFailMerge(true);
  assert.equal(await runNight(w.p, D, { call: w.call }), "failed");
  const before = (await readJsonStrict<{ items: { text: string }[] }>(w.p.draft(D)))!;
  assert.ok(before.items.some((i) => i.text.includes(MARK.proj)), "precondition: the stored draft quotes the project");
  await w.consent(true); // the author switches the project's memory off
  w.setFailMerge(false);
  w.sent.length = 0;
  assert.equal(await runNight(w.p, D, { call: w.call }), "done");
  assert.deepEqual(labels(w.sent), ["daily", "merge", "stories"], "call A ran again instead of reusing the old draft");
  assert.deepEqual(leaks(w.sent), []);
});

test("B3: with no read-only project nothing changes — legacy replies are sent, the draft is reused, no extra call", async () => {
  const w = await world({ memoryOffForSecret: false });
  w.setFailMerge(true);
  assert.equal(await runNight(w.p, D, { call: w.call }), "failed");
  const rec = (await readJsonStrict<RunRecord>(w.p.run(D)))!;
  const draft = (await readJsonStrict<{ fingerprint: string }>(w.p.draft(D)))!;
  assert.equal(draft.fingerprint, rec.fingerprint, "draft keyed exactly as before the fix");
  assert.ok(w.sent[0]!.text.includes(MARK.legacy) && w.sent[0]!.text.includes(MARK.read) && w.sent[0]!.text.includes(MARK.proj), "everything still sent while memory is on");
  w.setFailMerge(false);
  w.sent.length = 0;
  assert.equal(await runNight(w.p, D, { call: w.call }), "done");
  assert.deepEqual(labels(w.sent), ["merge", "stories"], "stored draft reused — no second call A");
});

test("B3: an assistant reply records which projects it read (meta.read, [] included — review S2-3); a user line does not", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoff-log-"));
  const at = (h: number) => `${D}T${String(h).padStart(2, "0")}:00:00Z`;
  await fs.writeFile(path.join(dir, `${D}.jsonl`), [
    { at: at(9), conversationId: "c1", role: "user", text: "看看 kite" },
    { at: at(10), conversationId: "c1", role: "assistant", text: "kite 进展不错", read: ["proj:/x/open-kite"], tainted: true },
    { at: at(11), conversationId: "c1", role: "assistant", text: "好的", read: [] },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const r = await assistantSource(dir, new Set(["proj:/x/open-kite"])).collect(D);
  assert.deepEqual(r.traces.map((t) => t.meta?.read ?? null), [null, ["proj:/x/open-kite"], []]);
});

test("B3 (author 11-24, a + (i)): earlier nights' wiki text citing a memory-off project is not sent to B or C; nothing it wasn't shown is overwritten", async () => {
  const w = await world({ memoryOffForSecret: true, seedWiki: true });
  assert.equal(await runNight(w.p, D, { call: w.call }), "done");
  assert.deepEqual(labels(w.sent), ["daily", "merge", "stories"]);
  const wikiLeaks = w.sent.flatMap((s) => [...HELD, ...WIKI_HELD].filter((m) => s.text.includes(m)).map((m) => `${s.label}: ${m}`));
  assert.deepEqual(wikiLeaks, [], "no held text in any request");
  const merge = w.sent.find((s) => s.label.startsWith("merge"))!.text;
  const stories = w.sent.find((s) => s.label.startsWith("stories"))!.text;
  assert.ok(merge.includes(`slug "quiet-heron"`) && merge.includes(CLEAN[0]!), "the page is still a candidate (title) with its clean entry");
  assert.match(merge, /summary: \(not shown\)/);
  assert.match(merge, /goal \[WRITTEN\/CONFIRMED BY THE AUTHOR\]: \(not shown\)/);
  assert.match(merge, /\(\+1 not shown\)/);
  assert.ok(stories.includes(CLEAN[1]!) && stories.includes("open-kite 起草了风筝尾巴的设计"), "clean story step and earlier item still sent");
  assert.match(stories, /goal: \(not shown\)\n  so far: \(not shown\)/);
  const wiki = new JsonWikiStore(path.join(w.dir, "wiki"));
  const heron = (await wiki.getPage("quiet-heron"))!;
  assert.equal(heron.summary, W.summary, "B did not write over a summary it wasn't shown");
  assert.equal(heron.goal, W.goal, "B did not write over a goal it wasn't shown");
  assert.ok(!(heron.conflicts ?? []).some((c) => c.target === "summary"), "no conflict against an unseen summary");
  const story = (await wiki.getPage("kite-heron"))!;
  assert.equal(story.summary, W.storySum, "C did not write over a story summary it wasn't shown");
});

test("B3: with no read-only project, B and C get the earlier wiki text exactly as before (no index, nothing marked not shown)", async () => {
  const w = await world({ memoryOffForSecret: false, seedWiki: true });
  assert.equal(await heldSources(w.p, await sendScope(w.dir)), undefined, "no index is built: B and C take the pre-fix path");
  assert.equal(await runNight(w.p, D, { call: w.call }), "done");
  const merge = w.sent.find((s) => s.label.startsWith("merge"))!.text;
  const stories = w.sent.find((s) => s.label.startsWith("stories"))!.text;
  for (const m of [W.summary, W.goal, W.pending, W.entry, W.authorEntry]) assert.ok(merge.includes(m), `merge still gets ${m}`);
  for (const m of [W.earlyItem, W.storySum, W.storyGoal, W.beat]) assert.ok(stories.includes(m), `stories still gets ${m}`);
  assert.ok(!merge.includes("not shown") && !stories.includes("not shown"));
});

test("B3: planMerge never writes over a withheld summary / goal, and counts withheld open 等我处理 (pure)", () => {
  const draft: DailyDraft = { date: D, model: "m", summary: "s", summarySources: ["git:a:1"], observed: [], dropped: [], traceChars: 0, tracesOmitted: 0,
    items: [{ id: "i_1", text: "x", kind: "did", sources: ["git:a:1"] }], entities: [{ title: "alpha", type: "project", items: [0] }] };
  const cand: Candidate = { slug: "alpha", title: "alpha", type: "project", summary: "", authorOwned: false, goal: "", goalAuthorOwned: false, openPending: [], entries: [], withheld: { summary: true, goal: true, pending: ["已有的待办"] } };
  const traces = new Map<string, Trace>([["git:a:1", { id: "git:a:1", source: "git", at: "", text: "", untrusted: false }]]);
  const plan = planMerge({ pages: [{ slug: "alpha", newTitle: "", newType: "project", timeline: [], summaryUpdate: { text: "新摘要", sources: ["git:a:1"] }, conflicts: [{ target: "summary", was: "", now: "冲突", sources: ["git:a:1"] }], goal: { text: "新目标", sources: ["git:a:1"] }, pending: [{ text: "已有的待办", sources: ["git:a:1"] }] }], question: "" }, draft, [cand], [], traces, `nightly:${D}`);
  const inp = plan.inputs[0];
  assert.equal(inp?.summary, undefined);
  assert.equal(inp?.goal, undefined);
  assert.deepEqual(inp?.conflicts ?? [], []);
  assert.deepEqual(inp?.pending ?? [], [], "a withheld open item is not proposed again");
  assert.ok(plan.dropped.some((d) => /summary not shown/.test(d.why)) && plan.dropped.some((d) => /goal not shown/.test(d.why)));
});

test("B3: planStories drops a summary for a story whose summary wasn't shown (pure)", () => {
  const story = { slug: "s1", title: "s1", type: "story", status: "active", goal: "g", summary: "旧", summarySources: ["held:1"], timeline: [], links: [], created_at: "", updated_at: "", summaryProvenance: "inferred", beats: [] } as WikiPage;
  const ctx = { today: [{ id: "i_t", date: D, text: "x", sources: ["ok:1"] }], earlier: [], stories: [story], held: (s?: string[]) => !!s?.includes("held:1") };
  const r = planStories({ attach: [{ story: "s1", items: ["i_t"] }], newStories: [], summaries: [{ story: "s1", text: "新", items: ["i_t"] }] }, ctx, `nightly:${D}`);
  assert.equal(r.writes[0]!.summary, undefined);
  assert.ok(r.dropped.some((d) => /story summary not shown/.test(d.why)));
});

// ---- independent review of ff3a70e (2026-11-24): S2-1, S2-2, S2-3, S3-7 ----

test("review S3-7: a model-written goal citing a memory-off project is not shown and not written over", async () => {
  const w = await world({ memoryOffForSecret: true, seedWiki: true, authorGoal: false });
  assert.equal(await runNight(w.p, D, { call: w.call }), "done");
  const merge = w.sent.find((s) => s.label.startsWith("merge"))!.text;
  assert.ok(!merge.includes(W.goal));
  assert.match(merge, /goal: \(not shown\)/);
  assert.equal((await new JsonWikiStore(path.join(w.dir, "wiki")).getPage("quiet-heron"))!.goal, W.goal, "B did not write over a goal it wasn't shown");
});

/** A page / story whose summary (and goal) THIS night's previous run wrote, citing both projects; re-reviewed with --force. */
async function sameNight(history: "none" | "held") {
  const w = await world({ memoryOffForSecret: true, mergeSlug: "open-kite" });
  const O = `nightly:${D}`;
  await writeJsonAtomic(w.p.traces(EARLIER), { date: EARLIER, collectedAt: "", sources: [], traces: [
    { id: "cc:old-secret", source: "claude-code", project: "quiet-heron", projectId: w.secret, at: `${EARLIER}T10:00:00Z`, text: "author asked: heron", untrusted: true },
  ] });
  const both = ["git:open-kite:aaaaaaaaaa", "cc:u-secret"];
  const hist = history === "held" ? [{ text: "EARLIER-HELDSUM", sources: ["cc:old-secret"], provenance: "inferred" as const, origin: `nightly:${EARLIER}` }] : [];
  const ghist = history === "held" ? [{ text: "EARLIER-HELDGOAL", sources: ["cc:old-secret"], provenance: "inferred" as const, origin: `nightly:${EARLIER}` }] : [];
  const base = { links: [], created_at: "", updated_at: "", summaryProvenance: "inferred" as const, timeline: [] };
  const pages: WikiPage[] = [
    { ...base, slug: "open-kite", title: "open-kite", type: "project", summary: "THISNIGHT-OLDSUM", summarySources: both, summaryOrigin: O, summaryHistory: hist,
      goal: "THISNIGHT-OLDGOAL", goalSources: both, goalProvenance: "inferred", goalOrigin: O, goalHistory: ghist },
    { ...base, slug: "kite-heron", title: "kite-heron", type: "story", status: "active", goal: "风筝", summary: "THISNIGHT-OLDSTORY", summarySources: both, summaryOrigin: O, summaryHistory: hist,
      beats: [{ id: "b2", date: EARLIER, itemId: "i_earlier0001", text: "kite step", sources: ["git:open-kite:bbbbbbbbbb"], provenance: "inferred" }] },
  ];
  for (const pg of pages) await writeJsonAtomic(path.join(w.dir, "wiki", "pages", `${pg.slug}.json`), pg);
  assert.equal(await runNight(w.p, D, { call: w.call, force: true }), "done");
  const wiki = new JsonWikiStore(path.join(w.dir, "wiki"));
  return { w, page: (await wiki.getPage("open-kite"))!, story: (await wiki.getPage("kite-heron"))! };
}

test("review S2-1: re-reviewing a night whose own previous summary / goal cited a memory-off project — the new clean ones are written", async () => {
  const { w, page, story } = await sameNight("none");
  assert.deepEqual(leaks(w.sent), []);
  for (const s of w.sent) assert.ok(!s.text.includes("THISNIGHT-OLD"), `${s.label}: this night's previous held text not sent`);
  assert.equal(page.summary, "模型的新摘要", "summary replaced, not emptied");
  assert.equal(page.goal, "模型的新目标", "goal replaced, not removed");
  assert.equal(story.summary, "模型的新故事摘要", "story summary replaced, not emptied");
});

test("review S2-1: …and when the version it falls back to cites a memory-off project, that one is kept and not shown", async () => {
  const { w, page, story } = await sameNight("held");
  for (const s of w.sent) for (const m of ["THISNIGHT-OLD", "EARLIER-HELD"]) assert.ok(!s.text.includes(m), `${s.label}: ${m} not sent`);
  assert.equal(page.summary, "EARLIER-HELDSUM", "falls back to the version before this night, not written over");
  assert.equal(page.goal, "EARLIER-HELDGOAL");
  assert.equal(story.summary, "EARLIER-HELDSUM");
});

test("review S2-2: an unreadable consent record — no call at all, and the run record says why", async () => {
  const w = await world({ memoryOffForSecret: false, seedWiki: true });
  await fs.writeFile(path.join(w.dir, "consent.json"), "{broken");
  assert.equal(await runNight(w.p, D, { call: w.call }), "failed");
  assert.deepEqual(w.sent, [], "nothing sent");
  const rec = (await readJsonStrict<RunRecord>(w.p.run(D)))!;
  assert.equal(rec.status, "collected", "retried on the next run");
  assert.equal(rec.review?.error, CONSENT_UNREADABLE);
});

test("review S2-3: a tainted reply that read no project (read: []) is still sent while another project is read-only", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoff-log-"));
  await fs.writeFile(path.join(dir, `${D}.jsonl`), JSON.stringify({ at: `${D}T10:00:00Z`, conversationId: "c", role: "assistant", text: "web answer", read: [], tainted: true }) + "\n");
  const r = await assistantSource(dir, new Set()).collect(D);
  const day: DayTraces = { date: D, collectedAt: "", sources: [], traces: r.traces };
  assert.equal(memoryOnly(day, { memory: new Set(["proj:/x/open-kite"]), readOnly: true }).traces.length, 1);
});

test("review S3-5: a story step the author removed doesn't hide the story's goal", () => {
  const story = { slug: "s1", title: "s1", type: "story", status: "active", goal: "VISIBLE-GOAL", summary: "clean", summarySources: ["ok:1"], timeline: [], links: [], created_at: "", updated_at: "", summaryProvenance: "inferred",
    beats: [{ id: "b1", date: EARLIER, itemId: "i_x", text: "removed", sources: ["held:1"], provenance: "inferred", deleted: true }] } as WikiPage;
  const live = { ...story, slug: "s2", goal: "LIVE-GOAL", beats: [{ ...story.beats![0]!, id: "b2", deleted: false }] } as WikiPage; // a step that stays
  const prompt = storyPrompt({ today: [], earlier: [], stories: [story, live], held: (s?: string[]) => !!s?.includes("held:1") }, D);
  assert.match(prompt, /goal: VISIBLE-GOAL/);
  assert.ok(!prompt.includes("LIVE-GOAL") && /slug "s2": s1 — goal: \(not shown\)/.test(prompt), "a step that stays still hides it (no origin given ≠ this night's step)");
});

test("review S3-6: a broken stored day (any date) fails the review while a project is read-only — nothing sent, the run record names it", async () => {
  const w = await world({ memoryOffForSecret: true });
  await fs.writeFile(w.p.traces(EARLIER), "{broken");
  assert.equal(await runNight(w.p, D, { call: w.call }), "failed");
  assert.deepEqual(w.sent, []);
  assert.match((await readJsonStrict<RunRecord>(w.p.run(D)))!.review?.error ?? "", new RegExp(`stored records ${EARLIER}\\.json can't be read`));
});
