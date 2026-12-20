import { z } from "zod/v4";
import type { ModelClient } from "./modelClient";
import type {
  GroundedClaim,
  PracticeStepMaterial,
  ProjectGlossary,
  Session,
  SessionPlan,
  SessionRecap,
  SpeakingUnit,
  StallType,
  TranscriptCorrection,
} from "./types";
import { coach } from "./coachTemplates";
import { detectStall, detectGiveUp, classifyStall, isHedged } from "./stall";
import { buildEvidenceCorpus, ungroundedInfraTerms, correctionFactFor } from "./groundingGuard";
import { newId } from "./ids";

// SessionEngine — the practice arc as an explicit state machine (language-agnostic
// core; English wording comes from coachTemplates + the reactive LLM). Re-paced:
// per-claim listen→shadow→own-words mini-cycles, then a combine, reframes, an
// adversarial, and a recap. All THREE stall repairs are wired from the start.

type StepKind =
  | "listen_shadow"
  | "own_words"
  | "combine"
  | "reframe_pm"
  | "reframe_eng"
  | "adversarial"
  | "recap";

interface Step {
  kind: StepKind;
  claimIdx?: number;
}

// ≥ this many rescue events (stall / help / wrong-fact) in a unit ⇒ stop pushing
// pressure: skip Reframe/Challenge and go to a gentle recap.
const STRUGGLE_PAUSE = 2;

// Producing milestones the recap reports on honestly. A step is "completed" only
// when the user produced a REAL attempt for it (not a give-up, not a cut-off, not
// an eased-away skip). The recap names any milestone NOT completed so it never
// declares success the user didn't earn (e.g. "we didn't get the engineer version").
const MILESTONES: { kind: StepKind; label: string }[] = [
  { kind: "combine", label: "the full explanation" },
  { kind: "reframe_pm", label: "the PM version" },
  { kind: "reframe_eng", label: "the engineer version" },
  { kind: "adversarial", label: "the tough follow-up question" },
];

const RecapSchema = z.object({
  practiced: z.string(),
  better_expressions: z.array(z.object({ said: z.string(), better: z.string() })),
  gap_to_revisit: z.string(),
});

export interface EngineReply {
  agent: string[];
  done: boolean;
}

export class SessionEngine {
  private steps: Step[];
  private cursor = 0;
  private awaitingRetry = false;
  private awaitingSimplify = false;
  /** Rescue events (stall / help / wrong-fact) this unit. ≥2 ⇒ stop pushing pressure. */
  private struggleCount = 0;
  /** Producing steps the user completed with a REAL (unassisted) attempt. */
  private completed = new Set<StepKind>();
  /** Reframe steps the user only got through by shadowing a revealed model (with help). */
  private assisted = new Set<StepKind>();
  private session: Session;
  private now: () => string;
  /** Fed-evidence corpus + glossary enable the confidently-wrong (user) check. */
  private corpus = "";
  private glossary: ProjectGlossary | null = null;

  private continuity: string | null = null;

  constructor(
    private unit: SpeakingUnit,
    private plan: SessionPlan,
    private model: ModelClient,
    opts: { focus?: GroundedClaim[]; glossary?: ProjectGlossary; now?: () => string; continuity?: string | null } = {},
  ) {
    this.now = opts.now ?? (() => new Date().toISOString());
    this.continuity = opts.continuity ?? null;
    if (opts.focus) this.corpus = buildEvidenceCorpus(opts.focus);
    this.glossary = opts.glossary ?? null;
    this.steps = [];
    this.plan.materials.forEach((_, i) => {
      this.steps.push({ kind: "listen_shadow", claimIdx: i }, { kind: "own_words", claimIdx: i });
    });
    this.steps.push(
      { kind: "combine" },
      { kind: "reframe_pm" },
      { kind: "reframe_eng" },
      { kind: "adversarial" },
      { kind: "recap" },
    );
    this.session = {
      id: newId("ses"),
      project_id: plan.project_id,
      unit_id: unit.id,
      plan_id: plan.id,
      started_at: this.now(),
      state: "intro",
      pressure_level: "scaffold",
      turns: [],
      detected_gaps: [],
      recap: null,
    };
  }

