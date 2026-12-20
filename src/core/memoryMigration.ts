import { promises as fs } from "node:fs";
import path from "node:path";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";
import { dormantProposals } from "./weeklyPatterns";
import { JsonWikiStore, beatKey, type CloseProposal, type DayReview, type WikiPage } from "./wikiStore";

// WP-M step 2 (docs/gohan/30 §6) — move an existing wiki to the 30 shape. Code only, no model. It only ADDS fields:
//   - a nightly timeline entry the author never touched, whose day has exactly ONE item citing exactly its sources → itemRef
//     (its text stays, as the snapshot); none or several candidates → left as it is;
//   - an inferred, unedited story step whose daily item is a `did` → folded (shown collapsed, never deleted);
//   - an active story with no step for ≥ 21 days → a dormant close proposal (a question, never a close).
// The manifest records each added field (page, entry/beat id, field, the value it added) — never page text. Undo removes
// only what is still exactly as the migration left it: anything the author changed afterwards is kept, and since undo
// only REMOVES added fields it can't bring back content that was purged in between (30a 3.2). Statistics only in reports.

export interface MigrationChange { slug: string; kind: "itemRef" | "folded" | "dormant"; target: string; value: unknown }
export interface MigrationManifest { version: 1; at: string; origin: string; changes: MigrationChange[] }
export interface MigrationStats { pages: number; entriesPointed: number; entriesAmbiguous: number; entriesNoMatch: number; stepsFolded: number; dormant: number }

const isNightly = (o?: string) => !!o && o.startsWith("nightly:");

