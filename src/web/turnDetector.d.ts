// Types for the browser-side turn detector (turnDetector.js), so the unit tests can import it.
export interface TurnOptions {
  minLevel: number;
  margin: number;
  holdRatio: number;
  initialFloor: number | null;
  minSpeechMs: number;
  baseSilenceMs: number;
  learnedPauseMs: number;
  patience: number;
  shortAnswerMs: number;
  shortExtraMs: number;
  midClauseExtraMs: number;
  maxSilenceMs: number;
}
export const TURN_DEFAULTS: TurnOptions;
export const NO_DRAFT_BASE_SILENCE_MS: number;
export function endsMidClause(draft: string): boolean;
export function silenceWindowMs(voicedMs: number, draft: string, o?: TurnOptions): number;
export interface TurnDetector {
  push(level: number, tMs: number, draft?: string): "end" | null;
  readonly state: { spoke: boolean; voicedMs: number; quietMs: number; longestPauseMs: number; floor: number | null; threshold: number; talking: boolean; ended: boolean; lastVoicedT: number | null };
}
export function createTurnDetector(opts?: Partial<TurnOptions>): TurnDetector;
export const BARGE_DEFAULTS: { minLevel: number; margin: number; sustainMs: number; initialFloor: number | null };
export function createBargeInDetector(opts?: Partial<typeof BARGE_DEFAULTS>): { push(level: number, tMs: number): "barge" | null; readonly floor: number | null };
export const BARGE_END_QUIET_MS: number;
export function isStopOnly(text: unknown): boolean;
