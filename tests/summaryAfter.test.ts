import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../src/core/jsonFile";
import { purgeProject } from "../src/core/purge";
import { dayIndex } from "../src/core/entryText";
import { summaryAfter, summaryDay } from "../src/core/summaryAfter";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";

// 34 §3 (author 2026-11-26, option a): 「最后更新 D，之后还有 N 条记录」 under a summary that lags behind its page's records.
// Fictional data (the p2 job seeker's portfolio page), a temp folder; no model, no network, no real data.
// PROVES: the summary's day is the night that wrote it, else the author's edit day; N counts the page's entries and related
// pointers dated after it, once per daily item, never a deleted entry or a pointer whose item is gone, and N = 0 shows
// nothing; a purge of a project whose records are among them makes N go down (the real purge, the real store); records
// held back from the model are counted (the function knows nothing of holds — what the page shows is what is counted).
// DOES NOT PROVE: the look of the line (tests/e2e covers the page), or that the summary itself is any better.

const page = (over: Partial<WikiPage> = {}): WikiPage => ({ slug: "作品集", title: "作品集", type: "topic", summary: "再改第二个案例", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "", timeline: [], summaryOrigin: "nightly:2026-04-06", ...over });

test("summaryDay: the night that wrote it, else the author's edit day; none without a summary", () => {
  assert.equal(summaryDay(page()), "2026-04-06");
  assert.equal(summaryDay(page({ summaryOrigin: undefined, summaryAt: "2026-04-09T12:00:00" })), "2026-04-09");
  assert.equal(summaryDay(page({ summaryOrigin: "seed" })), null);
  assert.equal(summaryDay(page({ summary: " " })), null);
});

test("summaryAfter: entries and pointers after the summary's day, once per item; deleted / gone / same-day not counted", () => {
  const idx = dayIndex([{ date: "2026-04-08", items: [{ id: "a", text: "A" }, { id: "b", text: "B" }] }, { date: "2026-04-06", items: [{ id: "o", text: "O" }] }] as unknown as DayReview[]);
  const pg = page({
    timeline: [
      { id: "e1", date: "2026-04-08", text: "", provenance: "inferred", sources: [], itemRef: { date: "2026-04-08", itemId: "a" } },
      { id: "e2", date: "2026-04-09", text: "own", provenance: "confirmed", sources: [] }, // no pointer: counted by itself
      { id: "e3", date: "2026-04-09", text: "", provenance: "inferred", sources: [], deleted: true },
      { id: "e4", date: "2026-04-09", text: "", provenance: "inferred", sources: [], itemRef: { date: "2026-04-09", itemId: "gone" } },
      { id: "e5", date: "2026-04-06", text: "", provenance: "inferred", sources: [], itemRef: { date: "2026-04-06", itemId: "o" } }],
    related: [{ date: "2026-04-08", itemId: "a" }, { date: "2026-04-08", itemId: "b" }, { date: "2026-04-10", itemId: "gone" }, { date: "2026-04-06", itemId: "o" }],
  });
  assert.deepEqual(summaryAfter(pg, idx), { since: "2026-04-06", after: 3 }, "a (entry + pointer, once), e2, b");
  assert.equal(summaryAfter(page({ related: [{ date: "2026-04-06", itemId: "o" }] }), idx), null, "N = 0 → nothing");
  assert.equal(summaryAfter(page({ summary: "", related: [{ date: "2026-04-08", itemId: "a" }] }), idx), null, "no summary → nothing");
});

