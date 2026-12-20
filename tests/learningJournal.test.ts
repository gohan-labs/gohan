import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJournal, continuityLine, nudgeFor, type Journal, type TopicHistory } from "../src/core/learningJournal";
import { CORE_MILESTONE } from "../src/core/speakingMap";
import type { Store } from "../src/core/store";
import type { Session, SpeakingUnit } from "../src/core/types";

const NOW = Date.parse("2026-06-24T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

function unit(id: string, topic: string): SpeakingUnit {
  return { id, project_id: "p", topic, learning_goal: "", grounded_claims: [], spoken_versions: { simple: "", natural: "", pm: "", engineer: "" }, vocabulary: [], built_at: "" };
}
function sess(unitId: string, at: string, recap: Partial<Session["recap"] & object> | null): Session {
  return {
    id: "s_" + unitId + "_" + at, project_id: "p", unit_id: unitId, plan_id: "pl", started_at: at,
    state: "done", pressure_level: "scaffold", turns: [], detected_gaps: [],
    recap: recap === null ? null : {
      session_id: "s", practiced: "", better_expressions: [], gap_to_revisit: "", best_attempt: "x",
      no_clear_run: false, not_completed: [], assisted: [], completed: [], ...recap,
    },
  } as Session;
}
function store(opts: { topics: string[]; units: SpeakingUnit[]; sessions: Session[] }): Store {
  return {
    getSignpost: async () => ({ candidate_topics: opts.topics } as any),
    listSessions: async () => opts.sessions,
    getUnitByTopic: async (_p: string, topic: string) => opts.units.find((u) => u.topic === topic) ?? null,
  } as unknown as Store;
}

test("topic trend: later sessions beating earlier ones ⇒ improving", async () => {
  const s = store({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [
      sess("u1", daysAgo(9), { no_clear_run: true }),                 // no-clear (0)
      sess("u1", daysAgo(6), { assisted: ["the full explanation"] }), // with-help (1)
      sess("u1", daysAgo(1), { completed: [CORE_MILESTONE] }),        // can-say (2)
    ],
  });
  const j = await buildJournal(s, "p", NOW);
  const alpha = j.topics.find((t) => t.topic === "alpha")!;
  assert.equal(alpha.attempts.length, 3);
  assert.equal(alpha.trend, "improving");
  assert.deepEqual(alpha.attempts.map((a) => a.outcome), ["no-clear", "with-help", "can-say"]);
});

test("a single session is 'new', not a trend", async () => {
  const s = store({ topics: ["alpha"], units: [unit("u1", "alpha")], sessions: [sess("u1", daysAgo(2), {})] });
  const j = await buildJournal(s, "p", NOW);
  assert.equal(j.topics[0]!.trend, "new");
});

test("recurring weakness = a milestone unowned in ≥2 sessions; a one-off is filtered", async () => {
  const s = store({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [
      sess("u1", daysAgo(5), { not_completed: ["the tough follow-up question"], assisted: ["the engineer version"] }),
      sess("u1", daysAgo(2), { not_completed: ["the tough follow-up question"] }),
    ],
  });
  const j = await buildJournal(s, "p", NOW);
  const labels = j.weaknesses.map((w) => w.label);
  assert.ok(labels.includes("the tough follow-up question"), "seen twice ⇒ recurring");
  assert.ok(!labels.includes("the engineer version"), "seen once ⇒ not recurring");
  assert.equal(j.weaknesses[0]!.occurrences, 2);
});

test("sharpenings come from the MOST RECENT real session", async () => {
  const s = store({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [
      sess("u1", daysAgo(5), { better_expressions: [{ said: "old", better: "OLD" }] }),
      sess("u1", daysAgo(1), { better_expressions: [{ said: "new", better: "NEW" }] }),
    ],
  });
  const j = await buildJournal(s, "p", NOW);
  assert.deepEqual(j.sharpenings, [{ said: "new", better: "NEW" }]);
});

function hist(over: Partial<TopicHistory>): TopicHistory {
  return { topic: "t", state: "practiced-with-help", lastPracticedAt: null, attempts: [{ at: "x", outcome: "with-help", bestAttempt: "" }], trend: "steady", lastUnowned: [], ...over };
}

test("continuityLine: a first-timer gets no continuity; history yields a grounded welcome-back", () => {
  assert.equal(continuityLine(hist({ attempts: [] })), null, "never practised ⇒ no continuity hook");
  assert.match(continuityLine(hist({ lastUnowned: ["the engineer version"] }))!, /Last time, the engineer version was the tricky part/);
  assert.match(continuityLine(hist({ trend: "improving" }))!, /getting better/);
  assert.match(continuityLine(hist({ state: "can-say-unassisted", trend: "steady" }))!, /keep it sharp/);
});

test("nudgeFor: a short, derived 'why now' for the picked topic", () => {
  const J = (topics: TopicHistory[], weaknesses: Journal["weaknesses"] = []): Journal => ({ topics, weaknesses, sharpenings: [], revisit: [] });
  assert.match(nudgeFor(J([hist({ topic: "weak", lastUnowned: ["the engineer version"] })], [{ label: "x", occurrences: 2, topics: ["weak"], lastSeen: "" }]), "weak", NOW), /反复卡在这里/);
  assert.match(nudgeFor(J([hist({ topic: "t", lastUnowned: ["the PM version"] })]), "t", NOW), /「讲给 PM」该不看提示再试一次了/);
  assert.match(nudgeFor(J([hist({ topic: "t", attempts: [], lastUnowned: [] })]), "t", NOW), /还没练过/);
  assert.match(nudgeFor(J([hist({ topic: "t", lastUnowned: [], lastPracticedAt: daysAgo(5) })]), "t", NOW), /5 天没练了/);
});

test("revisit ranks with-help/weak/stale above a freshly-mastered topic", async () => {
  const s = store({
    topics: ["mastered", "withhelp", "fresh-new"],
    units: [unit("u1", "mastered"), unit("u2", "withhelp")], // fresh-new has no unit yet
    sessions: [
      sess("u1", daysAgo(1), { completed: [CORE_MILESTONE] }),                         // mastered, recent
      sess("u2", daysAgo(8), { assisted: ["the full explanation"], not_completed: ["the engineer version"] }),
      sess("u2", daysAgo(3), { assisted: ["the full explanation"], not_completed: ["the engineer version"] }), // recurring weak
    ],
  });
  const j = await buildJournal(s, "p", NOW);
  assert.equal(j.revisit[0]!.topic, "withhelp", "the weak, stale, with-help topic is most due");
  const masteredScore = j.revisit.find((r) => r.topic === "mastered")!.dueScore;
  const withhelpScore = j.revisit.find((r) => r.topic === "withhelp")!.dueScore;
  assert.ok(withhelpScore > masteredScore);
});
