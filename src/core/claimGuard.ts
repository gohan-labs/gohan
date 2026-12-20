// PLAN_DEMO_FIXES Fix 2 (+ review §8 #4 #5) — before the author merges, the assistant must not say the change is
// done. Per SENTENCE, only in turns where an unmerged change task is in play (its result reached the model this turn
// or the previous one, or it was dispatched this turn). A sentence that claims completion — and is about OUR change,
// not a third party ("对方已更新了面试时间", "你已经提交了申请") nor a copy/merge-aware sentence — is replaced by one
// fixed true sentence. The guard can only weaken a claim, never create one.

export const READY_LINE = "改动已在副本里准备好，差异在屏幕上，你看过再决定合不合并。";
/** The turn the change was only DISPATCHED: nothing exists yet (overall acceptance: READY_LINE there was false too). */
export const DISPATCH_LINE = "已经交给 Claude Code 了，确认卡片在屏幕上，你点确认它才会开始改。";

/** Completion verbs (zh), allowing a short gap after 已/已经 for 「已在 Tailspin 那一行记上」. */
const ZH_DONE = /已(?:经)?[^。！？!?\n]{0,30}?(?:提交|改好|改完|改了|更新|记上|记好|记下|记了|保存|存好|合并|写进|写入|写好|加上|加好|加了|添加|标成|标为|标好|完成|搞定|处理好|弄好|修改好|修改了|生效)/;
const ZH_DONE2 = /(?:改|记|加|写|更新|标|弄|处理|修改)好了|搞定了|改完了/;
const EN_DONE = /\b(?:I(?:'ve| have)?|we(?:'ve| have)?)\s+(?:just\s+|now\s+|already\s+)?(?:committed|updated|changed|saved|added|recorded|marked|noted|merged|written|wrote|edited|made the change|applied)\b|\b(?:it|that|the (?:row|note|change|file|tracker|entry))(?:'s| is| has been| was)\s+(?:now\s+)?(?:been\s+)?(?:updated|changed|saved|added|recorded|marked|done|merged|committed|in)\b|^(?:done|all done|all set)[.!]?$/i;
/** The sentence already knows the change waits for the author, or it is about dispatching / the copy. */
const AWARE = /副本|等你|还没(?:有)?合并|未合并|没有合并|合并前|你(?:点|确认|同意|看过)[^。！？!?]{0,12}(?:才|之后|以后|再)|才(?:会)?生效|请\s*Claude|让\s*Claude|派给|交给|copy|not (?:yet )?merged|until you|once you|before you|when you|waiting|asked Claude/i;
/** Someone else did it (mail, the tracker's content, the author themself). */
const THIRD = /对方|他们|她们|公司|HR|招聘|面试官|猎头|recruiter|they(?:'ve| have)|the company|你(?:已|已经|之前|上次)|you(?:'ve| have) (?:already )?(?:applied|submitted|sent)/i;

/** A job event (「已完成笔试」) — not our change, unless the sentence names the record it went into. */
const EVENT = /笔试|面试|申请|问卷|投递|测评|作业|offer|interview|application|assessment/i;
const RECORD = /备注|那一行|这一行|表格|表里|job_tracker|\.csv|改动|文件|记录|tracker|row|note|看板/i;

export function isFalseDoneClaim(sentence: string): boolean {
  const s = sentence.trim();
  if (!s || AWARE.test(s) || THIRD.test(s)) return false;
  if (EVENT.test(s) && !RECORD.test(s)) return false;
  return ZH_DONE.test(s) || ZH_DONE2.test(s) || EN_DONE.test(s);
}

/** Sentences end at 。！？!? or a period followed by space / end (so job_tracker.csv stays whole). */
export function sentences(text: string): string[] {
  return text.match(/[^。！？!?\n]*?(?:[。！？!?]+|\.(?=\s|$)|\n|$)/g)?.filter((x) => x !== "") ?? [text];
}

// Speak-while-writing, step 0 (docs/gohan/15 §6): counts of what the design WOULD do. Nothing is spoken differently yet.
/** A sentence only counts as written once something follows it, so the last element is never complete. */
export function firstSentenceWritten(textSoFar: string): boolean {
  return sentences(textSoFar).slice(0, -1).some((s) => s.trim() !== "");
}
/** For a turn's first model call: sentences written before a tool, and the done-claims the design would hold back. */
export function earlyReadStats(text: string, stopReason: string | null | undefined): { preToolSentences?: number; falseClaimsHeld: number } {
  const all = sentences(text).filter((s) => s.trim() !== "");
  const toolCall = stopReason === "tool_use";
  const speakable = toolCall ? all.slice(0, -1) : all; // a lone sentence before a tool is dropped, as it is today
  return { ...(toolCall ? { preToolSentences: all.length } : {}), falseClaimsHeld: speakable.filter(isFalseDoneClaim).length };
}

export function guardClaims(text: string, line = READY_LINE): { text: string; replaced: string[] } {
  const replaced: string[] = [];
  let used = false;
  const out = sentences(text).map((s) => {
    if (!isFalseDoneClaim(s)) return s;
    replaced.push(s.trim());
    const lead = s.match(/^\s*/)![0], tail = s.endsWith("\n") ? "\n" : "";
    if (used) return tail; // one fixed sentence is enough
    used = true;
    return lead + line + tail;
  });
  return { text: replaced.length ? out.join("").replace(/[ \t]+\n/g, "\n").trim() : text, replaced };
}