test("coordinator 11-26: a purge of records newer than the summary makes N go down (real store, real purge)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sumafter-"));
  try {
    const sec = `proj:${path.join(dir, "code", "heron")}`;
    await writeJsonAtomic(path.join(dir, "consent.json"), { [sec]: { granted: false, at: "x", label: "heron", path: sec.slice(5) } });
    await writeJsonAtomic(path.join(dir, "wiki", "traces", "2026-04-08.json"), { date: "2026-04-08", collectedAt: "", sources: [], traces: [
      { id: "cc:heron:1", source: "claude-code", projectId: sec, at: "2026-04-08T09:00:00Z", text: "ZEBRA", untrusted: true },
      { id: "chat:1", source: "assistant", at: "2026-04-08T09:00:00Z", text: "author said: 改了作品集", untrusted: false, meta: { session: "c" } }] });
    const w = new JsonWikiStore(path.join(dir, "wiki"));
    await w.saveDay({ date: "2026-04-08", summary: "", created_at: "", questions: [], answers: [], items: [
      { id: "i_ok", text: "改了作品集第二个案例", kind: "did", sources: ["chat:1"] },
      { id: "i_sec", text: "ZEBRA 作品集截图", kind: "did", sources: ["cc:heron:1"] }] } as DayReview);
    await writeJsonAtomic(path.join(dir, "wiki", "pages", "作品集.json"), page({
      timeline: [{ id: "e_sec", date: "2026-04-08", text: "ZEBRA 作品集截图", provenance: "inferred", sources: ["cc:heron:1"], itemRef: { date: "2026-04-08", itemId: "i_sec" } }],
      related: [{ date: "2026-04-08", itemId: "i_ok" }, { date: "2026-04-08", itemId: "i_sec" }] }));
    const n = async () => summaryAfter((await w.getPage("作品集"))!, dayIndex(await w.listReadableDays()))?.after ?? 0;
    assert.equal(await n(), 2, "before the purge: i_ok and i_sec — held-back records count (the page shows them)");
    await purgeProject(dir, { id: sec, label: "heron" });
    assert.equal(await n(), 1, "after it: only i_ok");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- independent review (11-26) S2: the date after the author changed the summary, and after a night is undone
const today = () => new Date().toLocaleDateString("sv-SE");
async function withStore(fn: (w: JsonWikiStore, dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sumafter-s2-"));
  try { await fn(new JsonWikiStore(path.join(dir, "wiki")), dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
const night = (date: string, summary: string) => ({ slug: "作品集", title: "作品集", type: "topic" as const, origin: `nightly:${date}`, timeline: [], summary, summarySources: ["chat:1"] });
const pagePath = (dir: string) => path.join(dir, "wiki", "pages", "作品集.json");
async function setAt(dir: string, at: string) { const pg = JSON.parse(await fs.readFile(pagePath(dir), "utf8")); pg.summaryAt = at; await fs.writeFile(pagePath(dir), JSON.stringify(pg)); }

test("review S2: a night's summary the author then edits counts from the edit day, not the night", async () => {
  await withStore(async (w, dir) => {
    await w.upsertPage(night("2026-04-06", "再改第二个案例"), "t");
    await setAt(dir, "2026-04-06T22:00:00");
    assert.equal(summaryDay((await w.getPage("作品集"))!), "2026-04-06");
    await w.editPage("作品集", { summary: "作品集改完了" });
    const pg = (await w.getPage("作品集"))!;
    assert.equal(pg.summaryOrigin, "nightly:2026-04-06", "the origin still names the night (unchanged)");
    assert.equal(summaryDay(pg), today(), "the author's edit day");
  });
});

test("review S2: a summary conflict decided 「以今天为准」 counts from that day", async () => {
  await withStore(async (w, dir) => {
    await w.upsertPage(night("2026-04-06", "再改第二个案例"), "t");
    const pg0 = JSON.parse(await fs.readFile(pagePath(dir), "utf8"));
    pg0.summaryAt = "2026-04-06T22:00:00";
    pg0.conflicts = [{ id: "c_1", target: "summary", was: "再改第二个案例", now: "第二个案例改完了", sources: ["chat:2"], date: "2026-04-09", status: "open" }];
    await fs.writeFile(pagePath(dir), JSON.stringify(pg0));
    const pg = await w.resolveConflict("作品集", "c_1", "take");
    assert.equal(pg.summary, "第二个案例改完了");
    assert.equal(summaryDay(pg), today());
  });
});

test("review S2 (check): undoing a night puts back the summary's own time; one without a time shows no date", async () => {
  await withStore(async (w, dir) => {
    await w.upsertPage(night("2026-04-06", "第一版"), "t");
    await setAt(dir, "2026-04-06T22:00:00");
    await w.upsertPage(night("2026-04-09", "第二版"), "t");
    await w.retractOrigin("nightly:2026-04-09");
    const pg = (await w.getPage("作品集"))!;
    assert.deepEqual([pg.summary, pg.summaryOrigin, pg.summaryAt], ["第一版", "nightly:2026-04-06", "2026-04-06T22:00:00"]);
    // a summary written before history kept times (or a seed): its time is unknown → none, never the undone night's
    await w.upsertPage({ ...night("2026-04-10", "第三版") }, "t");
    const raw = JSON.parse(await fs.readFile(pagePath(dir), "utf8"));
    delete raw.summaryHistory[0].at;
    delete raw.summaryHistory[0].origin; // as a seed's
    await fs.writeFile(pagePath(dir), JSON.stringify(raw));
    await w.retractOrigin("nightly:2026-04-10");
    const back = (await w.getPage("作品集"))!;
    assert.deepEqual([back.summary, back.summaryOrigin, back.summaryAt], ["第一版", undefined, undefined]);
    assert.equal(summaryDay(back), null);
  });
});

test("coordinator 11-26: 「没错，确认」 counts from the confirm day; undoing the night that wrote it leaves the confirmed summary and its time", async () => {
  await withStore(async (w, dir) => {
    await w.upsertPage(night("2026-04-06", "再改第二个案例"), "t");
    await setAt(dir, "2026-04-06T22:00:00");
    const pg = await w.confirm("作品集", "summary");
    assert.equal(summaryDay(pg), today());
    const at = pg.summaryAt;
    // the only undo that could reach it: the night's retraction — it never takes back what the author vouched for
    await w.retractOrigin("nightly:2026-04-06");
    const back = (await w.getPage("作品集"))!;
    assert.deepEqual([back.summary, back.summaryAt], ["再改第二个案例", at]);
  });
});