/** Pure: what the migration would add. `today` = YYYY-MM-DD. */
export function planMigration(pages: WikiPage[], days: DayReview[], today: string, origin: string): { changes: MigrationChange[]; stats: MigrationStats } {
  const byDate = new Map(days.map((d) => [d.date, d]));
  const changes: MigrationChange[] = [];
  const stats: MigrationStats = { pages: 0, entriesPointed: 0, entriesAmbiguous: 0, entriesNoMatch: 0, stepsFolded: 0, dormant: 0 };
  const touched = new Set<string>();
  for (const pg of pages) {
    for (const e of pg.timeline) {
      if (e.itemRef || e.deleted || e.userEdited || e.provenance === "confirmed" || !isNightly(e.origin)) continue;
      const key = beatKey(e.sources);
      const cands = (byDate.get(e.date)?.items ?? []).filter((i) => beatKey(i.sources) === key);
      if (cands.length === 1) {
        changes.push({ slug: pg.slug, kind: "itemRef", target: e.id, value: { date: e.date, itemId: cands[0]!.id } });
        stats.entriesPointed++;
        touched.add(pg.slug);
      } else if (cands.length > 1) stats.entriesAmbiguous++;
      else stats.entriesNoMatch++;
    }
    if (pg.type !== "story") continue;
    for (const b of pg.beats ?? []) {
      if (b.deleted || b.userEdited || b.provenance === "confirmed" || b.folded) continue;
      const it = byDate.get(b.date)?.items.find((i) => i.id === b.itemId);
      if (it?.kind !== "did") continue;
      changes.push({ slug: pg.slug, kind: "folded", target: b.id, value: true });
      stats.stepsFolded++;
      touched.add(pg.slug);
    }
  }
  for (const d of dormantProposals(pages.filter((p) => p.type === "story"), today)) {
    changes.push({ slug: d.slug, kind: "dormant", target: "closeProposal", value: { ...d.proposal, origin } satisfies CloseProposal });
    stats.dormant++;
    touched.add(d.slug);
  }
  stats.pages = touched.size;
  return { changes, stats };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function applyTo(pg: WikiPage, c: MigrationChange): boolean {
  if (c.kind === "itemRef") {
    const e = pg.timeline.find((x) => x.id === c.target);
    if (!e || e.itemRef) return false;
    e.itemRef = c.value as { date: string; itemId: string };
    return true;
  }
  if (c.kind === "folded") {
    const b = pg.beats?.find((x) => x.id === c.target);
    if (!b || b.folded) return false;
    b.folded = true;
    return true;
  }
  if (pg.type !== "story" || pg.status === "done" || pg.closeProposal?.status === "open") return false;
  if (pg.closeProposal) pg.closeHistory = [pg.closeProposal, ...(pg.closeHistory ?? [])].slice(0, 10);
  pg.closeProposal = c.value as CloseProposal;
  return true;
}
function undoOn(pg: WikiPage, c: MigrationChange): boolean {
  if (c.kind === "itemRef") {
    const e = pg.timeline.find((x) => x.id === c.target);
    if (!e || !same(e.itemRef, c.value) || e.userEdited || e.provenance === "confirmed") return false; // the author's since
    delete e.itemRef;
    return true;
  }
  if (c.kind === "folded") {
    const b = pg.beats?.find((x) => x.id === c.target);
    if (!b || b.folded !== true || b.userEdited || b.provenance === "confirmed") return false;
    delete b.folded;
    return true;
  }
  if (!same(pg.closeProposal, c.value)) return false; // answered (accepted / dismissed) or replaced since: the author's
  delete pg.closeProposal;
  if (pg.closeHistory?.length) pg.closeProposal = pg.closeHistory.shift();
  return true;
}

async function eachPage(wikiDir: string, changes: MigrationChange[], f: (pg: WikiPage, c: MigrationChange) => boolean): Promise<number> {
  const wiki = new JsonWikiStore(wikiDir);
  return wiki.locked(async () => {
    let n = 0;
    const bySlug = new Map<string, MigrationChange[]>();
    for (const c of changes) bySlug.set(c.slug, [...(bySlug.get(c.slug) ?? []), c]);
    for (const [slug, cs] of bySlug) {
      const pg = await wiki.getPage(slug); // a broken page throws: nothing is written over it
      if (!pg) continue;
      let changed = false;
      for (const c of cs) if (f(pg, c)) (changed = true), n++;
      if (changed) await writeJsonAtomic(path.join(wikiDir, "pages", `${slug}.json`), pg); // not an edit: updated_at unchanged
    }
    return n;
  });
}

/** Plan (dry run) or apply. Applying writes a manifest next to the wiki (`migrations/<stamp>.json`) and returns its path. */
export async function migrate(wikiDir: string, o: { apply: boolean; today: string; now?: Date }): Promise<{ stats: MigrationStats; applied: number; manifest?: string }> {
  const wiki = new JsonWikiStore(wikiDir);
  const stamp = (o.now ?? new Date()).toISOString().replace(/[-:.]/g, "");
  const origin = `migrate:${stamp}`;
  const plan = planMigration(await wiki.listPages(), await wiki.listDays(), o.today, origin); // strict reads: a broken file stops it
  if (!o.apply) return { stats: plan.stats, applied: 0 };
  const manifest = path.join(wikiDir, "migrations", `${stamp}.json`);
  await writeJsonAtomic(manifest, { version: 1, at: (o.now ?? new Date()).toISOString(), origin, changes: plan.changes } satisfies MigrationManifest); // first: a crash is undoable
  const applied = await eachPage(wikiDir, plan.changes, applyTo);
  return { stats: plan.stats, applied, manifest };
}

export async function undoMigration(wikiDir: string, manifestFile: string): Promise<{ undone: number; kept: number }> {
  const m = await readJsonStrict<MigrationManifest>(manifestFile);
  if (!m || m.version !== 1 || !Array.isArray(m.changes)) throw new Error("not a migration manifest");
  const undone = await eachPage(wikiDir, m.changes, undoOn);
  await fs.rename(manifestFile, manifestFile.replace(/\.json$/, ".undone.json"));
  return { undone, kept: m.changes.length - undone };
}

