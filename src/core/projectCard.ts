import type { PendingItem, Provenance, WikiPage } from "./wikiStore";

// S6 PROJECT CARDS (docs/gohan/16 §4.3, §13 B13): a fixed structure over an existing 「项目」 wiki page.
//   目标 = goal · 现状 = summary · 最近变化 = computed here by code (never written by a model)
//   等我处理 = open pending[] (cited) · 故事线 = story lines that share records with the page · 来源 = every field's sources
// Pages written before cards existed have no goal / pending / lastSeenAt — those fields read as empty (「暂无」).
// The author's edits win: they live in the page itself (goalUserEdited, summaryUserEdited, userEdited entries).

export type ChangeBy = "author" | "assistant" | "records";
export interface CardChange {
  kind: "entry" | "summary" | "pending";
  date: string; // YYYY-MM-DD the change is about
  text: string;
  by: ChangeBy;
  sources: string[];
}
export interface ProjectCard {
  goal: { text: string; provenance: Provenance; sources: string[] } | null;
  status: { text: string; provenance: Provenance; sources: string[]; updatedAt: string | null } | null;
  changes: CardChange[];
  changesMore: number; // changes beyond the shown ones
  /** "seen" = since lastSeenAt; "week" = never opened → the last 7 days. */
  changesSince: { kind: "seen"; at: string } | { kind: "week"; from: string };
  pending: PendingItem[]; // open only, newest first
  stories: { slug: string; title: string }[];
  lastSeenAt: string | null;
}

export const CARD_MAX_CHANGES = 8;
const WEEK = 7;

/** Who wrote a pipeline item: the author (edited/confirmed), the nightly assistant, or plain records (seed / observed). */
export function changeBy(x: { userEdited?: boolean; provenance?: Provenance; origin?: string }): ChangeBy {
  if (x.userEdited || x.provenance === "confirmed") return "author";
  if (x.origin?.startsWith("nightly:")) return "assistant";
  if (x.provenance === "observed" || x.origin === "seed") return "records";
  return "assistant";
}

export const originDay = (o?: string) => /^nightly:(\d{4}-\d{2}-\d{2})$/.exec(o ?? "")?.[1] ?? null;

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Is a thing (written at `addedAt`, about day `date`) new since the author last looked?
 * With a write time: written after lastSeenAt. Legacy (no write time): its day is after the day they looked
 * — a same-day legacy entry is treated as seen (a missed change beats a nag every time they open the page). */
function isNew(addedAt: string | undefined, date: string, since: ProjectCard["changesSince"]): boolean {
  if (since.kind === "seen") return addedAt ? addedAt > since.at : date > since.at.slice(0, 10);
  return (addedAt ? addedAt.slice(0, 10) : date) >= since.from || date >= since.from;
}

/** Pure: the card for one project page. `stories` = all readable story pages; `today` = YYYY-MM-DD (local). */
export function projectCard(pg: WikiPage, stories: WikiPage[], today: string, max = CARD_MAX_CHANGES): ProjectCard {
  const since: ProjectCard["changesSince"] = pg.lastSeenAt ? { kind: "seen", at: pg.lastSeenAt } : { kind: "week", from: addDays(today, -(WEEK - 1)) };
  const changes: CardChange[] = [];
  for (const e of pg.timeline)
    if (!e.deleted && isNew(e.addedAt, e.date, since)) changes.push({ kind: "entry", date: e.date, text: e.text, by: changeBy(e), sources: e.sources });
  if (pg.summary && pg.summaryAt && isNew(pg.summaryAt, pg.summaryAt.slice(0, 10), since))
    // a nightly summary is dated by its night — the day its sources' records are stored under (source chips open them)
    changes.push({ kind: "summary", date: originDay(pg.summaryOrigin) ?? pg.summaryAt.slice(0, 10), text: pg.summary, by: pg.summaryUserEdited ? "author" : changeBy({ provenance: pg.summaryProvenance, origin: pg.summaryOrigin }), sources: pg.summarySources });
  const open = (pg.pending ?? []).filter((q) => q.status === "open");
  for (const q of open)
    if (isNew(q.addedAt, q.date, since)) changes.push({ kind: "pending", date: q.date, text: q.text, by: changeBy({ origin: q.origin }), sources: q.sources });
  changes.sort((a, b) => b.date.localeCompare(a.date));

  const mine = new Set(pg.timeline.filter((e) => !e.deleted).flatMap((e) => e.sources));
  const related = stories.filter((st) => st.type === "story" && (pg.links.includes(st.slug) || st.links.includes(pg.slug)
    || (st.beats ?? []).some((b) => !b.deleted && b.sources.some((s) => mine.has(s)))));

  return {
    goal: pg.goal?.trim() ? { text: pg.goal, provenance: pg.goalProvenance ?? "inferred", sources: pg.goalSources ?? [] } : null,
    status: pg.summary?.trim() ? { text: pg.summary, provenance: pg.summaryProvenance, sources: pg.summarySources ?? [], updatedAt: pg.summaryAt ?? null } : null,
    changes: changes.slice(0, max),
    changesMore: Math.max(0, changes.length - max),
    changesSince: since,
    pending: [...open].sort((a, b) => b.date.localeCompare(a.date)),
    stories: related.map((st) => ({ slug: st.slug, title: st.title })),
    lastSeenAt: pg.lastSeenAt ?? null,
  };
}
