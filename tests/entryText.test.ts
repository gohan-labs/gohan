import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dayIndex, resolvePage, shownText } from "../src/core/entryText";
import { candidates } from "../src/core/wikiMerge";
import { storyContext, storyPrompt } from "../src/core/stories";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";
import type { DailyDraft } from "../src/core/dailyReview";

// 30 §2.2 — one way to get the words of an entry / beat. Proves on fictional pages: a pointed entry shows its daily item's
// CURRENT words (store search, export, B's candidate pages; C's prompt keeps stored beats, see below); the author's edited words win; a gone item keeps the
// snapshot, marked; nothing is written back. Does NOT prove the browser (the page endpoint resolves server-side; it is two
// lines in src/server/index.ts covered by typecheck only — no server test here) nor the assistant's wiki tool (it reads the
// stored snapshot by design).

const DAY: DayReview = { date: "2026-03-06", summary: "", items: [{ id: "i_live000001", text: "tally 改名为 ledgerly", kind: "decided", sources: ["s1"] }], questions: [], answers: [], created_at: "" };
const idx = dayIndex([DAY]);
const page = (): WikiPage => ({
  slug: "ledgerly", title: "ledgerly", type: "project", summary: "记账工具", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "",
  timeline: [
    { id: "e1", date: "2026-03-06", text: "旧快照：准备改名", provenance: "inferred", sources: ["s1"], itemRef: { date: "2026-03-06", itemId: "i_live000001" }, change: "decision" },
    { id: "e2", date: "2026-03-06", text: "作者自己的话", provenance: "confirmed", userEdited: true, sources: ["s1"], itemRef: { date: "2026-03-06", itemId: "i_live000001" } },
    { id: "e3", date: "2026-03-05", text: "已撤回那天的快照", provenance: "inferred", sources: ["s0"], itemRef: { date: "2026-03-05", itemId: "i_gone000001" } },
    { id: "e4", date: "2026-03-01", text: "旧格式，没有指针", provenance: "inferred", sources: ["s9"] },
  ],
});

test("shownText / resolvePage: current words, author's words win, gone marked, legacy untouched, input not mutated", () => {
  assert.deepEqual(shownText({ text: "x" }, undefined, idx), { text: "x", gone: false });
  const pg = page();
  const r = resolvePage(pg, idx);
  assert.deepEqual(r.timeline.map((e) => [e.text, !!e.itemGone]), [
    ["tally 改名为 ledgerly", false], ["作者自己的话", false], ["这一条的原始记录找不到了（2026-03-05）", true], ["旧格式，没有指针", false],
  ]);
  assert.equal(pg.timeline[0]!.text, "旧快照：准备改名"); // a copy: the stored snapshot is untouched
  const story: WikiPage = { ...page(), slug: "s", type: "story", timeline: [], beats: [
    { id: "b1", date: "2026-03-06", itemId: "i_live000001", text: "旧快照", sources: ["s1"], provenance: "inferred" },
    { id: "b2", date: "2026-03-05", itemId: "i_gone000001", text: "撤回前的快照", sources: ["s0"], provenance: "inferred", orphaned: true },
  ] };
  assert.deepEqual(resolvePage(story, idx).beats!.map((b) => [b.text, !!b.itemGone]), [["tally 改名为 ledgerly", false], ["撤回前的快照", true]]);
});

