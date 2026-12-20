import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionEngine } from "../src/core/sessionEngine";
import type { ModelClient } from "../src/core/modelClient";
import type { GroundedClaim, ProjectGlossary, SessionPlan, SpeakingUnit } from "../src/core/types";

// Guided-journey refinements (Part 2): scaffold is never blank, repeated help does
// NOT march to Challenge, and internal labels never leak.

const stub: ModelClient = {
  async extract(_role, args: any) {
    if (args.label === "stall_classify") return { type: "comprehension", probe: "" } as any;
    if (args.label === "session_recap") return { practiced: "p", better_expressions: [{ said: "it does stuff", better: "it turns sensor readings into watering plans" }], gap_to_revisit: "g" } as any;
    throw new Error("unexpected " + args.label);
  },
  modelFor: () => "stub",
};

function fixtures() {
  const focus: GroundedClaim[] = [
    { id: "c1", project_id: "p", topic_id: "t", text: "Storage is SQLite with Litestream.", kind: "structural", confidence: "observed", model_confidence: "observed", citations: [], user_status: "unconfirmed", user_correction: null, created_at: "" },
  ];
  const glossary: ProjectGlossary = { project_id: "p", built_at: "", terms: [] };
  const unit: SpeakingUnit = { id: "u", project_id: "p", topic: "product-overview", learning_goal: "explain Fernwick", grounded_claims: ["c1"], spoken_versions: { simple: "", natural: "", pm: "", engineer: "" }, vocabulary: [], built_at: "" };
  const plan: SessionPlan = {
    id: "pl", project_id: "p", unit_id: "u", focus_claim_ids: ["c1"], est_minutes: 10,
    materials: [{ claim_id: "c1", concept_explanation: "It stores data in SQLite with Litestream.", source_refs: ["CLAUDE.md:45"], shadow_phrase: "Fernwick Hub is a Phoenix backend.", vocabulary: ["Phoenix backend", "garden irrigation", "soil sensors"], language_frames: ["It's a ___ that ___"], frame: "What → How → Value", anticipated_adversarial: [{ question: "Just a timer on a water valve?", answer_hint: "", cite: "x" }] }],
    target_explanation: "Fernwick Hub is a Phoenix backend for a garden irrigation app.", built_at: "",
  };
  return { focus, glossary, unit, plan };
}

test("own-words is NEVER blank — view() provides a starter + keywords + original", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("Fernwick Hub is a Phoenix backend"); // echo -> own_words
  const v = engine.view();
  assert.equal(v.phase, "Say with help");
  assert.ok(v.scaffold.starter.length > 0, "starter must not be blank");
  assert.equal(v.scaffold.original, "Fernwick Hub is a Phoenix backend.");
  assert.ok(v.scaffold.keywords.length > 0);
});

test("M3.1 continuity: a given welcome-back line is spoken at the open (and absent otherwise)", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const withCont = new SessionEngine(unit, plan, stub, { focus, glossary, continuity: "Last time, the engineer version was the tricky part — let's give it another go." });
  const r = await withCont.start();
  assert.ok(r.agent.some((l) => /tricky part/.test(l)), "continuity line opens the session");
  const plain = new SessionEngine(unit, plan, stub, { focus, glossary });
  const r2 = await plain.start();
  assert.ok(!r2.agent.some((l) => /tricky part/.test(l)), "no continuity ⇒ no line");
});

test("internal labels never leak into agent copy", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back now please");
  const r = await engine.respond("", { selfFlag: true }); // ask for help
  const text = r.agent.join(" ");
  assert.doesNotMatch(text, /self-flag|self_flag|\(self/i);
  assert.doesNotMatch(text, /\b(language|comprehension|structure)\b stall/i);
});

