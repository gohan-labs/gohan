import type { PracticeStepMaterial, SpeakingUnit } from "./types";

// Reframe AUDIENCE LENS — a structural shape for switching listeners, NEVER the
// spoken_version text (dumping that re-introduces the parroting trap, DECISIONS
// #19/#20). Single source of truth: shown always-on as a glanceable hint in the
// cockpit AND woven into the help/stall repair at the reframe steps.
const LENS_PM = "problem → who it's for → the value (skip the stack)";
const LENS_ENG = "one concrete mechanism + one trade-off you can defend";

// Deterministic coach utterances (point 3). LISTEN / SHADOW / SHOW_FRAME / retry
// are DELIVERED from pre-generated, grounded material — no LLM at delivery time.
// The LLM is reserved for reactive steps (stall classification, expression
// rewrite, fresh adversarial escalation). This is the English coaching layer's
// deterministic half; it renders neutral engine intents into spoken English.
//
// Materials are STEP-REVEALED: each function returns what the user should hear at
// that step, not a dump of the whole plan.

export const coach = {
  open(unit: SpeakingUnit): string {
    // Spoken welcome only (the on-screen "how this works" lives in onboarding, shown
    // once before Begin). Kept to one short line so it never crowds the screen.
    return `I've read your code — let's get you explaining it out loud. I'll go first, you echo, then you make it your own.`;
  },

  // Re-paced: one short SHADOWABLE chunk per focus claim. ONE clean line — reading
  // it aloud IS the repeat (no separate echo prompt, no repeated chunk on screen).
  listenChunk(chunk: string, idx: number, total: number): string {
    return `Piece ${idx} of ${total} — read this aloud:\n\n  “${chunk}”`;
  },
  shadow(chunk: string): string {
    return `Read this aloud:\n\n  “${chunk}”`;
  },
  // Per-claim independent production (just this piece). Never blank — the UI shows
  // a starter + keywords scaffold alongside this prompt.
  ownWordsClaim(): string {
    // One short line — the starter + keywords scaffold is visible below, no need to narrate it.
    return "Now say that piece in your own words — a sentence or two.";
  },
  // Final free explanation that combines all the pieces (the real target).
  combine(): string {
    return "Now put it all together in your own words — about 30–60 seconds: what it is, how it's organized, what it runs on.";
  },
  // Cut-off / empty turn: do NOT treat as a stall or advance. Reassure and reprompt.
  cutOff(): string {
    return "I may have cut you off — no rush. Take your time, and try that again when you're ready.";
  },

  // Drop-back when the user is still stuck after a repair: an easy, low-pressure
  // repeat. We do NOT keep pushing — we make it small and move on.
  simplifyRepeat(chunk: string): string {
    return `No problem — let's make this easy. Just say this one line back to me, that's all:\n\n  “${chunk}”`;
  },

  // 4a. LANGUAGE stall → sentence frames (revealed only now).
  languageFrame(frames: string[]): string {
    return (
      "You've got the idea — let's get the words. Try filling in one of these:\n" +
      frames.map((f) => `  • ${f}`).join("\n")
    );
  },

  // 4b. COMPREHENSION stall → CONCEPT-FIRST explanation; source is expandable evidence.
  //     (point 1: plain English first, NOT a file walkthrough.)
  comprehension(material: PracticeStepMaterial): string {
    const evidence =
      material.source_refs.length > 0 ? `\n\n  (Want to see it in the code? ${material.source_refs[0]})` : "";
    return `Let's make the idea solid first, then the words come easy.\n\n  ${material.concept_explanation}${evidence}`;
  },

  // 4c. STRUCTURE stall → a framing to organize what they already understand.
  // One clean sentence (no trailing clause) so it reads well when the retry line
  // is appended after it — the frame itself ends the sentence.
  structureFrame(frame: string): string {
    return `You understand it — it just needs a shape. Try this order: ${frame}.`;
  },

  // retry AFTER a matching repair — never a generic "try again". These are appended
  // right after the repair above, so they must NOT repeat its wording.
  retryAfterRepair(kind: "language" | "comprehension" | "structure"): string {
    const lead = {
      language: "Now use one of those frames and say it again.",
      comprehension: "Now that the idea's clear, say it again in your own words.",
      structure: "Now say it in that order, out loud.",
    } as const;
    return lead[kind];
  },

  // 5. REFRAME for audience.
  reframePM(): string {
    return "Now say it to a non-technical PM — lead with the problem and the user value, not the stack.";
  },
  reframeEngineer(): string {
    return "Now say it to an engineer — same idea, but add one concrete technical detail you can defend.";
  },
  // Always-on glanceable lens for the reframe step (structure, not phrasing).
  audienceLens(audience: "pm" | "eng"): string {
    return audience === "pm" ? LENS_PM : LENS_ENG;
  },
  // Reframe stall / "Help me say this": give the AUDIENCE LENS (structure) and a
  // retry nudge — never the spoken_version. (The old path handed back claim-0's
  // language frames here, which were off-topic for "switch to this listener".)
  reframeHelp(audience: "pm" | "eng"): string {
    const who = audience === "pm" ? "a non-technical PM" : "an engineer";
    return `No problem — keep the shape simple: ${this.audienceLens(audience)}. Now say it to ${who}, in your own words.`;
  },

  // Reframe FINAL escape (after the lens + still stuck, or when easing): reveal ONE
  // grounded model phrasing to SHADOW — low-pressure, clearly "one way to say it", and
  // honestly logged as practiced-with-help. Consistent with DECISIONS #19 (reveal
  // recommended phrasing AFTER the user has attempted). NOT used at the adversarial test.
  reframeShadow(audience: "pm" | "eng", model: string): string {
    const who = audience === "pm" ? "a PM" : "an engineer";
    return `That's a tricky switch — here's one natural way to say it to ${who}. Read it aloud, then we'll move on:\n\n  “${model}”`;
  },

  // Adversarial repeated stall: an EXPLICIT, kind skip — never pretend it was answered,
  // never march silently. (Content is still never supplied at the test.)
  adversarialSkip(): string {
    return "All good — let's leave that tough one for next time. No need to force it today.";
  },

  // 6. ADVERSARIAL — delivered from a pre-generated grounded question (escalation is reactive/LLM).
  adversarial(question: string): string {
    return `Here's the kind of question a skeptical engineer would ask:\n\n  “${question}”\n\nTake your time — answer from what you actually know.`;
  },

  // Adversarial-stall repair: soften the FRAMING, never pre-supply the answer's
  // content (brief §8 step 6). Give a STRUCTURE prompt that makes the user retrieve
  // the content themselves — no opening lines, no "start with 'No, …'".
  // Confidently-WRONG repair: the speaker FLUENTLY asserted something not in the
  // code. Name the actual fact for that specific term, then have them restate.
  // "Never confidently wrong" applies to the user too. `correctFacts` is the
  // grounded replacement (e.g. "PostgreSQL with pgvector") or a fallback concept.
  factualCorrection(terms: string[], correctFacts: string): string {
    return (
      `Quick check — I didn't find ${terms.join(" / ")} anywhere in your code, so let's not claim that. ` +
      `It actually uses ${correctFacts}. Say that piece again with the real pieces.`
    );
  },

  // HEDGED wrong guess ("I think maybe MongoDB?"): honest uncertainty, not a
  // confident error. Acknowledge the hedge, teach the real fact gently, no scolding.
  gentleFactTeach(terms: string[], correctFacts: string): string {
    return (
      `Good instinct to flag that you're not sure — that's the right move. ` +
      `It's not ${terms.join(" / ")}; it actually uses ${correctFacts}. Want to try that piece again with that?`
    );
  },

  adversarialStallStructure(): string {
    return (
      "No need for a perfect answer — just structure it. Give a clear yes or no first, " +
      "then name one part of the system that's actually involved, and say one true thing about it. " +
      "Answer from what you know."
    );
  },
};