  getSession(): Session {
    return this.session;
  }

  private firstWords(text: string, n: number): string {
    const w = text.trim().split(/\s+/).slice(0, n).join(" ").replace(/[.,;:]+$/, "");
    return w ? `${w}…` : "";
  }

  /** Glanceable state for the cockpit UI: legend phase, progress, ALWAYS-on scaffold. */
  view(): {
    state: string;
    phase: string;
    progress: { index: number; total: number };
    scaffold: { starter: string; keywords: string[]; original: string };
    frames: string[];
    audienceHint: string;
    source_refs: string[];
  } {
    const step = this.steps[Math.min(this.cursor, this.steps.length - 1)]!;
    // Legend (user-facing): Listen → Repeat → Say with help → Try naturally → Challenge → Recap.
    const phaseMap: Record<StepKind, string> = {
      listen_shadow: "Repeat",
      own_words: "Say with help",
      combine: "Explain",
      reframe_pm: "To a PM",
      reframe_eng: "To an engineer",
      adversarial: "Challenge",
      recap: "Recap",
    };
    const m = step.claimIdx != null ? this.mat(step.claimIdx) : undefined;
    // Scaffold so own-words / combine are NEVER a blank screen.
    let scaffold = { starter: "", keywords: [] as string[], original: "" };
    if (step.kind === "own_words" && m) {
      // "Say with help" is scaffolded by design: the exact line is the learning target.
      scaffold = { starter: this.firstWords(m.shadow_phrase, 3), keywords: m.vocabulary.slice(0, 3), original: m.shadow_phrase };
    } else if (step.kind === "combine") {
      // HARD step: give a PARTIAL scaffold (first clause + keywords) — NOT the full
      // copy-pasteable answer. Exposing the whole target_explanation here let the user
      // read it back verbatim and sidestep real production; the freeze repairs (give-up
      // / Help) catch a genuine stall instead.
      const kw = [...new Set(this.plan.materials.flatMap((x) => x.vocabulary))].slice(0, 4);
      scaffold = { starter: this.firstWords(this.plan.target_explanation || "This project is", 3), keywords: kw, original: "" };
    }
    // Reframe steps get an ALWAYS-ON audience lens (structure, never the
    // spoken_version) so the user is never staring at a bare "say it to a PM"
    // with no hook — the run showed they just re-recite combine otherwise.
    const audienceHint =
      step.kind === "reframe_pm" ? coach.audienceLens("pm") : step.kind === "reframe_eng" ? coach.audienceLens("eng") : "";
    return {
      state: this.session.state,
      phase: phaseMap[step.kind],
      progress: { index: Math.min(this.cursor, this.steps.length - 1), total: this.steps.length },
      scaffold,
      frames: this.awaitingRetry && m ? m.language_frames : [],
      audienceHint,
      source_refs: m?.source_refs ?? [],
    };
  }

  private mat(i: number): PracticeStepMaterial {
    return this.plan.materials[i]!;
  }
  /** The grounded model phrasing to SHADOW at a reframe step ("" if none available). */
  private reframeModel(step: Step): string {
    const reg = step.kind === "reframe_pm" ? "pm" : "engineer";
    return (this.unit.spoken_versions[reg] || this.unit.spoken_versions.natural || "").trim();
  }
  /** Reveal a reframe model to shadow: low-pressure, logged as assisted (with help). */
  private async reframeShadowReply(step: Step): Promise<EngineReply> {
    const model = this.reframeModel(step);
    if (!model) return this.advance(); // no model to reveal → graceful skip, not a dead-end
    this.awaitingSimplify = true; // accept the read-back, then move on
    this.assisted.add(step.kind);
    this.session.pressure_level = "scaffold";
    const utt = coach.reframeShadow(step.kind === "reframe_pm" ? "pm" : "eng", model);
    this.agent(utt);
    return { agent: [utt], done: false };
  }
  private cur(): Step {
    return this.steps[this.cursor]!;
  }
  private agent(text: string): void {
    this.session.turns.push({ role: "agent", modality: "text", raw_transcript: text, normalized_transcript: text, corrections: [], state: this.session.state });
  }
  private user(raw: string, normalized: string, modality: "voice" | "text", corrections: TranscriptCorrection[]): void {
    this.session.turns.push({ role: "user", modality, raw_transcript: raw, normalized_transcript: normalized, corrections, state: this.session.state });
  }