test("CUT-OFF GUARD: empty / one-word turn does not advance, classify, or log a gap", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back now please"); // -> own_words ("Say with help")
  const turnsBefore = engine.getSession().turns.length;

  const r = await engine.respond("SQLite."); // one word — a cut-off, not an answer
  assert.match(r.agent.join(" "), /cut you off/i);
  assert.equal(r.done, false);
  assert.equal(engine.view().phase, "Say with help", "must stay on the same step");
  assert.equal(engine.getSession().detected_gaps.length, 0, "no false stall gap");
  assert.equal(engine.getSession().turns.length, turnsBefore, "cut-off is not recorded as a user turn");

  // An empty turn is also guarded.
  const r2 = await engine.respond("");
  assert.match(r2.agent.join(" "), /cut you off/i);
  assert.equal(engine.getSession().detected_gaps.length, 0);
});

test("repeated help → simplify, then skip Reframe/Challenge to a gentle recap", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back now please"); // -> own_words
  await engine.respond("", { selfFlag: true }); // help #1 -> comprehension repair
  const simp = await engine.respond("", { selfFlag: true }); // help #2 -> simplify (easy repeat)
  assert.match(simp.agent.join(" "), /let's make this easy/i);
  await engine.respond("Fernwick Hub is a Phoenix backend."); // accept easy repeat -> advance to combine
  const afterCombine = await engine.respond("Fernwick Hub is a Phoenix backend for a garden irrigation app.");
  // Struggled twice ⇒ Reframe + Challenge skipped, straight to recap.
  assert.equal(afterCombine.done, true);
  assert.match(afterCombine.agent.join(" "), /kept it simple today/i);
  const states = engine.getSession().turns.map((t) => t.state);
  assert.ok(!states.includes("adversarial"), "must NOT reach the adversarial/Challenge step");
  // Recap reflects a REAL run: best_attempt is the user's actual words, not invented.
  const recap = engine.getSession().recap!;
  assert.equal(recap.no_clear_run, false);
  assert.match(recap.best_attempt, /garden irrigation app/);
});

// ── Catch the freeze ─────────────────────────────────────────────────────────
// A SPOKEN give-up ("I don't know how to say that", "it's hard for me") must act
// exactly like pressing "Help me say this": treated as a stall, never advanced past,
// and the recap must honestly report the steps that weren't completed.

// Drive cleanly (no stalls) up to and including reframe_pm, leaving the engine at
// the reframe_eng ("say it to an engineer") step.
async function driveToReframeEng(engine: SessionEngine) {
  await engine.start(); // listen_shadow
  await engine.respond("I will now read this line aloud to you"); // -> own_words
  await engine.respond("Fernwick Hub is a Phoenix backend that waters garden beds"); // own_words -> combine
  await engine.respond("Fernwick Hub is a Phoenix backend for a garden irrigation application"); // combine -> reframe_pm
  await engine.respond("For a PM, it turns messy watering schedules into plans gardeners keep coming back to"); // reframe_pm -> reframe_eng
}

test("FREEZE at reframe-engineer: a spoken give-up does NOT advance and fires a repair", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine);
  assert.equal(engine.view().phase, "To an engineer"); // at reframe_eng

  const r = await engine.respond("It's hard for me, I don't know how to say as an engineer");
  // Must NOT advance and must NOT declare success.
  assert.equal(r.done, false);
  assert.equal(engine.getSession().state, "reframe_eng", "must stay on the engineer step");
  assert.doesNotMatch(r.agent.join(" "), /recap|skeptical engineer would ask/i);
  // Must fire a matching repair (W1: the engineer AUDIENCE LENS — structure, not content).
  assert.match(r.agent.join(" "), /trade-off|say it to an engineer/i);
  // The freeze is recorded as a real stall, not swallowed.
  assert.equal(engine.getSession().detected_gaps.length, 1);
});

test("FREEZE at adversarial: a spoken give-up does NOT advance to recap, fires structure scaffold", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine);
  await engine.respond("For an engineer, it's a Phoenix service backed by SQLite with Litestream"); // reframe_eng -> adversarial
  assert.equal(engine.view().phase, "Challenge"); // at adversarial

  const r = await engine.respond("I don't know how to say that");
  assert.equal(r.done, false, "a give-up must NOT march to the recap");
  assert.equal(engine.getSession().state, "adversarial", "must stay on the challenge");
  // Adversarial repair scaffolds STRUCTURE, never supplies the answer's content.
  assert.match(r.agent.join(" "), /clear yes or no|just structure it/i);
  assert.doesNotMatch(r.agent.join(" "), /here's your recap/i);
});

