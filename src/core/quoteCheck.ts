import { sentences } from "./claimGuard";
import { GENERATED_AUTHOR_PREFIXES } from "./traces";
import { EXAMPLES } from "./examples";

// docs/gohan/61 §3 step 6 (6b), 61-ink-step6-brief §3 「引句核对（B2）」 and §6 (B4, after the post-review), prereview-security
// S1-1 / S1-2 / S1-3: words the reply puts in quotes as the author's own are checked against the quotes quote_own_words
// approved IN THIS TURN, before anything is shown, logged or spoken. Pure string work, one pass (what is put in is never
// scanned again). Zero-width characters are taken out first (你​说 is 你说).
// Each quoted stretch (「…」 『…』 “…” ‘…’ "…" '…' ＂…＂ ｢…｣ 〝…〞) is judged on its own:
//   a  followed by a marker of an approved quote of this turn (「…」⟦q1⟧) → its inside becomes that approved quote (kept as
//      is when it already is one whole clause, or a run of whole clauses, of it); counts as used;
//   b  no valid marker, but the inside is one approved quote of this turn (whole, or whole clauses of it) → kept; used;
//   c  the inside is 2+ characters running on in something the author said in this conversation (not a sentence the page
//      wrote for her, not a home-page example) → kept; not counted — unless the same clause names a past day (你那天说);
//   d  otherwise, when it carries a marker that is not valid now (made up, from an earlier turn), or the clause before it
//      says it is the author's (B4: 你|您 + at most 8 characters that are not punctuation or quotes + 说 / 讲 / 提到 / 提过 /
//      提起 / 问 / 写 / 写过 / 写道 / 感叹 / 吐槽 / 抱怨 / 念叨 / 说法是 / 的原话 / 原话 — not 你同事 / 你妈 / 你们 …; a 「，」
//      「,」 or 「：」 right before the quote does not end that clause), or the same sentence after it does (你的原话 / 你说的 /
//      your words), or it rides on an earlier quote of the sentence judged hers (…，还说「…」), or the English you … said /
//      told / mentioned / wrote / asked → the whole sentence it sits in becomes UNVERIFIED_LINE (said once per text; the
//      quotes in that sentence count for nothing);
//   e  otherwise (no such words: a title, someone else's words, 你说「开始」就行) → left alone; not counted.
// A marker not right after a closing quote is a d of its sentence. Every marker (⟦…⟧) is taken out, whatever it is.
// Sentences are cut at 。！？ with what is inside quotes masked (a 。 inside her words never cuts them). Nothing before the
// first sentence that holds an opening quote or a marker is changed — the sentences the early reader may already have read
// stay a prefix; of those that hold a quote it reads only the ones this check can never change (quoteSafeEarly below).