  /** Agent prompt(s) for a step (it then waits for the user). */
  private prompt(step: Step): string[] {
    switch (step.kind) {
      case "listen_shadow": {
        const m = this.mat(step.claimIdx!);
        this.session.pressure_level = "scaffold";
        // ONE clean prompt: reading the line aloud is the repeat (no double chunk).
        return [coach.listenChunk(m.shadow_phrase, step.claimIdx! + 1, this.plan.materials.length)];
      }
      case "own_words":
        this.session.pressure_level = "independent";
        return [coach.ownWordsClaim()];
      case "combine":
        this.session.pressure_level = "independent";
        return [coach.combine()];
      case "reframe_pm":
        this.session.pressure_level = "independent";
        return [coach.reframePM()];
      case "reframe_eng":
        this.session.pressure_level = "independent";
        return [coach.reframeEngineer()];
      case "adversarial": {
        this.session.pressure_level = "adversarial";
        const q = this.plan.materials.flatMap((m) => m.anticipated_adversarial)[0]?.question ?? "Why is this built the way it is?";
        return [coach.adversarial(q)];
      }
      case "recap":
        return [];
    }
  }

  async start(): Promise<EngineReply> {
    const intro = coach.open(this.unit);
    this.session.state = "intro";
    this.agent(intro);
    // M3.1: a one-line "Jarvis remembers you" continuity hook, grounded in this topic's
    // history (e.g. "last time the engineer version was the tricky part"). Spoken + shown.
    const lead: string[] = [intro];
    if (this.continuity) { this.agent(this.continuity); lead.push(this.continuity); }
    const first = this.steps[0]!;
    this.session.state = first.kind;
    const p = this.prompt(first);
    p.forEach((u) => this.agent(u));
    return { agent: [...lead, ...p], done: false };
  }

  private async advance(): Promise<EngineReply> {
    this.cursor++;
    // If the user has struggled repeatedly, STOP pushing pressure. Drop the adversarial
    // TEST entirely; but DON'T silently skip the reframes — present them as a low-pressure
    // shadow (read one way) so the user still practices the phrasing instead of a void.
    const eased = this.struggleCount >= STRUGGLE_PAUSE;
    if (eased) {
      while (this.cur() && this.cur().kind === "adversarial") this.cursor++;
    }
    const step = this.cur();
    this.session.state = step.kind;
    if (step.kind === "recap") return this.doRecap(eased);
    if (eased && (step.kind === "reframe_pm" || step.kind === "reframe_eng")) {
      return this.reframeShadowReply(step); // shadow mode (or graceful skip if no model)
    }
    const p = this.prompt(step);
    p.forEach((u) => this.agent(u));
    return { agent: p, done: false };
  }