// Regression: a learner
// completed combine + both reframes with REAL attempts, then froze ONLY at the
// Challenge (give-up → structure repair → help). The saved recap was missing
// `not_completed` and the honest "didn't get to the tough follow-up question" line.
// Lock the committed behavior: a recap must name the un-answered Challenge while NOT
// reporting the steps the user actually completed as un-done.
test("REGRESSION: froze only at Challenge → recap names the tough follow-up, not the completed steps", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine);
  // A real engineer attempt — reframe_eng IS completed (as in the scenario above).
  await engine.respond("For an engineer, it's a Phoenix service backed by SQLite with Litestream"); // -> adversarial
  assert.equal(engine.view().phase, "Challenge", "at the adversarial/Challenge step");

  await engine.respond("I don't know, but could you give me an answer?"); // give-up -> structure repair
  const end = await engine.respond("", { selfFlag: true }); // help/empty after the repair -> skip to recap

  assert.equal(end.done, true);
  const recap = engine.getSession().recap!;
  assert.equal(recap.no_clear_run, false, "earlier real attempts DID happen");
  assert.ok(recap.best_attempt.length > 0, "the earlier real answers give a best take");
  // The Challenge was never answered — the recap MUST say so (the bug: it didn't).
  assert.ok(recap.not_completed.includes("the tough follow-up question"));
  assert.match(end.agent.join(" "), /didn't get to/i);
  assert.match(end.agent.join(" "), /tough follow-up question/i);
  // The steps the user DID complete must NOT be reported as un-done.
  assert.ok(!recap.not_completed.includes("the engineer version"), "engineer version was completed");
  assert.ok(!recap.not_completed.includes("the PM version"), "PM version was completed");
  assert.ok(!recap.not_completed.includes("the full explanation"), "combine was completed");
  // Distinguish from the eased-away case: the user DID reach the Challenge step.
  assert.ok(engine.getSession().turns.map((t) => t.state).includes("adversarial"), "reached the Challenge");
});

// W2 regression: "your best take" must be something the user PRODUCED, not a model
// they READ. A run once surfaced the assisted, STT-garbled engineer read-back
// as the best take (it was merely the longest). Exclude assisted-step turns.
test("W2: an ASSISTED engineer read-back is NOT shown as 'your best take'", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  // A long model line — longer than any real attempt, so the old longest-wins rule
  // would have picked it. The unique token "pluggable" proves it did NOT.
  unit.spoken_versions.engineer =
    "Fernwick Hub is a pluggable Phoenix backend with Oban workers and MQTT sensor feeds spanning many valve vendors in one very long winded engineer model line";
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine); // real own_words / combine / reframe_pm attempts
  // Freeze at the engineer step twice → graduated escape reveals the model to SHADOW.
  await engine.respond("I don't know how to say that"); // give-up #1 → audience-lens repair
  const esc = await engine.respond("it's hard for me, I can't"); // give-up #2 → reveal model (assisted)
  assert.match(esc.agent.join(" "), /read it aloud|natural way to say it/i);
  // Two freezes ease the pressure: the read-back is accepted and the run winds down to
  // the recap (adversarial skipped), with the engineer step logged assisted.
  const end = await engine.respond(unit.spoken_versions.engineer); // user READS it back → recap
  assert.equal(end.done, true);

  const recap = engine.getSession().recap!;
  assert.equal(recap.no_clear_run, false);
  assert.ok(!/pluggable/.test(recap.best_attempt), "best take must NOT be the assisted read-back");
  assert.match(recap.best_attempt, /messy watering|garden irrigation/, "best take is a REAL unassisted attempt");
  assert.ok((recap.assisted || []).includes("the engineer version"), "engineer step honestly marked assisted");
});

