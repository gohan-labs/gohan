// Types for the caption scheduler (caption.js), so the unit tests can import it.
export function splitPhrases(text: string): string[];
export function phraseWeights(phrases: string[]): number[];
export function revealCount(progress: number, weights: number[]): number;
export function estimateMs(text: string, rate?: number): number;
export interface CaptionClock {
  start(): void;
  attachAudio(a: { currentTime: number; duration: number }): void;
  finish(): void;
  readonly started: boolean;
  progress(): number;
}
export function createClock(o: { estimate: number; now?: () => number }): CaptionClock;
export const isCJK: (c: string) => boolean;