  /** Consume the user's answer to the current prompt and produce the next agent turn. */
  async respond(
    raw: string,
    opts: { normalized?: string; modality?: "voice" | "text"; corrections?: TranscriptCorrection[]; selfFlag?: boolean } = {},
  ): Promise<EngineReply> {
    const step = this.cur();
    // Agent reasoning/diagnosis uses the NORMALIZED transcript; raw kept for attribution.
    const normalized = opts.normalized ?? raw;

    // EXPLICIT VERBAL GIVE-UP == pressing "Help me say this" (the freeze this product
    // exists to catch). The user said out loud they're stuck — NEVER accept it as a
    // valid answer. Promote to selfFlag so it stalls at every producing step (incl.
    // reframe/adversarial) and bypasses the cut-off guard below.
    const giveUp = !opts.selfFlag && detectGiveUp(normalized);
    const selfFlag = !!opts.selfFlag || giveUp;

    // CUT-OFF GUARD: an empty / one-word / cut-off turn must NOT advance the lesson,
    // NOT be classified as a stall, and NOT be written to detected_gaps. (Help and an
    // explicit give-up are selfFlag and bypass this.) Stay on the same step, reprompt.
    const words = normalized.trim().split(/\s+/).filter(Boolean);
    if (!selfFlag && words.length < 2) {
      return { agent: [coach.cutOff()], done: false };
    }

    this.user(raw, normalized, opts.modality ?? "text", opts.corrections ?? []);

    // Producing checkpoints — the steps where the user must actually attempt. Reframes
    // are checkpoints too: a freeze at "say it to an engineer" must trigger a repair,
    // not be silently accepted (the prior bug that marched straight to a fake recap).
    const checkpoint =
      step.kind === "own_words" ||
      step.kind === "combine" ||
      step.kind === "reframe_pm" ||
      step.kind === "reframe_eng" ||
      step.kind === "adversarial";
    if (!checkpoint) return this.advance(); // listen_shadow: reading aloud — accept and move on

    // After a simplify (easy repeat), accept whatever they say and move on — never trap them.
    if (this.awaitingSimplify) {
      this.awaitingSimplify = false;
      return this.advance();
    }

    if (this.awaitingRetry) {
      this.awaitingRetry = false;
      // Still stuck after a repair? Don't keep pushing.
      const stillStuck = selfFlag || detectStall(normalized).stalled;
      if (stillStuck) {
        this.struggleCount++;
        // own_words / combine: drop to an easy repeat (a line to read back), then move on.
        if (step.kind === "own_words" || step.kind === "combine") {
          this.awaitingSimplify = true;
          const chunk = step.kind === "own_words" ? this.mat(step.claimIdx!).shadow_phrase : this.firstWords(this.plan.target_explanation || "This project is what I work on", 10);
          const utt = coach.simplifyRepeat(chunk);
          this.agent(utt);
          return { agent: [utt], done: false };
        }
        // reframe: don't dead-end — reveal one grounded model to SHADOW (low-pressure),
        // logged as assisted (with help), then move on. Honesty preserved in the recap.
        if (step.kind === "reframe_pm" || step.kind === "reframe_eng") {
          return this.reframeShadowReply(step);
        }
        // adversarial (the test): never supply content. Skip explicitly + kindly, and
        // surface the skip line ALONGSIDE the recap (don't let advance() swallow it).
        if (step.kind === "adversarial") {
          const utt = coach.adversarialSkip();
          this.agent(utt);
          const reply = await this.advance();
          return { ...reply, agent: [utt, ...reply.agent] };
        }
        return this.advance();
      }
      // A real retry after the matching repair — count it as a completed attempt.
      this.completed.add(step.kind);
      return this.advance();
    }

    // WRONG-FACT check (curated infra terms only — gentle and RARE; not general
    // semantic disagreement, which is M2). Runs before stall detection.
    if (this.glossary && this.corpus) {
      const wrong = ungroundedInfraTerms(normalized, this.corpus, this.glossary);
      if (wrong.length) {
        this.awaitingRetry = true;
        this.struggleCount++;
        this.session.detected_gaps.push({ text: normalized, type: "comprehension", turn_idx: this.session.turns.length - 1 });
        // State the ACTUAL fact for the specific wrong term; fall back to the concept.
        const fallback = step.kind === "own_words" ? this.mat(step.claimIdx!).concept_explanation : this.unit.spoken_versions.engineer;
        const correctFacts = correctionFactFor(wrong, this.corpus) ?? fallback;
        // HEDGED guess → gentle teach (honest uncertainty is a feature). CONFIDENT
        // assertion → firmer correction. Never punish a hedge.
        const utt = isHedged(normalized)
          ? coach.gentleFactTeach(wrong, correctFacts)
          : coach.factualCorrection(wrong, correctFacts);
        this.agent(utt);
        return { agent: [utt], done: false };
      }
    }

    const { stalled } = detectStall(normalized, selfFlag);
    if (!stalled) {
      // A genuine, substantive attempt for this producing step.
      this.completed.add(step.kind);
      return this.advance();
    }

    // ----- stall repair ----- (never surface internal reason labels to the user)
    this.awaitingRetry = true;
    this.struggleCount++;
    if (step.kind === "adversarial") {
      // Soften framing, NEVER supply content (brief §8 step 6): structure-only.
      this.session.detected_gaps.push({ text: normalized, type: "structure", turn_idx: this.session.turns.length - 1 });
      const utt = coach.adversarialStallStructure();
      this.agent(utt);
      return { agent: [utt], done: false };
    }

    if (step.kind === "reframe_pm" || step.kind === "reframe_eng") {
      // Reframe stall/help: hand back the AUDIENCE LENS (structure), never the
      // spoken_version — switching listeners is a structure problem, not a missing-
      // word one, so don't classify or surface claim-0's language frames here.
      this.session.detected_gaps.push({ text: normalized, type: "structure", turn_idx: this.session.turns.length - 1 });
      const utt = coach.reframeHelp(step.kind === "reframe_pm" ? "pm" : "eng");
      this.agent(utt);
      return { agent: [utt], done: false };
    }

    const material = step.kind === "own_words" ? this.mat(step.claimIdx!) : this.mat(0);
    const conceptHint = material.concept_explanation;
    const { type } = await classifyStall(this.model, conceptHint, normalized);
    this.session.detected_gaps.push({ text: normalized, type, turn_idx: this.session.turns.length - 1 });
    const utts = this.repair(type, step, material);
    utts.forEach((u) => this.agent(u));
    return { agent: utts, done: false };
  }