// ── W1: reframe audience scaffolding (structure, never content) ──────────────
async function driveToReframePM(engine: SessionEngine) {
  await engine.start(); // listen_shadow
  await engine.respond("I will now read this line aloud to you"); // -> own_words
  await engine.respond("Fernwick Hub is a Phoenix backend that waters garden beds"); // -> combine
  await engine.respond("Fernwick Hub is a Phoenix backend for a garden irrigation application"); // -> reframe_pm
}

test("W1: reframe shows an always-on AUDIENCE LENS (structure), never the spoken_version", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  // Give the unit a spoken_version so we can prove it is NOT leaked on screen.
  unit.spoken_versions.pm = "It helps PMs turn messy watering schedules into lasting plans.";
  unit.spoken_versions.engineer = "A Phoenix service with Oban workers and MQTT sensor polling.";
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });

  await driveToReframePM(engine);
  let v = engine.view();
  assert.equal(v.phase, "To a PM");
  assert.match(v.audienceHint, /who it's for/, "PM lens is shown");
  assert.notEqual(v.audienceHint, unit.spoken_versions.pm);
  assert.doesNotMatch(v.audienceHint, /Oban|MQTT|Phoenix/, "never leaks the spoken_version content");

  await engine.respond("For a PM: it turns messy watering schedules into plans people keep coming back to"); // -> reframe_eng
  v = engine.view();
  assert.match(v.audienceHint, /trade-off/, "engineer lens is shown");
  assert.notEqual(v.audienceHint, unit.spoken_versions.engineer);
});

test("W1: help at a reframe returns the audience lens, NOT claim-0's language frames", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframePM(engine);

  const r = await engine.respond("", { selfFlag: true }); // help at reframe_pm
  const text = r.agent.join(" ");
  assert.match(text, /who it's for|non-technical PM/i, "gives PM-specific structure");
  // The old bug: help here handed back claim-0's frame ("It's a ___ that ___").
  assert.doesNotMatch(text, /It's a ___ that ___/);
  assert.equal(engine.getSession().state, "reframe_pm", "stays on the step until a real attempt");
});

test("HONEST recap: un-done steps (engineer version / tough question) are reported, not faked", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine);
  await engine.respond("I don't know how to say that"); // reframe_eng give-up #1 -> repair
  const end = await engine.respond("I can't, it's too hard"); // give-up #2 -> skip + eased -> recap

  assert.equal(end.done, true);
  const recap = engine.getSession().recap!;
  assert.equal(recap.no_clear_run, false, "earlier real attempts DID happen");
  assert.ok(recap.best_attempt.length > 0, "best_attempt is a real earlier answer");
  // The engineer version and the tough question were NOT done — recap must say so.
  assert.ok(recap.not_completed.includes("the engineer version"));
  assert.ok(recap.not_completed.includes("the tough follow-up question"));
  assert.match(end.agent.join(" "), /didn't get to/i);
  assert.match(end.agent.join(" "), /the engineer version/i);
  assert.match(end.agent.join(" "), /pick those up next time/i);
  // It must NOT have reached the adversarial step (eased away after the freeze).
  assert.ok(!engine.getSession().turns.map((t) => t.state).includes("adversarial"));
});

test("W2: recap pairs each better phrasing with what the user actually said", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframePM(engine);
  await engine.respond("For a PM: it turns messy watering schedules into plans people keep coming back to"); // -> reframe_eng
  await engine.respond("For an engineer: a Phoenix service backed by SQLite with Litestream"); // -> adversarial
  const end = await engine.respond("Yes — it reads soil sensors and rolls them up into weekly plans"); // adversarial -> recap

  assert.equal(end.done, true);
  const recap = engine.getSession().recap!;
  // Structured: pairs, not bare strings.
  assert.ok(Array.isArray(recap.better_expressions) && recap.better_expressions.length > 0);
  const pair = recap.better_expressions[0]!;
  assert.ok("said" in pair && "better" in pair);
  // Rendered: the connection to the user's words is visible.
  assert.match(end.agent.join(" "), /you said “it does stuff” → it turns sensor readings into watering plans/);
});

