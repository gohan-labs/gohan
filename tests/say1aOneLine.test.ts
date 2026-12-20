import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightlyPaths, processDay, readJsonStrict, runNight } from "../src/core/nightly";
import { assistantSource, gate } from "../src/core/traces";
import { JsonWikiStore } from "../src/core/wikiStore";

// 57 §1 (1a): "随便说一句……当晚会写进日记" — a day where the author said ONE sentence to Gohan, and did nothing else, is
// collected and reviewed. Proves, on a fictional assistant log in a temp folder with a scripted fake model (no real model,
// no network): the one sentence turns the day from skipped into collected; it reaches call A inside <traces>; an item that
// cites it lands on the day page and one the model made up without a citation is dropped; a day with only Gohan's replies
// is still skipped and calls no model. Does NOT prove what a real model writes for a thin day (see the 1a report), nor
// anything about the author's real log.

const D = "2026-06-03";
const line = (o: object) => JSON.stringify(o) + "\n";

async function world(entries: object[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "say1a-"));
  const log = path.join(dir, "assistant");
  await fs.mkdir(log);
  await fs.writeFile(path.join(log, `${D}.jsonl`), entries.map(line).join(""));
  const p = new NightlyPaths(dir);
  return { dir, p, src: { sources: [assistantSource(log, new Set())], granted: new Set<string>() } };
}

test("1a: one sentence of the author's → collected, reviewed, and only what cites it reaches the day page", async () => {
  const { dir, p, src } = await world([
    { at: `${D}T12:00:00Z`, conversationId: "c1", role: "user", text: "今天有点累" },
    { at: `${D}T12:00:03Z`, conversationId: "c1", role: "assistant", text: "辛苦了，早点休息。" },
  ]);
  try {
    const o = await processDay(p, D, src);
    assert.equal(o.record!.status, "collected", "one sentence is worth a review (was 'skipped' under the 3-line gate)");
    assert.equal(o.record!.reason, "assistant conversation");
    const prompts: { label: string; user: string }[] = [];
    const call = (async ({ label, user }: { label: string; user: string }) => {
      prompts.push({ label, user });
      const u = { input_tokens: 0, output_tokens: 0 };
      if (label.startsWith("daily")) {
        const id = o.traces!.traces.find((t) => t.text.startsWith("author said"))!.id;
        return { parsed: { noteworthy: true, summary: "作者说今天有点累。", items: [
          { text: "作者说「今天有点累」", kind: "felt", sources: [id] },
          { text: "作者加班到深夜", kind: "did", sources: [] }, // made up: no citation → dropped by cite-or-drop
        ], entities: [] }, usage: u };
      }
      if (label.startsWith("merge")) return { parsed: { pages: [], question: "" }, usage: u };
      return { parsed: { attach: [], newStories: [], summaries: [], close: [] }, usage: u };
    }) as any;
    assert.equal(await runNight(p, D, { call }), "done");
    const daily = prompts.find((x) => x.label.startsWith("daily"))!;
    assert.match(daily.user, /<traces>[\s\S]*author said: 今天有点累[\s\S]*<\/traces>/);
    const page = (await new JsonWikiStore(path.join(p.dataDir, "wiki")).getDay(D))!;
    assert.deepEqual(page.items.map((i) => [i.kind, i.text, i.verbatim]), [["felt", "作者说「今天有点累」", true]]);
    const draft = (await readJsonStrict<{ dropped: { text: string; why: string }[] }>(p.draft(D)))!;
    assert.deepEqual(draft.dropped, [{ text: "作者加班到深夜", why: "no source" }]);
    // a felt-only day: no story call (C runs only for non-felt items or stale stories)
    assert.deepEqual(prompts.map((x) => x.label.split(" ")[0]), ["daily", "merge"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("1a: a day with only Gohan's replies is still skipped — no model is called", async () => {
  const { dir, p, src } = await world([
    { at: `${D}T12:00:03Z`, conversationId: "c1", role: "assistant", text: "早上好，今天天气不错。" },
  ]);
  try {
    const o = await processDay(p, D, src);
    assert.equal(o.record!.status, "skipped");
    let calls = 0;
    const call = (async () => { calls++; throw new Error("no call expected"); }) as any;
    assert.equal(await runNight(p, D, { call }), "not-collected");
    assert.equal(calls, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("1a: a day whose only 'author' lines were sent by the page (permit, search confirm, practice end, web clip) is skipped", async () => {
  const sent = ["（我允许你读取 demo-proj，只这一次，请继续）", "（我不允许读取 demo-proj）", "（我确认了这次搜索）", "（练习结束：点咖啡。总结：说了 3 分钟）", "（我从浏览器发来了一个网页，请读一下）"];
  const { dir, p, src } = await world(sent.map((text, i) => ({ at: `${D}T12:0${i}:00Z`, conversationId: "c1", role: "user", text })));
  try {
    const o = await processDay(p, D, src);
    assert.equal(o.traces!.traces.filter((t) => t.text.startsWith("author said")).length, 5, "collected as evidence, as before");
    assert.equal(o.record!.status, "skipped");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("1a: the eval's thin-day fixture (Gohan's reply + a holiday) is still skipped; with the author's 「你好」 it would not be", async () => {
  const fx = JSON.parse(await fs.readFile(path.join(import.meta.dirname, "eval", "nightly", "thin-day.json"), "utf8"));
  const day = { date: fx.date, collectedAt: "", sources: [], traces: fx.traces };
  assert.equal(fx.expect.skip, true);
  assert.equal(gate(day).worth, false);
  const hello = { id: "chat:c2:1", source: "assistant", at: `${fx.date}T08:00:00Z`, text: "author said: 你好", untrusted: false };
  assert.equal(gate({ ...day, traces: [hello, ...fx.traces] }).worth, true, "the old fixture would be reviewed under 1a");
});