  private repair(type: StallType, step: Step, material: PracticeStepMaterial): string[] {
    if (type === "language") {
      const frames =
        step.kind === "combine" ? this.plan.materials.flatMap((m) => m.language_frames) : material.language_frames;
      return [coach.languageFrame(frames), coach.retryAfterRepair("language")];
    }
    if (type === "structure") {
      const frame = step.kind === "combine" ? "What it is → how it's organized → what it runs on" : material.frame;
      return [coach.structureFrame(frame), coach.retryAfterRepair("structure")];
    }
    // comprehension → CONCEPT-FIRST teach (source is expandable evidence, not the lead).
    return [coach.comprehension(material), coach.retryAfterRepair("comprehension")];
  }

  /** English list join with a chosen conjunction: "A" / "A or B" / "A, B, or C". */
  private joinList(items: string[], conj: "or" | "and"): string {
    if (items.length <= 1) return items[0] ?? "";
    if (items.length === 2) return `${items[0]} ${conj} ${items[1]}`;
    return `${items.slice(0, -1).join(", ")}, ${conj} ${items[items.length - 1]}`;
  }
  private orList(items: string[]): string {
    return this.joinList(items, "or");
  }

  private async doRecap(eased = false): Promise<EngineReply> {
    // HONEST recap: only count SUBSTANTIVE attempts the user actually produced
    // (real own-words/combine/reframe/adversarial answers, ≥4 words) — never
    // cut-offs, help presses, EXPLICIT GIVE-UPS, or hallucinated/failed captures.
    const PRODUCING = new Set(["own_words", "combine", "reframe_pm", "reframe_eng", "adversarial"]);
    // "Your best take" must be something the user actually PRODUCED, not a model they
    // READ. Exclude turns on assisted steps (graduated reframe escape reveals the
    // engineer/PM model to shadow): counting that read-back as "your best" both
    // misattributes it AND tends to surface the longest, most STT-garbled line.
    const attempts = this.session.turns
      .filter((t) => t.role === "user" && PRODUCING.has(t.state) && !this.assisted.has(t.state as StepKind))
      .map((t) => t.normalized_transcript.trim())
      .filter((t) => t.split(/\s+/).filter(Boolean).length >= 4 && !detectGiveUp(t));
    const bestAttempt = attempts.slice().sort((a, b) => b.split(/\s+/).length - a.split(/\s+/).length)[0] ?? "";

    // Three honest buckets: completed (said unassisted) / assisted (practiced by
    // shadowing a model) / neither (never reached). The recap distinguishes all three —
    // it never counts a shadowed reframe as independent mastery, nor as "didn't reach".
    const completedLabels = MILESTONES.filter((m) => this.completed.has(m.kind)).map((m) => m.label);
    const assistedLabels = MILESTONES.filter((m) => this.assisted.has(m.kind) && !this.completed.has(m.kind)).map((m) => m.label);
    const notCompleted = MILESTONES.filter((m) => !this.completed.has(m.kind) && !this.assisted.has(m.kind)).map((m) => m.label);

    let recap: SessionRecap;
    let lines: string[];

    if (attempts.length === 0) {
      // No real run — say so honestly. Do NOT manufacture "practiced X" / better phrasings.
      recap = {
        session_id: this.session.id,
        practiced: "We didn't get a clear run today.",
        better_expressions: [],
        gap_to_revisit: "Let's check your mic and pick this up next time.",
        best_attempt: "",
        no_clear_run: true,
        not_completed: notCompleted,
        assisted: assistedLabels,
        completed: completedLabels,
      };
      lines = [
        "We didn't get a clear run today — that's okay, it happens.",
        "  • Check your microphone input, and we'll pick this up next time.",
      ];
    } else {
      const gaps = this.session.detected_gaps;
      const system =
        "Write a short session recap. Return: practiced (one line on what we worked on), " +
        "better_expressions (2-3 items; each is a PAIR { said, better } where `said` is a " +
        "SHORT phrase the speaker actually said, quoted/lightly trimmed from their attempts " +
        "below, and `better` is that same idea said more clearly — keep their meaning, " +
        "sharpen the words; do NOT invent content they didn't say), and gap_to_revisit (the " +
        "one comprehension gap worth revisiting). Ground only in the speaker's real attempts " +
        "below; invent no technical facts. When you QUOTE the speaker, clean up obvious " +
        "speech-to-text noise (stray characters, tabs, duplicated or garbled words like " +
        "'optop') and use normal spelling — without changing what they meant.";
      const user =
        `TOPIC GOAL: ${this.unit.learning_goal}\n\n` +
        `THE SPEAKER'S ACTUAL ATTEMPTS:\n${attempts.map((t) => `- ${t}`).join("\n")}\n\n` +
        `DETECTED STALLS: ${gaps.map((g) => g.type).join(", ") || "none"}`;
      try {
        const out = await this.model.extract("coach", { system, user, schema: RecapSchema, label: "session_recap", maxTokens: 1500 });
        recap = { session_id: this.session.id, practiced: out.practiced, better_expressions: out.better_expressions, gap_to_revisit: out.gap_to_revisit, best_attempt: bestAttempt, no_clear_run: false, not_completed: notCompleted, assisted: assistedLabels, completed: completedLabels };
      } catch {
        recap = { session_id: this.session.id, practiced: this.unit.learning_goal, better_expressions: [], gap_to_revisit: this.session.detected_gaps.find((g) => g.type === "comprehension")?.text ?? "—", best_attempt: bestAttempt, no_clear_run: false, not_completed: notCompleted, assisted: assistedLabels, completed: completedLabels };
      }
      lines = [
        eased ? "We kept it simple today — that's exactly right when something's new. Here's your recap:" : "Here's your recap:",
        `  • Your best take: “${recap.best_attempt}”`,
        `  • Practiced: ${recap.practiced}`,
        `  • Better ways to say it:` + recap.better_expressions.map((e) => `\n      – you said “${e.said}” → ${e.better}`).join(""),
        `  • One gap to revisit: ${recap.gap_to_revisit}`,
      ];
      // HONEST middle ground: a reframe you only got through by reading a model is
      // "practiced with help", NOT independent mastery — say so, and invite the unassisted try.
      if (assistedLabels.length) {
        lines.push(`  • Practiced with a model: ${this.joinList(assistedLabels, "and")} — try saying ${assistedLabels.length > 1 ? "those" : "that one"} unassisted next time.`);
      }
      // HONEST: never claim the whole arc was done if it wasn't. Name what we didn't
      // get to (the engineer version / the tough question) and carry it forward.
      if (notCompleted.length) {
        lines.push(`  • We didn't get to ${this.orList(notCompleted)} yet — let's pick those up next time.`);
      }
    }
    this.session.recap = recap;
    this.session.state = "done";
    lines.forEach((l) => this.agent(l));
    return { agent: lines, done: true };
  }
}
