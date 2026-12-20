// docs/gohan/61 §3 step 3 (brief 61-ink-step3-brief §3): the two clickable examples on the conversation home page.
// A turn sent by clicking one is logged as usual, with `example: "<id>"` on the author's line AND on every line Gohan
// writes for that turn. Such a turn is not the author's own words: the nightly, 1c (earlier today), the daily-page search
// check and the first-time 「说第一句话」 leave it out. The page (src/web/assistant.js, plain JS) repeats the two sentences;
// tests/inkExamples.test.ts keeps both copies the same.
// Readers only look at whether the field is there (isExampleLine) — never at today's wording — so a line marked under an
// older wording still counts as an example. Readers that judge 「只这一次」 (onceReplies.ts judgeLog) must skip examples
// AFTER judgeLog, never while reading the log: an example reply that read a project still hides what follows it.

/** What is sent and compared — the label (「随口聊聊：」「交代一件事：」) is only shown (coordinator D1). */
export const EXAMPLES = { chat: "今天还好，没再加需求", task: "帮我查周末的展览" } as const;
export type ExampleId = keyof typeof EXAMPLES;

/** The marker the server writes: only a known id whose sentence is exactly the text sent (trimmed). Anything else —
 * unknown id, other words, not a string — is ignored and the turn is logged as the author's own (coordinator D2). */
export function exampleFor(id: unknown, text: string): ExampleId | undefined {
  if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(EXAMPLES, id)) return undefined;
  return EXAMPLES[id as ExampleId] === String(text ?? "").trim() ? (id as ExampleId) : undefined;
}

/** A conversation-log line written for an example turn (author line or reply). Old lines have no field: false. */
export const isExampleLine = (e: unknown): boolean => {
  const x = (e as { example?: unknown } | null | undefined)?.example;
  return typeof x === "string" && x !== "";
};
