import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSpeakingMap, suggestNext, CORE_MILESTONE } from "../src/core/speakingMap";
import type { Store } from "../src/core/store";
import type { Session, SpeakingUnit } from "../src/core/types";

// Tri-state is DERIVED from real session recaps — never stored, never a fake %.

function unit(id: string, topic: string): SpeakingUnit {
  return { id, project_id: "p", topic, learning_goal: "", grounded_claims: [], spoken_versions: { simple: "", natural: "", pm: "", engineer: "" }, vocabulary: [], built_at: "" };
}
function session(unitId: string, startedAt: string, completed?: string[], assisted: string[] = []): Session {
  return {
    id: "s_" + startedAt, project_id: "p", unit_id: unitId, plan_id: "pl", started_at: startedAt,
    state: "done", pressure_level: "scaffold", turns: [], detected_gaps: [],
    recap: completed === undefined ? null : {
      session_id: "s", practiced: "", better_expressions: [], gap_to_revisit: "", best_attempt: "x",
      no_clear_run: false, not_completed: [], assisted, completed,
    },
  } as Session;
}

// A fake store exposing only what buildSpeakingMap reads.
function fakeStore(opts: { topics: string[]; units: SpeakingUnit[]; sessions: Session[] }): Store {
  return {
    getSignpost: async () => ({ candidate_topics: opts.topics } as any),
    listSessions: async () => opts.sessions,
    getUnitByTopic: async (_p: string, topic: string) => opts.units.find((u) => u.topic === topic) ?? null,
  } as unknown as Store;
}

test("topic with no session → not-started", async () => {
  const store = fakeStore({ topics: ["alpha"], units: [unit("u1", "alpha")], sessions: [] });
  const map = await buildSpeakingMap(store, "p");
  assert.equal(map[0]!.state, "not-started");
  assert.equal(map[0]!.sessions, 0);
});

test("a recap with the CORE milestone in `completed` → can-say-unassisted", async () => {
  const store = fakeStore({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [session("u1", "2026-06-24T10:00:00Z", [CORE_MILESTONE, "the PM version"])],
  });
  const map = await buildSpeakingMap(store, "p");
  assert.equal(map[0]!.state, "can-say-unassisted");
});

test("practiced but core only ASSISTED (not in completed) → practiced-with-help", async () => {
  const store = fakeStore({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [session("u1", "2026-06-24T10:00:00Z", ["the PM version"], [CORE_MILESTONE])],
  });
  const map = await buildSpeakingMap(store, "p");
  assert.equal(map[0]!.state, "practiced-with-help", "an assisted core is NOT unassisted mastery");
});

test("legacy session (recap without `completed`) defaults to practiced-with-help, never mastery", async () => {
  const store = fakeStore({
    topics: ["alpha"], units: [unit("u1", "alpha")],
    sessions: [session("u1", "2026-06-24T10:00:00Z", undefined)],
  });
  const map = await buildSpeakingMap(store, "p");
  assert.equal(map[0]!.state, "practiced-with-help");
});

test("lastPracticedAt is the most recent session; suggestNext prefers untouched then in-progress", async () => {
  const store = fakeStore({
    topics: ["alpha", "beta", "gamma"],
    units: [unit("u1", "alpha"), unit("u2", "beta")], // gamma not grounded yet
    sessions: [
      session("u1", "2026-06-20T10:00:00Z", [CORE_MILESTONE]), // alpha mastered
      session("u2", "2026-06-22T10:00:00Z", []),               // beta with help
      session("u2", "2026-06-24T10:00:00Z", []),               // beta, newer
    ],
  });
  const map = await buildSpeakingMap(store, "p");
  const beta = map.find((e) => e.topic === "beta")!;
  assert.equal(beta.lastPracticedAt, "2026-06-24T10:00:00Z");
  assert.equal(map.find((e) => e.topic === "gamma")!.grounded, false);
  // alpha mastered, beta in-progress, gamma untouched → suggest the untouched one first.
  assert.equal(suggestNext(map), "gamma");
});
