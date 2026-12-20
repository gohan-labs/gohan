import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DailyDraft } from "../src/core/dailyReview";
import type { Trace } from "../src/core/traces";
import { planMerge, type Candidate } from "../src/core/wikiMerge";
import { JsonWikiStore, type DayReview, type WikiPage } from "../src/core/wikiStore";

// 33 §2 (WP-M round 3): a 等我处理 that later records show done, and pages with nothing on them yet.
// Fictional data, temp folders; no model, no network, no real data.
// PROVES: the 8a check (an open 等我处理, today's did / outcome / decided item in the author's words) now also records WHICH
// item showed it, so the card can say 「看起来已完成（D）」 even when the question itself was squeezed out — the item stays
// open until the author closes it; 「其实没有」 from the card keeps it open, quiet for 30 days, and answers the open question;
// closing from the card answers it too. A page with no summary may get its first one on a night with no state change, cited
// only by the items linked to that page tonight (any other source → dropped); never over a withheld or author-owned one.
// DOES NOT PROVE: that the real model writes good first summaries (the mem-03 eval does), nor the list's folding look
// (tests/wikiSameServer.test.ts checks the flag the list folds on).

const D = "2026-03-12";
const tr = (id: string, text: string, untrusted = false): Trace => ({ id, source: "assistant", at: `${D}T10:00:00Z`, text, untrusted, meta: { session: "c" } });
const traces = new Map([tr("a:1", "author said: 日期全换成 ZonedDate 了"), tr("a:2", "author said: 开始准备幻灯片"), tr("x:1", "Claude said: done", true)].map((t) => [t.id, t]));
const draft = (items: DailyDraft["items"]): DailyDraft => ({ date: D, summary: "", summarySources: [], items, observed: [], entities: [], dropped: [], model: "m" } as unknown as DailyDraft);
const it = (id: string, kind: DailyDraft["items"][number]["kind"], src: string, text = id) => ({ id, text, kind, sources: [src] });
const cand = (over: Partial<Candidate> = {}): Candidate => ({ slug: "tally", title: "tally", type: "project", summary: "", authorOwned: false, goal: "", goalAuthorOwned: false, openPending: [], pendingAskable: [], entries: [], ...over });
const page = (raw: object) => ({ pages: [{ slug: "tally", newTitle: "", newType: "project" as const, links: [], summaryUpdate: null, conflicts: [], goal: null, pending: [], pendingDone: [], sameAs: "", ...raw }], question: "", answered: [] });

test("8a: the check records which item showed it done (the author-voiced one)", () => {
  const d = draft([it("i_bot", "did", "x:1"), it("i_zd", "did", "a:1", "日期全换成 ZonedDate")]);
  const c = cand({ openPending: ["下周考虑换成带时区的类型"], pendingAskable: [{ id: "p1", text: "下周考虑换成带时区的类型", sources: ["a:0"] }] });
  const plan = planMerge(page({ pendingDone: [{ text: "下周考虑换成带时区的类型", items: [0, 1] }] }), d, [c], [], traces, `nightly:${D}`);
  assert.deepEqual(plan.pendingDone, [{ slug: "tally", pendingId: "p1", item: { date: D, itemId: "i_zd" } }]);
});

test("first summary: only for a page with none, only from tonight's items linked to it (cite-or-drop)", () => {
  const d = draft([it("i_a", "did", "a:1"), it("i_b", "did", "a:2")]);
  const summ = (c: Candidate | null, sources: string[], links = [{ item: 0, change: null }]) => {
    const raw = page({ slug: c ? "tally" : "", newTitle: c ? "" : "inkpot", links, summaryUpdate: { text: "一个时区工具", sources } });
    const plan = planMerge(raw, d, c ? [c] : [], [], traces, `nightly:${D}`);
    return plan.inputs[0]?.summary ?? null;
  };
  assert.equal(summ(cand(), ["a:1"]), "一个时区工具", "no summary yet, cited by the linked item → written");
  assert.equal(summ(null, ["a:1"]), "一个时区工具", "a new page too");
  assert.equal(summ(cand(), ["a:1", "a:2"]), null, "a source from an item NOT linked to this page → dropped");
  assert.equal(summ(cand(), ["a:2"]), null, "only an unlinked item → dropped");
  assert.equal(summ(cand({ summary: "已有" }), ["a:1"]), null, "a page that has a summary: as before (needs a state change)");
  assert.equal(summ(cand({ withheld: { summary: true, goal: false, pending: [] } }), ["a:1"]), null, "withheld → never written over");
  assert.equal(summ(cand({ authorOwned: true }), ["a:1"]), null, "the author's (even empty) → not by the model");
  const own = planMerge(page({ links: [{ item: 0, change: null }], summaryUpdate: { text: "一个时区工具", sources: ["a:1"] } }), d, [cand({ authorOwned: true })], [], traces, `nightly:${D}`);
  assert.deepEqual(own.inputs[0]?.conflicts ?? [], [], "…and not a conflict question either: no state change today, and it is not a first summary");
});

