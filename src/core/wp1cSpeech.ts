export const SPEECH_FIXTURES = [
  ["帮我查看今天的日程。", "今天的日程已经显示在屏幕上。"],
  ["搜索最近一周的邮件。", "我找到了相关邮件，内容在列表里。"],
  ["请找一下维基里的银杏记录。", "银杏记录里的地点是约克。"],
  ["记住我喜欢乌龙茶。", "确认卡片在屏幕上，点击后才会保存。"],
  ["周四下午三点开会。", "会议时间是周四下午三点。"],
  ["先不要发送这封邮件。", "邮件还没有发送，需要你确认。"],
  ["把刚才的内容放到屏幕上。", "内容已经放在屏幕上。"],
  ["现在停止，不要继续操作。", "已经停止，不会继续提交。"],
  ["这个请求还没有确认。", "这项操作还没有确认。"],
  ["请用一句话告诉我结果。", "我已找到你要的记录。"],
].map(([input, reply], i) => ({ id: `speech-${i + 1}`, input: input!, reply: reply! }));

export function normalizeSpeech(text: string): string {
  return text.normalize("NFKC").replace(/(?:星期|礼拜)([一二三四五六日天])/g, "周$1")
    .replace(/3点/g, "三点").replace(/[\p{P}\p{Z}\s]/gu, "").toLowerCase();
}
export function speechAccuracy(expected: string, actual: string) {
  const a = [...normalizeSpeech(expected)], b = [...normalizeSpeech(actual)];
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  const distance = row[b.length]!;
  return { distance, cer: distance / Math.max(1, a.length), exact: distance === 0,
    negationPreserved: ["不要", "停止", "没有"].filter((word) => expected.includes(word)).every((word) => actual.includes(word)) };
}

/** $0.10 conservative allocation per request; successful binary TTS has no token usage, so retain its allocation.
 * This is an experiment guard, not a provider-enforced billing limit or a claim of actual TTS spend.
 */
export class SpeechBudget {
  knownUsd = 0;
  heldUsd = 0;
  halted = false;
  counts = { stt: 0, tts: 0 };
  constructor(readonly priorUsd = 0) {
    if (!Number.isFinite(priorUsd) || priorUsd < 0 || priorUsd > 2) throw new Error("invalid prior spend");
  }
  get usedUsd() { return this.priorUsd + this.knownUsd + this.heldUsd; }
  reserve(kind: "stt" | "tts") {
    if (this.halted || this.counts[kind] >= 10 || this.usedUsd + 0.1 > 2.000000001) throw new Error("speech experiment cap reached");
    this.counts[kind]++; this.heldUsd += 0.1;
    let settled = false;
    return { settle: (cost: number) => {
      if (settled || !Number.isFinite(cost) || cost < 0 || cost > 0.1) { this.halted = true; throw new Error("speech usage invalid or exceeds allocation"); }
      settled = true; this.heldUsd = Math.max(0, this.heldUsd - 0.1); this.knownUsd += cost;
    } };
  }
}

export function speechStats(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + .5))]! : null;
  return { n: s.length, median: q(.5), p90: q(.9), max: s.length ? s.at(-1)! : null };
}
