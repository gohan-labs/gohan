import { promises as fs } from "node:fs";
import path from "node:path";
import { JsonWikiStore } from "./wikiStore";
import { rejectedTextHash } from "./weeklyPatterns";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";

// M4.2 phase D — revoking a project purges what was collected from it (PLAN_M4_2 §8, review M5):
// its stored traces, the nightly drafts' items built only from them, and the wiki entries derived
// ONLY from it. The author's own edits/confirmations stay (their purged source ids are dropped).

export async function purgeProject(dataDir: string, project: { id: string; label: string }): Promise<{ traces: number; drafts: number; entries: number; beats: number; summaries: number; dayItems: number; derived: number; patterns: number; incomplete: string[] }> {
  const purged = new Set<string>();
  const gitPrefix = `git:${project.label}:`;
  const isPurged = (s: string) => purged.has(s) || s.startsWith(gitPrefix);
  let traces = 0;
  let firstRecord: string | null = null; // 32 §3: the earliest day this project has a stored record
  const tdir = path.join(dataDir, "wiki", "traces");
  for (const n of await fs.readdir(tdir).catch(() => [] as string[])) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) continue;
    const f = path.join(tdir, n);
    const day = await readJsonStrict<{ traces: { id: string; projectId?: string }[] }>(f);
    if (!day) continue;
    const keep = day.traces.filter((t) => {
      const gone = t.projectId === project.id || t.id.startsWith(gitPrefix);
      if (gone) purged.add(t.id);
      return !gone;
    });
    if (keep.length !== day.traces.length && (!firstRecord || n.slice(0, 10) < firstRecord)) firstRecord = n.slice(0, 10);
    if (keep.length !== day.traces.length) {
      traces += day.traces.length - keep.length;
      await writeJsonAtomic(f, { ...day, traces: keep });
    }
  }
  // the wiki first: it names the answer records whose question quoted only purged records (merge review S2)
  const { answerTraces, touchedItems, ...wiki } = await new JsonWikiStore(path.join(dataDir, "wiki")).purgeDerived(isPurged, { firstRecord });
  if (answerTraces.length) {
    for (const id of answerTraces) purged.add(id);
    for (const n of await fs.readdir(tdir).catch(() => [] as string[])) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) continue;
      const f = path.join(tdir, n);
      const day = await readJsonStrict<{ traces: { id: string }[] }>(f);
      if (!day) continue;
      const keep = day.traces.filter((t) => !purged.has(t.id));
      if (keep.length !== day.traces.length) { traces += day.traces.length - keep.length; await writeJsonAtomic(f, { ...day, traces: keep }); }
    }
  }
  // drafts (the model's output before merge): drop any item whose sources are all purged
  let drafts = 0;
  const strip = (v: any): any => {
    if (Array.isArray(v)) {
      const out = v.filter((x) => !(x && typeof x === "object" && Array.isArray(x.sources) && x.sources.length && x.sources.every(isPurged)));
      drafts += v.length - out.length;
      return out.map(strip);
    }
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x)]));
    return v;
  };
  const ddir = path.join(dataDir, "wiki", "drafts");
  for (const n of await fs.readdir(ddir).catch(() => [] as string[])) {
    if (!n.endsWith(".json")) continue;
    const f = path.join(ddir, n);
    const before = drafts;
    const d = await readJsonStrict<unknown>(f);
    const next = strip(d);
    if (drafts !== before) await writeJsonAtomic(f, next);
  }
  const patterns = await purgePatterns(dataDir, new Set(touchedItems));
  return { traces, drafts, ...wiki, patterns };
}

/** Review S2-4 / S3-1: weekly patterns (wiki/patterns, 30 §3) are written from daily items. A pattern resting on an item
 * that rested (even in part) on a revoked record goes — its text may describe that project; kept ones too (the author
 * kept the reading, not the project's records). Nothing else is touched: an item missing for another reason (a night
 * undone, a file unreadable) isn't this purge's business — the weekly card hides those while they're missing. A REJECTED
 * pattern stays as a marker without its words: kind, evidence ids, the day it was rejected and a hash of its normalised
 * text, so the same claim is still never proposed again (30 §4 rule 10). */
export async function purgePatterns(dataDir: string, touched: Set<string>): Promise<number> {
  const ok = (refs: { date: string; itemId: string }[] | undefined) => !(refs ?? []).some((r) => touched.has(`${r.date}|${r.itemId}`));
  const dir = path.join(dataDir, "wiki", "patterns");
  let removed = 0;
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    const f = path.join(dir, n);
    if (/^\d{4}-W\d{2}\.json$/.test(n)) {
      const rec = await readJsonStrict<{ patterns: { evidence: { date: string; itemId: string }[]; counter?: { date: string; itemId: string }[] }[] }>(f);
      if (!rec?.patterns) continue;
      const keep = rec.patterns.filter((pt) => ok(pt.evidence) && ok(pt.counter));
      if (keep.length !== rec.patterns.length) { removed += rec.patterns.length - keep.length; await writeJsonAtomic(f, { ...rec, patterns: keep }); }
    } else if (n === "rejected.json") {
      const list = await readJsonStrict<{ evidence: { date: string; itemId: string }[] }[]>(f);
      if (!Array.isArray(list)) continue;
      let n = 0;
      const next = list.map((r: any) => (!ok(r.evidence) && r.text ? (n++, { ...r, text: "", textHash: rejectedTextHash(r.text) }) : r));
      if (n) { removed += n; await writeJsonAtomic(f, next); }
    }
  }
  return removed;
}

/** date|itemId of every daily item on disk (an unreadable day counts as having none — its patterns then go, never stay). */
export async function dayItemIndex(dataDir: string): Promise<Set<string>> {
  const dir = path.join(dataDir, "wiki", "days");
  const out = new Set<string>();
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) continue;
    const d = await readJsonStrict<{ date: string; items?: { id: string }[] }>(path.join(dir, n)).catch(() => null);
    for (const i of d?.items ?? []) out.add(`${d!.date}|${i.id}`);
  }
  return out;
}
