import type { DayReview } from "./wikiStore";
import { checkedWords, type Pattern } from "./weeklyPatterns";

// 30 §2.5 / direction ④ (author 11-24: mood and life made visible — on the wiki's home, not the assistant's home): what the
// 「心情和生活」 card shows. Code only, no model, nothing sent anywhere. Shown only when the person chose to (config homeMood).
//   - the person's OWN words about how they felt in the last 7 days — felt items marked verbatim by code (30 §2.1);
//   - feeling patterns from the weekly call that weren't rejected.
// (Story lines "about life" were shown too, judged by having no project source; that misread work for life for anyone
// without projects — coordinator 11-24: left out until story lines have a type.)

export const LIFE_DAYS = 7;
export const LIFE_MAX_FELT = 5;
export interface LifeSide {
  felt: { date: string; text: string }[];
  patterns: { week: string; text: string }[];
}

/** design check 11-24 / review S2-3: show only the words feltVerbatim checked against the record (checkedWords — the
 * same quote rule), never the review's own framing around them ("作者面试后很沮丧，……说“好累”" shows 「好累」). */
export function ownWords(text: string): string {
  return checkedWords(text).map((q) => `「${q.trim()}」`).join(" ");
}

export function lifeSide(days: DayReview[], weeks: { week: string; patterns: Pattern[] }[], today: string): LifeSide {
  const from = new Date(`${today}T12:00:00`);
  from.setDate(from.getDate() - (LIFE_DAYS - 1));
  const since = from.toLocaleDateString("sv-SE");
  const felt = days.filter((d) => d.date >= since && d.date <= today).sort((a, b) => b.date.localeCompare(a.date))
    .flatMap((d) => d.items.filter((i) => i.kind === "felt" && i.verbatim === true).map((i) => ({ date: d.date, text: ownWords(i.text) })))
    .slice(0, LIFE_MAX_FELT);
  const patterns = weeks.flatMap((w) => w.patterns.filter((p) => p.kind === "recurring-feeling" && (p.status === "open" || p.status === "kept")).map((p) => ({ week: w.week, text: p.text })));
  return { felt, patterns };
}
