import type { Store } from "./store";

// M2 W1 — the Speaking Map state model. For each of the project's candidate_topics,
// derive a per-topic STATE from REAL session outcomes — never a fake %, never stored
// progress that can drift. Computed on read from saved sessions + their honest recap
// buckets (completed / assisted / not_completed).
//
//   not-started          — no session for this topic yet
//   practiced-with-help  — practiced, but the core was only assisted / never finished
//   can-say-unassisted   — some session produced the CORE explanation UNASSISTED

export type TopicState = "not-started" | "practiced-with-help" | "can-say-unassisted";

export interface SpeakingMapEntry {
  topic: string;
  state: TopicState;
  sessions: number;
  lastPracticedAt: string | null;
  /** Whether a unit has been built/grounded for the topic (cheap to start vs first-grounding). */
  grounded: boolean;
}

// The milestone that defines mastery of a topic: giving the full overview unassisted.
// Matches MILESTONES[combine].label in sessionEngine.ts.
export const CORE_MILESTONE = "the full explanation";

export async function buildSpeakingMap(store: Store, projectId: string): Promise<SpeakingMapEntry[]> {
  const signpost = await store.getSignpost(projectId);
  const topics = signpost?.candidate_topics ?? [];
  const allSessions = await store.listSessions(projectId);

  const entries: SpeakingMapEntry[] = [];
  for (const topic of topics) {
    const unit = await store.getUnitByTopic(projectId, topic);
    const sessions = unit ? allSessions.filter((s) => s.unit_id === unit.id) : [];
    // Mastery = the CORE milestone shows up in a recap's `completed` (said unassisted).
    // Legacy recaps lack `completed` → they fall through to practiced-with-help, never
    // over-claiming mastery for a session we can't prove was unassisted.
    const masteredUnassisted = sessions.some((s) => (s.recap?.completed ?? []).includes(CORE_MILESTONE));
    const state: TopicState = sessions.length === 0 ? "not-started" : masteredUnassisted ? "can-say-unassisted" : "practiced-with-help";
    const times = sessions.map((s) => s.started_at).filter(Boolean).sort();
    entries.push({
      topic,
      state,
      sessions: sessions.length,
      lastPracticedAt: times.length ? times[times.length - 1]! : null,
      grounded: !!unit,
    });
  }
  return entries;
}

// The one "today" pick — the next thing worth practicing. Dumb on purpose (NOT a
// recommender): first untouched topic, else the first still needing work, else null
// (everything's masterable unassisted — nothing to nudge).
export function suggestNext(entries: SpeakingMapEntry[]): string | null {
  return (
    entries.find((e) => e.state === "not-started")?.topic ??
    entries.find((e) => e.state === "practiced-with-help")?.topic ??
    null
  );
}