test("store readers resolve: search, export, B's candidates show current words; C gets beats as stored; the file keeps the snapshot", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "entrytext-"));
  try {
    const wiki = new JsonWikiStore(dir);
    await wiki.saveDay(DAY);
    await fs.mkdir(path.join(dir, "pages"), { recursive: true });
    await fs.writeFile(path.join(dir, "pages", "ledgerly.json"), JSON.stringify(page()));
    const story: WikiPage = { ...page(), slug: "开源记账", title: "开源记账", type: "story", status: "active", timeline: [], goal: "发布 1.0",
      beats: [{ id: "b1", date: "2026-03-06", itemId: "i_live000001", text: "旧快照", sources: ["s1"], provenance: "inferred" }] };
    await fs.writeFile(path.join(dir, "pages", "开源记账.json"), JSON.stringify(story));

    // 61 step 1 (B2 migration): an entry that shows a day item's words goes only when daySendable lets that item through —
    // here a stand-in that lets every item through (the real check is tested in inkStep1Search / daySendable tests)
    const pass = { excluded: () => false, item: async () => true, question: async () => true, answer: async () => true, projects: async () => [] };
    assert.ok((await wiki.search("改名为", { sendable: pass })).some((h) => h.slug === "ledgerly"));
    assert.ok(!(await wiki.search("准备改名", { sendable: pass })).length, "the stale snapshot is not what search sees");
    assert.ok(!(await wiki.search("改名为")).length, "61 step 1: without a daySendable check a day item's words are not searched");
    const md = await wiki.exportMarkdown();
    assert.match(md, /tally 改名为 ledgerly/);
    assert.doesNotMatch(md, /旧快照：准备改名/);

    const draft = { date: "2026-03-07", items: [], entities: [{ title: "ledgerly", type: "project", items: [] }] } as unknown as DailyDraft;
    const c = (await candidates(wiki, draft)).list.find((x) => x.slug === "ledgerly")!;
    assert.equal(c.entries.find((e) => e.id === "e1")!.text, "tally 改名为 ledgerly");

    // C gets beats as STORED: reconcileBeats keeps them in step with their items, and the memory-off withholding
    // (§13 B3, window A) is judged on exactly those stored beats — resolving here would send words it never vetted
    const ctx = await storyContext(wiki, { date: "2026-03-07", items: [{ id: "i_t", text: "发布 0.4", kind: "did", sources: ["s2"] }] } as unknown as DailyDraft);
    assert.match(storyPrompt(ctx, "2026-03-07"), /· 2026-03-06 旧快照/);

    const stored = JSON.parse(await fs.readFile(path.join(dir, "pages", "ledgerly.json"), "utf8"));
    assert.equal(stored.timeline[0].text, "旧快照：准备改名");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("display: a page entry whose item is already a story step shows one 「见故事线」 line; the author's own words are kept", async () => {
  const { storyIndex } = await import("../src/core/entryText");
  const story: WikiPage = { ...page(), slug: "s", title: "开源记账", type: "story", timeline: [],
    beats: [{ id: "b1", date: "2026-03-06", itemId: "i_live000001", text: "x", sources: ["s1"], provenance: "inferred" }] };
  const r = resolvePage(page(), idx, storyIndex([story]));
  // blind pick 11-24: the row carries the step's own words, plus where it lives — not a bare link
  assert.deepEqual(r.timeline.slice(0, 2).map((e) => [e.text, e.storyRef]), [
    ["tally 改名为 ledgerly（在故事线「开源记账」）", { slug: "s", title: "开源记账", count: 1, text: "tally 改名为 ledgerly", date: "2026-03-06" }], ["作者自己的话", undefined]]);
  const removed: WikiPage = { ...story, beats: story.beats!.map((b) => ({ ...b, deleted: true })) }; // removed from the story → shown again
  assert.equal(resolvePage(page(), idx, storyIndex([removed])).timeline[0]!.text, "tally 改名为 ledgerly");
});

test("display: several entries in a row pointing at the same story read as ONE line with a count (after-run 2)", async () => {
  const { collapseStoryRefs } = await import("../src/core/entryText");
  const e = (text: string, title?: string, date = "2026-04-01") => ({ text, ...(title ? { storyRef: { slug: `s-${title}`, title, count: 1, text, date } } : {}) });
  const out = collapseStoryRefs([e("面试一", "求职", "2026-04-07"), e("拿到 offer", "求职", "2026-04-16"), e("面试二", "求职", "2026-04-10"), e("普通条目"), e("d", "求职"), e("e", "搬家")]);
  assert.deepEqual(out.map((x) => x.text), ["拿到 offer（在故事线「求职」，共 3 条）", "普通条目", "d", "e"]); // the run shows its NEWEST step
  assert.deepEqual(out[0]!.storyRef, { slug: "s-求职", title: "求职", count: 3, text: "拿到 offer", date: "2026-04-16" }); // linked by slug
  // after-run 3: the row carries its newest step's date with its words (05-05 over the 05-13 words was read as an error)
  const dated = collapseStoryRefs([{ ...e("申请交了", "基金", "2026-05-05"), date: "2026-05-05" }, { ...e("14 块地认领完", "基金", "2026-05-13"), date: "2026-05-13" }]);
  assert.deepEqual([dated[0]!.date, dated[0]!.text], ["2026-05-13", "14 块地认领完（在故事线「基金」，共 2 条）"]);
});

test("gone item (30 §2.2): the author's confirmed words stay, marked; otherwise no snapshot, only that it is gone", () => {
  const pg = page();
  pg.timeline = [
    { id: "g1", date: "2026-03-05", text: "作者确认过的话", provenance: "confirmed", sources: ["s0"], itemRef: { date: "2026-03-05", itemId: "i_gone000001" } },
    { id: "g2", date: "2026-03-05", text: "模型写的旧快照", provenance: "inferred", sources: ["s0"], itemRef: { date: "2026-03-05", itemId: "i_gone000001" } },
  ];
  const r = resolvePage(pg, idx).timeline;
  assert.deepEqual(r.map((e) => [e.text, e.itemGone]), [["作者确认过的话", true], ["这一条的原始记录找不到了（2026-03-05）", true]]);
});
