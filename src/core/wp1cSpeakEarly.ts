import { isFalseDoneClaim, sentences } from "./claimGuard";
import { hasZeroWidth, holdsQuote, quoteSafeEarly } from "./quoteCheck";

// Speak-while-writing, step 1 (docs/gohan/15 §2, §6): which text of a turn's FIRST model call may be read aloud while
// the model is still writing. Pure: fed the streamed text, it releases whole sentences, split exactly as `sentences()`
// splits the final text, so everything released is a prefix of what the turn finally wrote.
//  - A sentence counts as written only once something follows it: the last one waits for end_turn (rule 3).
//  - At tool_use the unfinished last sentence is dropped, as today (a lone 「我查一下。」 is never read).
//  - A sentence `isFalseDoneClaim` holds is never released, and nothing after it this turn (rule 4).
//  - 61 step 6 (prereview-security S1-3): neither is a sentence that opens a quote or carries a quote marker, nor anything
//    after it this turn — the quote check (quoteCheck.ts) may still change it; the rest is said from the checked text.
//    Except (docs/gohan/63-wp1c-quote-early-brief.md) a quote that check can never change: quoteSafeEarly, a word like
//    “人工智能”. From the first such sentence on, one with a zero-width character in it or right after it is held: the
//    check takes those out, and what was read must stay a prefix of the checked text.
// The caller decides whether to use it at all (never on a `live` turn, rule 2; only the first call, rule 1).
export class SentenceRelease {
  private text = "";
  private count = 0; // sentences() elements released so far
  private blocked = false;
  private done = false;
  private quoted = false; // a sentence with a quote has been released
  /** Everything released so far, concatenated (a prefix of the call's text). */
  released = "";

  /** New streamed text → the sentences that may be read now (possibly none). */
  push(delta: string): string[] {
    if (this.done || !delta) return [];
    this.text += delta;
    return this.take(sentences(this.text).slice(0, -1));
  }

  /** The call finished. end_turn releases the last sentence too; anything else (tool_use, refusal, max_tokens) releases nothing more. */
  end(stopReason: string | null | undefined): string[] {
    if (this.done) return [];
    const out = stopReason === "end_turn" ? this.take(sentences(this.text)) : [];
    this.done = true;
    return out;
  }

  /** Whether rule 4 (or a quote, 61 step 6) stopped early reading this turn. */
  get held() { return this.blocked; }

  /** no quote, or one the quote check cannot change (see the top) */
  private quoteFree(s: string): boolean {
    const quote = holdsQuote(s);
    if (!quote && !this.quoted) return true;
    const at = this.released.length + s.length;
    if (hasZeroWidth(s) || hasZeroWidth(this.text.slice(at, at + 1)) || (quote && !quoteSafeEarly(s))) return false;
    this.quoted = true;
    return true;
  }

  private take(complete: string[]): string[] {
    const out: string[] = [];
    while (!this.blocked && this.count < complete.length) {
      const s = complete[this.count]!;
      if (isFalseDoneClaim(s) || !this.quoteFree(s)) { this.blocked = true; break; }
      this.count++;
      this.released += s;
      if (s.trim()) out.push(s);
    }
    return out;
  }
}

/**
 * What the page still has to say once the turn is final. Released text came from the first call; if that call was also
 * the last (no tool), the rest is its text after the released prefix. Otherwise the reply came from a later call and is
 * said in full. A refusal after early reading replaces the reply and voids what was said (15 §8 item 5).
 */
export function restAfterEarly(o: { released: string; firstCallText: string; firstCallFinal: boolean; reply: string; refused?: boolean }): { rest: string; voided?: true; mismatch?: true } {
  if (o.refused) return { rest: o.reply, voided: true };
  if (!o.firstCallFinal) return { rest: o.reply };
  // Should never happen (the released text is a prefix by construction). If it does, nothing is cut: the whole reply is
  // said after what was already read, and the log says so.
  if (!o.firstCallText.startsWith(o.released)) return { rest: o.reply, mismatch: true };
  return { rest: o.firstCallText.slice(o.released.length).trim() };
}