// ── C: graduated reframe escape (never a dead-end) + honest "assisted" accounting ──

test("C: stuck at a reframe after the lens → SHADOW a grounded model, logged as assisted (not a dead-end, not faked mastery)", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  unit.spoken_versions.pm = "For a PM: Fernwick turns messy watering schedules into plans people love.";
  unit.spoken_versions.engineer = "A Phoenix service with Oban workers and MQTT sensor polling.";
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframePM(engine); // at reframe_pm

  await engine.respond("I don't know how to say that"); // give-up #1 -> audience lens
  const shadow = await engine.respond("I can't, it's too hard"); // give-up #2 -> SHADOW the model
  // Reveals ONE grounded model to read aloud — NOT a silent skip to recap.
  assert.equal(shadow.done, false);
  assert.equal(engine.getSession().state, "reframe_pm", "stays on the step to shadow the model");
  assert.match(shadow.agent.join(" "), /read it aloud/i);
  assert.match(shadow.agent.join(" "), /plans people love/, "shows the grounded PM model");

  // Reading it aloud is accepted; since we're now eased, the engineer reframe also
  // becomes a low-pressure shadow (not a silent skip), then the adversarial test is dropped.
  const shadowEng = await engine.respond("For a PM: Fernwick turns messy watering schedules into plans people love.");
  assert.equal(shadowEng.done, false);
  assert.match(shadowEng.agent.join(" "), /read it aloud/i, "engineer reframe is shadowed too when eased");
  const end = await engine.respond("A Phoenix service with Oban workers and MQTT sensor polling.");
  assert.equal(end.done, true);
  const recap = engine.getSession().recap!;
  // Both shadowed reframes are ASSISTED — not independent mastery, not "never reached".
  assert.ok(recap.assisted.includes("the PM version"), "PM version logged as practiced-with-a-model");
  assert.ok(!recap.not_completed.includes("the PM version"), "assisted ≠ not_completed");
  assert.match(end.agent.join(" "), /practiced with a model/i);
  assert.match(end.agent.join(" "), /unassisted next time/i);
});

test("C: adversarial repeated stall → an EXPLICIT, kind skip (never content, never a silent march)", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await driveToReframeEng(engine);
  await engine.respond("For an engineer, it's a Phoenix service backed by SQLite with Litestream"); // -> adversarial
  assert.equal(engine.view().phase, "Challenge");

  await engine.respond("I don't know"); // stall #1 -> structure scaffold (no content)
  const end = await engine.respond("still no idea, I can't"); // stall #2 -> explicit skip -> recap
  assert.equal(end.done, true);
  assert.match(end.agent.join(" "), /leave that tough one for next time/i);
  // The test is never answered for them, and it's honestly reported as un-done.
  assert.ok(engine.getSession().recap!.not_completed.includes("the tough follow-up question"));
});

test("PART 3: no substantive attempt → honest recap, no manufactured success", async () => {
  const { focus, glossary, unit, plan } = fixtures();
  const engine = new SessionEngine(unit, plan, stub, { focus, glossary });
  await engine.start();
  await engine.respond("echo it back now please"); // listen_shadow -> own_words
  // own-words: help, help -> simplify, accept a 2-word non-answer -> combine
  await engine.respond("", { selfFlag: true });
  await engine.respond("", { selfFlag: true });
  await engine.respond("ok done");
  // combine: help, help -> simplify, accept a 2-word non-answer -> skip to recap
  await engine.respond("", { selfFlag: true });
  await engine.respond("", { selfFlag: true });
  const end = await engine.respond("ok done");

  assert.equal(end.done, true);
  const recap = engine.getSession().recap!;
  assert.equal(recap.no_clear_run, true, "no real attempt ⇒ must be flagged");
  assert.equal(recap.best_attempt, "");
  assert.deepEqual(recap.better_expressions, [], "must NOT manufacture better phrasings");
  assert.match(end.agent.join(" "), /didn't get a clear run/i);
});
