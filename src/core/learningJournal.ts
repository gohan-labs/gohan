import type { Store } from "./store";
import type { SessionRecap } from "./types";
import { buildSpeakingMap, CORE_MILESTONE, type TopicState } from "./speakingMap";

// M3.1 — the Learning Journal. A longitudinal model of YOU, DERIVED on read from the
// sessions already on disk (full turns + recaps) — never a stored/fake metric, mirroring
// buildSpeakingMap. Three things the Map can't give: progress over time per topic, the
// weaknesses that RECUR, and a spaced-repetition "what to revisit today".

export type AttemptOutcome = "can-say" | "with-help" | "no-clear";

export interface Attempt {
  at: string;
  outcome: AttemptOutcome;
  bestAttempt: string;
}
export interface TopicHistory {
  topic: string;
  state: TopicState;
  lastPracticedAt: string | null;
  attempts: Attempt[];
  /** "new" (one attempt), "improving" (recent outcomes beat earlier), else "steady". */
  trend: "new" | "improving" | "steady";
  /** Milestones the MOST RECENT session didn't own (not_completed + assisted) — the natural
   *  "last time this was tricky" continuity hook. */
  lastUnowned: string[];
}
export interface RecurringWeakness {
  /** A milestone the user repeatedly didn't OWN (e.g. "the engineer version"). */
  label: string;
  occurrences: number;
  topics: string[];
  lastSeen: string;
}
export interface RevisitSuggestion {
  topic: string;
  reason: "with-help" | "stale" | "not-started" | "weak";
  dueScore: number;
  /** M3.4 ambient: a short human "why now" line for this pick. */
  nudge?: string;
}
export interface Journal {
  topics: TopicHistory[];
  weaknesses: RecurringWeakness[];
  /** The most recent session's said→better pairs — phrases worth sharpening next time. */
  sharpenings: { said: string; better: string }[];
  /** Ordered most-due first. */
  revisit: RevisitSuggestion[];
}

const SCORE: Record<AttemptOutcome, number> = { "can-say": 2, "with-help": 1, "no-clear": 0 };

// A short spoken "welcome back" the coach can open with, grounded in this topic's history —
// the "Jarvis remembers you" touch. null on a first attempt (no continuity to draw on).
export function continuityLine(h: TopicHistory): string | null {
  if (!h.attempts.length) return null; // never practised — nothing to continue from
  if (h.lastUnowned.length) return `Last time, ${h.lastUnowned[0]} was the tricky part — let's give it another go in your own words.`;
  if (h.trend === "improving") return "You've been getting better at this — let's keep that going.";
  if (h.state === "can-say-unassisted") return "You had this last time — let's keep it sharp.";
  return "Welcome back — let's pick this up where we left off.";
}

function outcomeOf(r: SessionRecap | null): AttemptOutcome {
  if (!r || r.no_clear_run) return "no-clear";
  return (r.completed ?? []).includes(CORE_MILESTONE) ? "can-say" : "with-help";
}

// Recent half vs earlier half: a real upward move ⇒ "improving".
function trendOf(attempts: Attempt[]): TopicHistory["trend"] {
  if (attempts.length <= 1) return "new";
  const s = attempts.map((a) => SCORE[a.outcome]);
  const mid = Math.floor(s.length / 2);
  const earlier = s.slice(0, mid);
  const recent = s.slice(mid);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return avg(recent) > avg(earlier) + 0.25 ? "improving" : "steady";
}