export const UNVERIFIED_LINE = "那天的原话我没核对上，只能说个大概。";
/** the marker the model writes right after the closing quote (SYSTEM, quote_own_words): ⟦q1⟧ */
export const QUOTE_ID_RE = /^q[1-9]\d{0,2}$/;
const MARK_ANY = /⟦[^⟦⟧\n]{0,16}⟧/g;
const MARK_AFTER = /^\s*⟦([^⟦⟧\n]{0,16})⟧/;
const ZERO_WIDTH = /[​-‍⁠﻿]/g;
const PAIRS: Record<string, string> = { "「": "」", "『": "』", "“": "”", "‘": "’", '"': '"', "＂": "＂", "｢": "｣" };
const OPENERS = /[「『“‘"＂｢〝]|⟦/;
/** an ASCII ' that opens a quote: not inside a word (don't, you've), something after it */
const ASCII_OPEN = /(?:^|[^\p{L}\p{N}])'(?=\S)/u;
const WORDISH = /[\p{L}\p{N}]/u;
const PUNCT = "\\s，,。.！!？?；;：:、…—\\-~～·「」『』“”‘’\"'＂｢｣〝〞〟()（）\\[\\]【】《》<>⟦⟧";
/** 你同事说 / 你妈说 / 你们说: someone else's words */
const PERSON = "同事|妈妈|妈|爸爸|爸|老板|朋友|家人|家里人|领导|同学|们|老公|老婆|男朋友|女朋友|男友|女友|对象|孩子|儿子|女儿|哥哥|哥|姐姐|姐|弟弟|弟|妹妹|妹|父母|爸妈|上司|客户|室友|邻居|老师|经理|组长|伴侣|先生|太太|爱人|爷爷|奶奶|外婆|外公|队友|搭档|闺蜜|兄弟";
const GAP = `[^${PUNCT}]{0,8}?`;
const VERB = "说法是|的原话|原话|提到|提过|提起|写过|写道|感叹|吐槽|抱怨|念叨|说|讲|问|写";
/** before the quote: 你那天晚上说 / 您说 / 你当时的说法是 / 你吐槽说 … */
const HINT_ZH = new RegExp(`[你您](?!的?(?:${PERSON}))(${GAP})(${VERB})`, "g");
/** after the quote, in the same sentence: 「…」——这是你那天的原话 / 是你说的 / 你当时说的 */
const AFTER_ZH = new RegExp(`[你您](?!的?(?:${PERSON}))${GAP}(?:的原话|原话|说过的|说的|讲的)`);
const AFTER_EN = /\byour (?:own |exact )?words\b/i;
const HINT_EN = /\byou(?:'ve|'d| have| had)?\s+(?:\w+\s+){0,2}?(?:said|told|mentioned|wrote|asked|put it)\b|\byour (?:own |exact )?words\b/i;
/** 接力: 你那天说「…」，还说「…」 — rides on an earlier quote of the sentence judged hers */
const RELAY = /(?:还|又|也|后来)说|还提到/;
/** a past DAY: rule c is not for 「你那天说「X」」 even when X was said in this conversation, and a clause with one never
 * teaches her what to say (刚才 / 刚刚 are this conversation; 原来 / 本来 also mean 「so it turns out」) */
const PAST_DAY = /那天|那晚|那时|那会|那次|昨天|昨晚|昨夜|前天|前晚|前几天|之前|上次|上周|上星期|上礼拜|上个月|去年|当时|以前|曾经|当初|早些时候/;
// B4 收尾 (coordinator 12-12): how Gohan teaches her what to say — never her past words, when the clause has no past day:
//   1 a modal / imperative word between 你|您 and the verb (你可以说 / 你直接说 / 你想问 …);
//   2 after the closing quote, in the same clause: 就能 / 就会 / 就可以 / 就行 / 就好 / 即可 / 我就 / 我会 / 一声 / 试试, or 吧 not
//     followed by ？/? (吧？ asks whether she said it);
//   3 the clause before is a condition ending in 的话，(想看的话，你直接说「…」).
const MODAL = /也可以|还可以|可以|可|能够|能|直接|只要|只需|要是|如果|想|不妨|试着|随时|再|就/;
const TEACH_TAIL = /就能|就会|就可以|就行|就好|即可|我就|我会|一声|试试|吧(?![？?])/;
const TAIL_END = /[，,。！!；;\n]|\.(?=\s|$)/;
const EDGE = /^[\s，,。.！!？?；;：:…、—-]+|[\s，,。.！!？?；;：:…、—-]+$/g;
const CLAUSE_END = /[，,。！？!?；;：:…\n]|\.(?=\s|$)/g;
/** where the clause a hint must sit in begins (a colon belongs to it: 你说：「…」) */
const HINT_END = /[，,。！？!?；;\n]|\.(?=\s|$)/g;
const AFTER_END = /[，,。！？!?；;\n]|\.(?=\s|$)/;

export interface ApprovedQuote { date: string; anchor: string; text: string }
export interface UsedQuote extends ApprovedQuote { quoteId: string }
export interface QuoteCheckResult {
  text: string;
  /** approved quotes the text now says (a, b), once each, in order */
  used: UsedQuote[];
  /** quoted stretches (and stray markers) judged d (their sentence was replaced) */
  unverified: number;
  changed: boolean;
}

const hasOpener = (s: string) => OPENERS.test(s) || ASCII_OPEN.test(s);
/** it opens a quote or carries a marker: the early reader holds it, and everything after it this turn, unless quoteSafeEarly */
export const holdsQuote = (sentence: string) => hasOpener(sentence.replace(ZERO_WIDTH, ""));
/** a zero-width character (the joiner inside an emoji too): checkQuotes takes them out once the text holds a quote */
export const hasZeroWidth = (s: string) => s.search(ZERO_WIDTH) >= 0;
/** the early reader only (PAST_DAY is checkQuotes' own): any other way to say a day or a time of one — 12 月 10 日 / 周三 /
 * 前两天 / 上回 / 今天早上 / yesterday. A bare year (1956 年) is not one. */
const ANY_DAY = /[\d〇零一二三四五六七八九十]\s*[月日号]|周[一二三四五六日天末]|星期|礼拜|昨|前[一二两三几些]?[天日周]|上一?[回次周]|上个?月|今[天早晚日]|[早晚]上|刚才|刚刚|\b(?:yesterday|today|tonight|this morning|last|earlier|ago|the other day|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d)/i;
const CLOSERS = /[」』”’｣〞〟]/;

/**
 * docs/gohan/63-wp1c-quote-early-brief.md: may a sentence that holds a quote be read aloud while the reply is still being
 * written? Only when nothing checkQuotes does later can change it: no marker; none of the words a claim (rule d) needs — 你 /
 * 您 / 原话 / you… / a relay (还说 …); no day (昨天那句「…」 / 12 月 10 日那句「…」 is not changed by the check, but she should not hear it before
 * a lookup); every quote closed inside it, paired left to right as segments() pairs them, never counted; and no closing
 * quote at its end (the next sentence may begin with its marker). Zero-width characters are the caller's (SentenceRelease).
 */
export function quoteSafeEarly(sentence: string): boolean {
  if (/[⟦你您〝]|原话|\byou/i.test(sentence) || RELAY.test(sentence) || PAST_DAY.test(sentence) || ANY_DAY.test(sentence) || ASCII_OPEN.test(sentence)) return false;
  for (let i = 0; i < sentence.length; i++) {
    const ch = sentence[i]!, close = PAIRS[ch];
    if (close && ch !== "'") { i = sentence.indexOf(close, i + 1); if (i < 0) return false; }
    else if (CLOSERS.test(ch) && !(ch === "’" && WORDISH.test(sentence[i - 1] ?? ""))) return false;
  }
  return !/[」』”’｣〞〟"＂']\s*$/.test(sentence);
}

const norm = (s: string) => s.replace(EDGE, "");

/** is `inner` the whole of `full`, or a run of whole clauses of it (S3-1: half a clause is not)? */
export function isClausesOf(inner: string, full: string): boolean {
  const n = norm(inner);
  if (!n) return false;
  if (n === norm(full)) return true;
  const starts = [0], ends: number[] = [];
  for (const m of full.matchAll(CLAUSE_END)) { ends.push(m.index!); starts.push(m.index! + m[0].length); }
  ends.push(full.length);
  for (const s of starts) for (const e of ends) if (e > s && norm(full.slice(s, e)) === n) return true;
  return false;
}

/** S3-2: words in the conversation that are not hers — a sentence the page or server wrote for her, a home-page example */
const notHers = (w: string) => { const t = w.trim(); return GENERATED_AUTHOR_PREFIXES.some((g) => t.startsWith(g)) || (Object.values(EXAMPLES) as string[]).includes(t); };

interface Seg { start: number; innerStart: number; innerEnd: number; end: number; mark?: string; markStart?: number; markEnd?: number }

/** where an ASCII ' opened at i closes: the next ' not followed by a letter or digit (the ' of don't / it's is inside) */
function asciiClose(text: string, i: number): number {
  for (let j = text.indexOf("'", i + 1); j >= 0; j = text.indexOf("'", j + 1)) if (j > i + 1 && !WORDISH.test(text[j + 1] ?? "")) return j;
  return -1;
}

function segments(text: string): Seg[] {
  const out: Seg[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    let j: number;
    if (ch === "'") {
      if (WORDISH.test(text[i - 1] ?? "") || !/\S/.test(text[i + 1] ?? "")) { i++; continue; }
      j = asciiClose(text, i);
      if (j < 0) { i++; continue; } // an apostrophe, not a quote
    } else if (ch === "〝") {
      const a = text.indexOf("〞", i + 1), b = text.indexOf("〟", i + 1);
      j = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    } else {
      const close = PAIRS[ch];
      if (!close) { i++; continue; }
      j = text.indexOf(close, i + 1);
    }
    const innerEnd = j < 0 ? text.length : j;
    const end = j < 0 ? text.length : j + 1;
    const seg: Seg = { start: i, innerStart: i + 1, innerEnd, end };
    const m = MARK_AFTER.exec(text.slice(end));
    if (m) { seg.mark = m[1]!; seg.markStart = end + m[0].indexOf("⟦"); seg.markEnd = end + m[0].length; }
    out.push(seg);
    i = seg.markEnd ?? end;
  }
  return out;
}

/** the clause before position `at`: from the last clause end before it; a 「，」 「,」 (or 「：」, never an end) right before
 * the quote does not end it — 你那天说，「…」: one clause further back is looked at too */
function clauseBefore(masked: string, at: number): string {
  const head = masked.slice(0, at);
  const lastEnd = (h: string) => { let from = 0; for (const m of h.matchAll(HINT_END)) from = m.index! + m[0].length; return from; };
  const from = lastEnd(head);
  if (from > 0 && !head.slice(from).trim() && /[，,]$/.test(head.slice(0, from))) return head.slice(lastEnd(head.slice(0, from - 1)));
  return head.slice(from);
}

/** does the clause before a quote give it as her words? Not when it teaches her what to say (B2 收尾, B4 §6, B4 收尾 rules
 * 1–3 above) — and never with a past day anywhere in the clause (含「你」之前; 刚才 / 刚刚 / 原来 / 本来 are not one), never
 * for 说过. `after`: the (masked) text after the closing quote; `before`: the masked text before the clause. */
function zhClaims(claim: string, after: string, before: string): boolean {
  const ms = [...claim.matchAll(HINT_ZH)];
  if (!ms.length) return false;
  const m = ms[ms.length - 1]!;
  const rest = claim.slice(m.index! + m[0].length);
  const tail = after.split(TAIL_END)[0] ?? "";
  if (PAST_DAY.test(claim + tail) || (m[2] === "说" && rest.startsWith("过"))) return true;
  const teaches = MODAL.test(m[1] ?? "") || TEACH_TAIL.test(tail) || /的话\s*[，,]\s*$/.test(before);
  return !teaches;
}

/** the text with zero-width characters taken out — from the first sentence that holds a quote or a marker on (what the
 * early reader may have read before it stays as it was) */
function withoutZeroWidth(given: string): string {
  let at = 0;
  for (const s of sentences(given)) { if (holdsQuote(s)) return given.slice(0, at) + given.slice(at).replace(ZERO_WIDTH, ""); at += s.length; }
  return given;
}

/**
 * `approved`: this turn's approved quotes by id (q1, q2 …); `ownWords`: what the author said in this conversation.
 * Never throws; with nothing quoted and no marker the text comes back as it was.
 */
export function checkQuotes(given: string, approved: ReadonlyMap<string, ApprovedQuote>, ownWords: readonly string[] = []): QuoteCheckResult {
  if (!holdsQuote(given)) return { text: given, used: [], unverified: 0, changed: false };
  const text = withoutZeroWidth(given);
  const segs = segments(text);
  // what is inside quotes is masked: it never ends a sentence or a clause, and is never read as a hint
  let masked = text;
  for (const g of segs) masked = masked.slice(0, g.innerStart) + "x".repeat(g.innerEnd - g.innerStart) + masked.slice(g.innerEnd);
  const sents = sentences(masked);
  const bounds: number[] = [];
  let pos = 0;
  for (const s of sents) { bounds.push(pos); pos += s.length; }
  const sentOf = (at: number) => { let k = 0; while (k + 1 < bounds.length && bounds[k + 1]! <= at) k++; return k; };
  const sentEnd = (k: number) => bounds[k]! + sents[k]!.length;
  const own = ownWords.filter((w) => !notHers(w)).map((w) => w.trim()).filter(Boolean);
  type Kind = "a" | "b" | "c" | "d" | "e";
  type Judged = { seg: Seg; kind: Kind; q?: UsedQuote };
  const hersIn = new Set<number>(); // sentences that already hold a quote judged hers (a, b, d): 接力
  const judged: Judged[] = segs.map((seg) => {
    const inner = text.slice(seg.innerStart, seg.innerEnd);
    const k = sentOf(seg.start);
    const tailFrom = seg.markEnd ?? seg.end;
    const claim = clauseBefore(masked, seg.start);
    const afterSent = masked.slice(tailFrom, Math.max(tailFrom, sentEnd(k)));
    const clauseAfter = afterSent.split(AFTER_END)[0] ?? "";
    const done = (kind: Kind, q?: UsedQuote): Judged => { if (kind === "a" || kind === "b" || kind === "d") hersIn.add(k); return { seg, kind, ...(q ? { q } : {}) }; };
    const valid = seg.mark !== undefined && QUOTE_ID_RE.test(seg.mark) ? approved.get(seg.mark) : undefined;
    if (valid) return done("a", { quoteId: seg.mark!, ...valid });
    for (const [quoteId, q] of approved) if (isClausesOf(inner, q.text)) return done("b", { quoteId, ...q });
    const n = norm(inner);
    if (n.length >= 2 && !PAST_DAY.test(claim + clauseAfter) && own.some((w) => w.includes(n))) return done("c");
    const claimed = seg.mark !== undefined
      || zhClaims(claim, masked.slice(tailFrom), masked.slice(0, seg.start - claim.length))
      || HINT_EN.test(claim)
      || AFTER_ZH.test(afterSent) || AFTER_EN.test(afterSent)
      || (hersIn.has(k) && RELAY.test(claim));
    return done(claimed ? "d" : "e");
  });

  // d: the sentence the quote sits in (its inside is masked, so a quote and its marker never span two sentences); a marker
  // not right after a closing quote: its sentence
  const fixed = new Set<number>();
  for (const j of judged) if (j.kind === "d") fixed.add(sentOf(j.seg.start));
  const taken = new Set(segs.filter((g) => g.markStart !== undefined).map((g) => g.markStart!));
  let stray = 0;
  for (const m of text.matchAll(MARK_ANY)) if (!taken.has(m.index!)) { fixed.add(sentOf(m.index!)); stray++; }
  if (!judged.length && !stray) return { text: given, used: [], unverified: 0, changed: false };

  // edits: [start, end) → replacement; inserted text is final (never scanned again)
  const edits: { start: number; end: number; put: string }[] = [];
  let lineSaid = false;
  for (let k = 0; k < sents.length; k++) {
    if (!fixed.has(k)) continue;
    let e = k;
    while (fixed.has(e + 1)) e++;
    const start = bounds[k]!, end = sentEnd(e);
    const lead = text.slice(start, end).match(/^\s*/)![0];
    const tail = text.slice(start, end).endsWith("\n") ? "\n" : "";
    edits.push({ start, end, put: lead + (lineSaid ? "" : UNVERIFIED_LINE) + tail });
    lineSaid = true;
    k = e;
  }
  const inFixed = (at: number) => fixed.has(sentOf(at));
  const used: UsedQuote[] = [];
  for (const j of judged) {
    if (inFixed(j.seg.start)) continue;
    if (j.kind === "a") {
      const inner = text.slice(j.seg.innerStart, j.seg.innerEnd);
      if (!isClausesOf(inner, j.q!.text)) edits.push({ start: j.seg.innerStart, end: j.seg.innerEnd, put: j.q!.text });
    }
    if (j.seg.markStart !== undefined) edits.push({ start: j.seg.markStart, end: j.seg.markEnd!, put: "" });
    if ((j.kind === "a" || j.kind === "b") && !used.some((u) => u.quoteId === j.q!.quoteId)) used.push(j.q!);
  }
  edits.sort((x, y) => x.start - y.start);
  let out = "", at = 0;
  for (const ed of edits) {
    if (ed.start < at) continue; // inside a replaced sentence already
    out += text.slice(at, ed.start).replace(MARK_ANY, "") + ed.put;
    at = ed.end;
  }
  out += text.slice(at).replace(MARK_ANY, "");
  return { text: out, used, unverified: judged.filter((j) => j.kind === "d").length + stray, changed: out !== given };
}
