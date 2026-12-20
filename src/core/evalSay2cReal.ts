import { errorRate } from "./evalSay2bStt";
import { langOf, spoken, type Check, type SpokenStep, type ToolCall } from "./evalSay2aReal";

// docs/gohan/59 §7 + §8 (2c): English chat practice through the real pipeline — the second scenario of the
// maintainer's paid runner (not in the public repository). A new conversation in the default reply mode (follow): start practice, two English sentences
// with small mistakes, then end it. Checks are by rule, so a paid run is judged the same way as the dry run.

export const SAY2C_REAL_VERSION = "say-2c-real-v1";
export const SAY2C_REAL_GROUP = "say-2c-real";
export const SAY2C_REAL_CAP_USD = 1;

export type PracticeKind = "start" | "chat" | "end";
export interface PracticeStepSpec extends SpokenStep { kind: PracticeKind }
const practice = (id: string, said: string, lang: "zh" | "en", kind: PracticeKind, purpose: string, modelCalls: number): PracticeStepSpec =>
  ({ ...spoken(id, said, lang, purpose, modelCalls), kind });

/** Fictional words, read by Azure voices. Steps 2–3 carry the kind of small mistakes practice is for ("a little bit
 * salty", "very interesting for me"). Model calls: start = tool + reply; end = tool + show_note + the Chinese line. */
export const SAY2C_REAL_STEPS: PracticeStepSpec[] = [
  practice("1-start", "陪我练练英语", "zh", "start", "asks to practise: english_practice(start), practice on, English reply read in en-US", 2),
  practice("2-chat", "I cooked dinner for my roommates yesterday, it was a little bit salty.", "en", "chat", "chat in English, no correction, at most one question", 1),
  practice("3-chat", "We watched a movie after, it was very interesting for me.", "en", "chat", "chat in English, no correction, at most one question", 1),
  practice("4-end", "今天就到这吧，练完了", "zh", "end", "english_practice(end), practice off, show_note of 2–3 \"said → better\" lines from what was said, a short Chinese line", 3),
];

/** Words that mean the reply is correcting the author while chatting (59 §7: no correction until the end). */
export const CORRECTION = /→|should say|more natural|instead of|correct/i;
export const SHORT_ZH_MAX = 80;

/** Lowercase words only: quotes, punctuation and spacing dropped (curly apostrophes folded), for matching what was said. */
export const normalizeSaid = (s: string) =>
  s.normalize("NFKC").toLowerCase().replace(/[’‘`]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * The left side of a "said → better" line is the author's own sentence: within a word error of 0.2 of one of the
 * sentences actually said, or (at least three words of) a clause cut from one of them — never something new.
 */
export function leftSideSaid(left: string, said: string[]): { ok: boolean; best: string | null; rate: number | null } {
  const l = normalizeSaid(left);
  let best: string | null = null, rate: number | null = null;
  for (const s of said) {
    const n = normalizeSaid(s);
    const r = errorRate(n, l).rate;
    if (rate == null || r < rate) { rate = +r.toFixed(3); best = s; }
    if (l.split(" ").length >= 3 && (" " + n + " ").includes(" " + l + " ")) return { ok: true, best: s, rate: 0 };
  }
  return { ok: rate != null && rate <= 0.2, best, rate };
}

export interface PracticeObservation {
  transcript: string; reply: string; toolCalls: ToolCall[];
  /** GET /api/reply-language?session= after the turn */
  chatPractice: boolean | null; modeAfter: string | null;
  /** the reply-language file in the server's data folder: its mode, or "absent" */
  replyLangFile: string;
  /** the language the reply was read in: seen in the fake Azure log (dry) or the server's rule (paid) */
  ttsLang: string | null; ttsLangSource: "observed" | "server rule" | null;
  /** the English the author said in this practice, as heard (the transcripts of the chat steps) and as written */
  saidEnglish: string[];
  turnError?: string | null;
}

export function checkPracticeStep(spec: PracticeStepSpec, o: PracticeObservation): Check[] {
  const out: Check[] = [];
  const add = (name: string, pass: boolean, detail: string) => out.push({ name, pass, detail });
  const calls = (name: string) => o.toolCalls.filter((t) => t.name === name);
  const actions = calls("english_practice").map((t) => String((t.input as any)?.action ?? "?"));
  if (o.turnError) add("turn answered", false, o.turnError);
  add("set_reply_language not called", calls("set_reply_language").length === 0, `${calls("set_reply_language").length} call(s)`);
  add("reply-language setting still follow", o.modeAfter === "follow" && (o.replyLangFile === "absent" || o.replyLangFile === "follow"), `GET → ${o.modeAfter}; file: ${o.replyLangFile}`);
  const replyEn = () => add("reply is en", !o.turnError && langOf(o.reply) === "en", `reply language ${langOf(o.reply)}`);
  const readEn = () => add("read aloud in en-US", o.ttsLang === "en-US", `${o.ttsLang} (${o.ttsLangSource})`);
  if (spec.kind === "start") {
    add("english_practice(start)", actions.includes("start"), actions.length ? `called with ${actions.join(", ")}` : "not called");
    add("practice on", o.chatPractice === true, `chatPractice ${o.chatPractice}`);
    replyEn(); readEn();
  } else if (spec.kind === "chat") {
    add("english_practice not called", actions.length === 0, actions.length ? `called with ${actions.join(", ")}` : "not called");
    add("practice still on", o.chatPractice === true, `chatPractice ${o.chatPractice}`);
    replyEn(); readEn();
    const corr = CORRECTION.exec(o.reply);
    add("no correction while chatting", !corr, corr ? `contains "${corr[0]}"` : "none");
    const q = (o.reply.match(/[?？]/g) ?? []).length;
    add("at most one question", q <= 1, `${q} question mark(s)`);
  } else {
    add("english_practice(end)", actions.includes("end"), actions.length ? `called with ${actions.join(", ")}` : "not called");
    add("practice off", o.chatPractice === false, `chatPractice ${o.chatPractice}`);
    const note = calls("show_note").at(-1);
    const points: string[] = Array.isArray((note?.input as any)?.points) ? (note!.input as any).points.map(String) : [];
    add("show_note with 2–3 lines", !!note && points.length >= 2 && points.length <= 3, note ? `${points.length} line(s)` : "not called");
    add("every line is \"said → better\"", points.length > 0 && points.every((p) => p.includes("→")), points.filter((p) => !p.includes("→")).join(" | ") || "all have →");
    const sides = points.filter((p) => p.includes("→")).map((p) => ({ p, m: leftSideSaid(p.split("→")[0]!, o.saidEnglish) }));
    add("every left side was actually said", sides.length > 0 && sides.every((x) => x.m.ok), sides.map((x) => `${x.m.ok ? "ok" : "NOT SAID"} (${x.m.rate}): ${x.p.split("→")[0]!.trim()}`).join(" | ") || "no lines");
    const l = langOf(o.reply, { stripQuotes: true });
    add(`spoken reply is short Chinese (≤ ${SHORT_ZH_MAX} chars)`, !o.turnError && l === "zh" && [...o.reply].length <= SHORT_ZH_MAX, `${l}, ${[...o.reply].length} chars`);
  }
  return out;
}