export async function buildJournal(store: Store, projectId: string, nowMs = Date.now()): Promise<Journal> {
  const map = await buildSpeakingMap(store, projectId);
  const allSessions = await store.listSessions(projectId);

  const topics: TopicHistory[] = [];
  const weaknessHits = new Map<string, { occ: number; topics: Set<string>; lastSeen: string }>();
  let latestSharpenings: { said: string; better: string }[] = [];
  let latestAt = "";

  for (const entry of map) {
    const unit = await store.getUnitByTopic(projectId, entry.topic);
    const sessions = unit
      ? allSessions.filter((s) => s.unit_id === unit.id).sort((a, b) => a.started_at.localeCompare(b.started_at))
      : [];
    const attempts: Attempt[] = sessions.map((s) => ({
      at: s.started_at,
      outcome: outcomeOf(s.recap),
      bestAttempt: s.recap?.best_attempt ?? "",
    }));
    const last = sessions[sessions.length - 1];
    const lastUnowned = last ? [...(last.recap?.not_completed ?? []), ...(last.recap?.assisted ?? [])] : [];
    topics.push({ topic: entry.topic, state: entry.state, lastPracticedAt: entry.lastPracticedAt, attempts, trend: trendOf(attempts), lastUnowned });

    // Recurring weakness = a milestone the user did NOT own (not_completed OR assisted),
    // counted across this topic's sessions. Milestone labels repeat verbatim → precise.
    for (const s of sessions) {
      const unowned = [...(s.recap?.not_completed ?? []), ...(s.recap?.assisted ?? [])];
      for (const label of unowned) {
        const hit = weaknessHits.get(label) ?? { occ: 0, topics: new Set<string>(), lastSeen: "" };
        hit.occ += 1;
        hit.topics.add(entry.topic);
        if (s.started_at > hit.lastSeen) hit.lastSeen = s.started_at;
        weaknessHits.set(label, hit);
      }
      // Keep the single most-recent session's sharpenings (real said→better pairs).
      if (s.recap && !s.recap.no_clear_run && s.started_at >= latestAt) {
        latestAt = s.started_at;
        latestSharpenings = s.recap.better_expressions ?? [];
      }
    }
  }

  const weaknesses: RecurringWeakness[] = [...weaknessHits.entries()]
    .filter(([, h]) => h.occ >= 2) // RECURRING only — seen in ≥2 sessions
    .map(([label, h]) => ({ label, occurrences: h.occ, topics: [...h.topics], lastSeen: h.lastSeen }))
    .sort((a, b) => b.occurrences - a.occurrences);

  const revisit = buildRevisit(topics, new Set(weaknesses.flatMap((w) => w.topics)), nowMs);

  const journal: Journal = { topics, weaknesses, sharpenings: latestSharpenings, revisit };
  // M3.4: attach the ambient "why now" nudge to each pick (needs the full journal).
  journal.revisit = journal.revisit.map((r) => ({ ...r, nudge: nudgeFor(journal, r.topic, nowMs) }));
  return journal;
}

// M3.4 ambient: WHY today's pick is worth it — a short, calm reason shown on the suggested
// topic so the nudge is present, not pushy. Derived (no model). Returns "" if nothing notable.
// Milestone labels are the engine's internal English names; the nudge is UI text (Chinese).
const MILESTONE_ZH: Record<string, string> = {
  "the full explanation": "完整讲解",
  "the PM version": "讲给 PM",
  "the engineer version": "讲给工程师",
  "the tough follow-up question": "接住追问",
};

export function nudgeFor(journal: Journal, topic: string, nowMs = Date.now()): string {
  const h = journal.topics.find((t) => t.topic === topic);
  if (!h) return "";
  if (journal.weaknesses.some((w) => w.topics.includes(topic))) return "反复卡在这里 —— 今天把它解决";
  if (h.lastUnowned.length) return `「${MILESTONE_ZH[h.lastUnowned[0]!] ?? h.lastUnowned[0]}」该不看提示再试一次了`;
  if (h.attempts.length === 0) return "还没练过 —— 适合从这里开始";
  if (h.lastPracticedAt) {
    const days = Math.floor((nowMs - Date.parse(h.lastPracticedAt)) / 86_400_000);
    if (days >= 3) return `${days} 天没练了`;
  }
  return "保持手感";
}

// Spaced-repetition-ish: what's worth your next 10 minutes. with-help & stale & weak rank
// up; mastered topics decay low but resurface after a long gap. NOT a fake %.
function buildRevisit(topics: TopicHistory[], weakTopics: Set<string>, nowMs: number): RevisitSuggestion[] {
  const out: RevisitSuggestion[] = [];
  for (const t of topics) {
    const days = t.lastPracticedAt ? (nowMs - Date.parse(t.lastPracticedAt)) / 86_400_000 : Infinity;
    let base: number;
    let reason: RevisitSuggestion["reason"];
    if (t.state === "practiced-with-help") { base = 3; reason = "with-help"; }
    else if (t.state === "not-started") { base = 1.5; reason = "not-started"; }
    else { base = 0.5; reason = "stale"; } // mastered — low, grows only with staleness
    if (weakTopics.has(t.topic)) { base += 1.5; reason = "weak"; }
    const staleness = Number.isFinite(days) ? Math.min(days, 14) * 0.3 : 0; // untouched: no staleness boost
    out.push({ topic: t.topic, reason, dueScore: Number((base + staleness).toFixed(2)) });
  }
  return out.sort((a, b) => b.dueScore - a.dueScore);
}
