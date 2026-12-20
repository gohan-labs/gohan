import { z } from "zod/v4";
import type { ModelClient } from "./modelClient";
import type { StallType } from "./types";

// Stall detection (v1, approximate per §11) + classification. Detection is cheap
// heuristics + self-flag; classification is a small reactive LLM call that picks a
// branch but NEVER explains the concept (that's the repair's job).

const MARKERS =
  /\b((?:don'?t|do not) (?:really |actually )?know|not sure|no idea|i'?m stuck|i am stuck|stuck|can'?t remember|(?:don'?t|do not) remember|forget|the thing|some kind of|whatever it'?s called|i guess|um+|uh+|err+)\b/i;

// Hedge markers — honest uncertainty. A HEDGED wrong assertion is a gap to teach
// gently, NOT a confident-wrong correction. Calibrated uncertainty is a feature.
const HEDGE = /\b(i think|i believe|i guess|maybe|might|probably|possibly|not (?:totally |entirely |100% )?sure|i'?m not certain|could be|kind of|sort of|if i remember|don'?t quote me)\b/i;

export function isHedged(text: string): boolean {
  return HEDGE.test(text);
}

// EXPLICIT VERBAL GIVE-UP. The single most important signal in the product: when
// the user FREEZES and says so out loud ("I don't know how to say that", "it's hard
// for me", "I can't", "no idea"), that is the moment this whole tool exists for. A
// spoken give-up must act EXACTLY like pressing "Help me say this" — treated as a
// stall regardless of step, never accepted as a valid answer, never advanced past.
// Kept deliberately broad (covers the freeze phrasings) but anchored to give-up
// intent so it doesn't fire on a confident answer that merely contains "hard".
const GIVE_UP =
  /\b(i (?:really |honestly |just )?(?:don'?t|do not) know(?: how| what)?|i dunno|dunno|(?:i have )?no idea|i can'?t(?: (?:say|do|explain|express|think|put))?(?: (?:it|that|this))?|i cannot(?: (?:say|do|explain|express))?|i give up|i'?m stuck|i am stuck|(?:it'?s|it is|this is|that'?s|thats) (?:so |too |really |kind of |kinda )?hard(?: for me)?|too hard(?: for me)?|hard for me|i don'?t know how to (?:say|explain|put|describe)|i don'?t know what to say|i'?m not able to)\b/i;

/**
 * True when the user has explicitly given up / frozen. This is treated as a STALL
 * (== pressing "Help me say this"), not a valid answer — at EVERY producing step,
 * including the reframe and adversarial steps where freezing matters most.
 */
export function detectGiveUp(text: string): boolean {
  return GIVE_UP.test(text);
}

export function detectStall(text: string, selfFlag = false): { stalled: boolean; reason: string } {
  if (selfFlag) return { stalled: true, reason: "self-flagged (I'm stuck)" };
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < 5) return { stalled: true, reason: "very short / trailed off" };
  if (MARKERS.test(t)) return { stalled: true, reason: "uncertainty or filler markers" };
  return { stalled: false, reason: "" };
}

const ClassSchema = z.object({
  type: z.enum(["language", "comprehension", "structure"]),
  probe: z.string(),
});

/**
 * Classify the stall into language / comprehension / structure. Returns a type and
 * an optional one-line disambiguating question. Does NOT teach or supply content.
 */
export async function classifyStall(
  model: ModelClient,
  conceptHint: string,
  attempt: string,
): Promise<{ type: StallType; probe: string }> {
  const system =
    "A speaker is struggling to explain a concept out loud. Classify the difficulty as " +
    "EXACTLY one of:\n" +
    "- language: they understand the idea but lack the English words/phrasing.\n" +
    "- comprehension: they don't actually understand the concept/system well enough.\n" +
    "- structure: they understand it but can't organize the explanation.\n" +
    "Do NOT explain the concept or supply any answer content. Return the type, and an " +
    "optional short disambiguating question (probe) only if genuinely needed, else \"\".";
  const user = `CONCEPT THEY'RE TRYING TO EXPLAIN:\n${conceptHint}\n\nTHEIR ATTEMPT:\n"${attempt}"`;
  return model.extract("coach", { system, user, schema: ClassSchema, label: "stall_classify", maxTokens: 500 });
}
