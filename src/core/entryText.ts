import type { Beat, DayReview, TimelineEntry, WikiPage } from "./wikiStore";

// WP-M step 2 (docs/gohan/30 §2.2): ONE way to get the words shown for a timeline entry or a story beat. An entry that
// points at a daily item (`itemRef`; every beat has `itemId`) shows that item's CURRENT text, so a re-reviewed or
// corrected day shows through and the same sentence is not stored twice as an independent truth. The stored `text` stays
// as the snapshot taken at writing time: older readers that don't resolve (the assistant's wiki tool) still have words,
// and it is what is shown — marked — when the item is gone.
// Rules: the author's own words win (an entry or beat they edited keeps its text); an item that can't be found is
// marked `itemGone` (the page says 「原始记录已撤回」); purged content never reaches here (purge deletes the entry itself).

export type DayIndex = (date: string, itemId: string) => string | undefined;

export function dayIndex(days: DayReview[]): DayIndex {
  const m = new Map<string, Map<string, string>>();
  for (const d of days) m.set(d.date, new Map(d.items.map((i) => [i.id, i.text])));
  return (date, itemId) => m.get(date)?.get(itemId);
}

/** What to show for one entry / beat, and whether its daily item is gone. */
export function shownText(x: { text: string; userEdited?: boolean; provenance?: string }, ref: { date: string; itemId: string } | undefined, idx: DayIndex): { text: string; gone: boolean } {
  if (!ref) return { text: x.text, gone: false };
  const live = idx(ref.date, ref.itemId);
  if (live === undefined) return { text: x.text, gone: true };
  return { text: x.userEdited ? x.text : live, gone: false };
}

/** item (date + id) → the story line it is a live step of (30 §2.2: each item is shown in one place). */
export type StoryRef = { slug: string; title: string };
/** a run of entries shown in a story line: its newest step's own words, and where the rest are (blind pick 11-24: a page
 * of bare 「见故事线」 links read as empty) */
export type StoryRefRow = StoryRef & { count: number; text: string; date: string };
export const storyRefLine = (r: StoryRefRow) => `${r.text}（在故事线「${r.title}」${r.count > 1 ? `，共 ${r.count} 条` : ""}）`;
export type StoryIndex = (date: string, itemId: string) => StoryRef | undefined;
export function storyIndex(pages: WikiPage[]): StoryIndex {
  const m = new Map<string, StoryRef>();
  for (const p of pages) if (p.type === "story") for (const b of p.beats ?? []) if (!b.deleted) m.set(`${b.date}|${b.itemId}`, m.get(`${b.date}|${b.itemId}`) ?? { slug: p.slug, title: p.title });
  return (date, itemId) => m.get(`${date}|${itemId}`);
}

/** A copy of the page with every pointed entry and beat showing its current words (`itemGone` on the missing ones).
 * With `inStory` (display only — 2026-11-24 coordinator-approved adjustment): an entry whose item is already a step of a
 * story line shows one line 「见故事线「X」」 instead of the same words again (`inStory` set). The author's own words are
 * never replaced. Never written back: the store keeps the snapshot. */
export function resolvePage(pg: WikiPage, idx: DayIndex, inStory?: StoryIndex): WikiPage {
  const timeline = pg.timeline.map((e): TimelineEntry => {
    if (!e.itemRef) return e;
    const story = inStory && !e.userEdited && e.provenance !== "confirmed" ? inStory(e.itemRef.date, e.itemRef.itemId) : undefined;
    // ui plan U4: a row of its own kind (slug, title, count) — the page draws it as a link, never as an editable entry
    if (story) {
      const words = shownText(e, e.itemRef, idx);
      const ref = { ...story, count: 1, text: words.gone ? `这一条的原始记录找不到了（${e.itemRef.date}）` : words.text, date: e.date };
      return { ...e, text: storyRefLine(ref), storyRef: ref };
    }
    const s = shownText(e, e.itemRef, idx);
    if (!s.gone) return { ...e, text: s.text };
    // 30 §2.2: the author's own words stay (marked); anything else shows no snapshot — only that the record is gone
    const own = e.userEdited || e.provenance === "confirmed";
    return { ...e, text: own ? e.text : `这一条的原始记录找不到了（${e.itemRef.date}）`, itemGone: true };
  });
  const beats = pg.beats?.map((b): Beat => {
    const s = shownText(b, { date: b.date, itemId: b.itemId }, idx);
    // a beat whose item is gone keeps its snapshot, as before (orphaned); only a found item changes the words
    return { ...b, text: s.text, ...(s.gone ? { itemGone: true } : {}) };
  });
  return { ...pg, timeline: collapseStoryRefs(timeline), ...(beats ? { beats } : {}) };
}

/** after-run 2 (11-24): several entries in a row that point at the same story line read as one line 「见故事线「X」（N 条）」. */
export function collapseStoryRefs<T extends { text: string; date?: string; storyRef?: StoryRefRow; deleted?: boolean }>(list: T[]): T[] {
  const out: T[] = [];
  for (const e of list) {
    const prev = out.at(-1);
    if (e.storyRef && !e.deleted && prev?.storyRef?.slug === e.storyRef.slug && !prev.deleted) {
      const newer = e.storyRef.date > prev.storyRef.date ? e.storyRef : prev.storyRef; // the run shows its newest step
      const ref = { ...prev.storyRef, count: prev.storyRef.count + 1, text: newer.text, date: newer.date };
      // after-run 3: the row's DATE is its newest step's too — the words of one day under another day's date read as wrong
      out[out.length - 1] = { ...prev, text: storyRefLine(ref), storyRef: ref, ...(prev.date !== undefined ? { date: ref.date } : {}) };
      continue;
    }
    out.push(e);
  }
  return out;
}
