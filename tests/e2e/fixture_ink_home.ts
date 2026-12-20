// Fixture for tests/e2e/ink0_home_ui.py (docs/gohan/61 step 0): one FICTIONAL person's 烂笔头 in a temp data folder,
// dated relative to `today`. No real data, no model. Usage: npx tsx tests/e2e/fixture_ink_home.ts <dataDir> <mode> <today> [repo]
//   week          7 day pages ending today (one with a felt line) + one topic page
//   one-day       one day page (yesterday), no topic page
//   answers-only  one day left holding only the person's answers (after an undo), no topic page
//   seedable      a linked project (consent granted) at <repo> — a temp git repo with one commit, made here
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { JsonWikiStore, type DayReview } from "../../src/core/wikiStore";
import { ConsentStore } from "../../src/core/sources";

const [data, mode, today, repo] = process.argv.slice(2);
if (!data || !mode || !today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("usage: fixture_ink_home.ts <dataDir> <mode> <today> [repo]");
const wiki = new JsonWikiStore(path.join(data, "wiki"));
const day = (n: number) => { const d = new Date(`${today}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
const page = (date: string, items: DayReview["items"], answers: DayReview["answers"] = []): DayReview =>
  ({ date, summary: items.length ? `${date.slice(5)} 的一天` : "", items, questions: [], answers, created_at: `${date}T23:05:00`, status: "done" });

if (mode === "week") {
  const TEXT = ["整理了搬家要带的书", "给房东发了退租的消息", "和小林约了周六看房", "看了两套房，第二套离公司近", "决定先不买新沙发", "把旧自行车挂到了二手群", "交了新房的定金"];
  for (let n = 0; n < 7; n++) {
    const d = day(-6 + n);
    const items: DayReview["items"] = [{ id: `i_${n}_0`, kind: "did", text: TEXT[n]!, sources: [`chat:${d}:1`] }];
    if (n === 3) items.push({ id: `i_${n}_1`, kind: "felt", text: "说“看房好累，但挺开心”", sources: [`chat:${d}:2`], verbatim: true });
    await wiki.saveDay(page(d, items));
  }
  await wiki.upsertPage({ title: "搬家", type: "topic", summary: "在找离公司近的房子，已交定金。", timeline: [{ date: day(0), text: "交了新房的定金", provenance: "inferred", sources: [`chat:${day(0)}:1`] }] }, "fixture");
} else if (mode === "one-day") {
  await wiki.saveDay(page(day(-1), [{ id: "i_0", kind: "did", text: "和小林约了周六看房", sources: [`chat:${day(-1)}:1`] }]));
} else if (mode === "answers-only") {
  await wiki.saveDay(page(day(-1), [], [{ question: "周六几点看房？", answer: "上午十点", at: `${day(-1)}T20:00:00` }]));
} else if (mode === "seedable") {
  if (!repo) throw new Error("seedable needs a repo path");
  await fs.mkdir(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: path.dirname(repo), GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  await fs.writeFile(path.join(repo, "notes.txt"), "搬家清单\n");
  git("add", "notes.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "搬家清单");
  await new ConsentStore(data).decideOne(`proj:${path.resolve(repo)}`, "搬家清单", true);
} else throw new Error(`unknown mode ${mode}`);
console.log(JSON.stringify({ mode, today }));