async function store() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stalepend-"));
  const w = new JsonWikiStore(path.join(dir, "wiki"));
  const pg: WikiPage = { slug: "tally", title: "tally", type: "project", summary: "s", summaryProvenance: "inferred", summarySources: [], links: [], created_at: "", updated_at: "", timeline: [],
    pending: [{ id: "p1", date: "2026-03-10", text: "下周考虑换成带时区的类型", sources: ["a:0"], status: "open", addedAt: "" }, { id: "p2", date: "2026-03-10", text: "别的", sources: ["a:0"], status: "open", addedAt: "" }] };
  await fs.mkdir(path.join(dir, "wiki", "pages"), { recursive: true });
  await fs.writeFile(path.join(dir, "wiki", "pages", "tally.json"), JSON.stringify(pg));
  return { dir, w };
}
const q = (pid: string) => ({ id: `q_${pid}`, date: D, kind: "pending" as const, slug: "tally", pendingId: pid, text: "看起来已经完成了。要关掉吗？", expiresAt: "2099-01-01", sources: ["a:1"] });

test("card: 「看起来已完成」 stays open; 其实没有 → quiet 30 days and answers the question; 关掉 answers it too", async () => {
  const { dir, w } = await store();
  try {
    await w.saveDay({ date: D, summary: "", items: [], created_at: "", answers: [], questions: [q("p1"), q("p2")] } as DayReview);
    assert.equal(await w.askPendingDone("tally", "p1", D, `nightly:${D}`, { date: D, itemId: "i_zd" }), true);
    await w.askPendingDone("tally", "p2", D, `nightly:${D}`, { date: D, itemId: "i_zd" });
    const p1 = async () => (await w.getPage("tally"))!.pending!.find((x) => x.id === "p1")!;
    assert.deepEqual([(await p1()).status, (await p1()).doneAsk?.item], ["open", { date: D, itemId: "i_zd" }], "never closed by code");
    await w.pendingAction("tally", "p1", "notyet");
    assert.deepEqual([(await p1()).status, (await p1()).doneAsk?.status], ["open", "dismissed"]);
    assert.equal(await w.askPendingDone("tally", "p1", "2026-03-20", "nightly:2026-03-20"), false, "quiet for 30 days");
    await assert.rejects(w.pendingAction("tally", "p1", "notyet"), /no 看起来已完成/);
    await w.pendingAction("tally", "p2", "done");
    const day = (await w.getDay(D))!;
    assert.deepEqual(day.answers.map((a) => [a.questionId, a.answer]), [["q_p1", "还没有"], ["q_p2", "已完成"]], "both card actions answer the open question");
    const p2 = (await w.getPage("tally"))!.pending!.find((x) => x.id === "p2")!;
    assert.deepEqual([p2.status, p2.doneAsk], ["done", undefined]);
    await w.retractOrigin(`nightly:${D}`);
    assert.equal((await p1()).doneAsk?.status, "dismissed", "the author's 其实没有 stays after a re-run");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("review r3-3: 「不用」 on an item asked about answers the open question neutrally — not 「还没有」, not 「已完成」", async () => {
  const { dir, w } = await store();
  try {
    await w.saveDay({ date: D, summary: "", items: [], created_at: "", answers: [], questions: [q("p1")] } as DayReview);
    await w.askPendingDone("tally", "p1", D, `nightly:${D}`, { date: D, itemId: "i_zd" });
    await w.pendingAction("tally", "p1", "dismiss");
    assert.deepEqual((await w.getDay(D))!.answers.map((a) => a.answer), ["已关掉（不用了）"]);
    const p1 = (await w.getPage("tally"))!.pending!.find((x) => x.id === "p1")!;
    assert.deepEqual([p1.status, p1.doneAsk], ["dismissed", undefined]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
