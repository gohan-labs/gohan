import { promises as fs } from "node:fs";
import path from "node:path";

// Real-use voice diagnostics, written by the page: numbers and fixed words only, never speech, text or device names.
// Test runs can't show what a real headset does to first sound, barge-in or recording quality.
// Rows from before 2026-12-17 may also have draftStarts, draftResults, draftFirstMs, draftError: the conversation page used
// the browser's speech recognition until then (67). Nothing writes them now; old files still read as they are.
const NUMBERS = ["captureMs", "sttMs", "turnMs", "replyToTtsMs", "replyToFirstSoundMs", "sendToFirstSoundMs", "playbackMs", "totalMs",
  "micSampleRate", "endWaitMs", "speechEndToFirstSoundMs", "bargeEchoAvg", "bargeMaxProb", "bargeOverMs", "captureBytes"] as const;
const WORDS: Record<string, RegExp> = { source: /^(voice|text|synthetic)$/, outcome: /^[a-z_]{1,24}$/, firstSoundProvider: /^(cloud|browser)$/, endBy: /^(auto|key|barge)$/ };
const FLAGS = ["bargeTurn", "fallback", "firstSoundTargetMet", "bargeFired", "bargeEchoSuspected", "micEchoCancellation", "micNoiseSuppression", "micAutoGain"] as const;

/** Keeps only the known fields, so a page bug can't put anything else on disk. */
export function cleanVoiceRow(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  const row = input as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const k of NUMBERS) if (typeof row[k] === "number" && Number.isFinite(row[k])) out[k] = row[k];
  for (const k of FLAGS) if (typeof row[k] === "boolean") out[k] = row[k];
  for (const [k, re] of Object.entries(WORDS)) if (typeof row[k] === "string" && re.test(row[k])) out[k] = row[k];
  return out.source ? out : null;
}

export async function appendVoiceRow(dataDir: string, input: unknown, now = new Date()) {
  const clean = cleanVoiceRow(input);
  if (!clean) return false;
  const dir = path.join(dataDir, "voice-diag");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.appendFile(path.join(dir, `${now.toLocaleDateString("sv-SE")}.jsonl`), JSON.stringify({ at: now.toISOString(), ...clean }) + "\n", { mode: 0o600 });
  return true;
}

// The practice page's turn-detector trace (data/vad-logs/<session>.jsonl): why a turn ended when it did. Numbers and fixed
// words only, like the rows above. Until 2026-12-17 the page's live draft was stored here too; files from before still hold it.
// draftChars is 0 and draftMidClause false whenever 实时字幕 is off (the default), not only when nothing was heard.
const VAD_NUMBERS = ["wouldEndAtMs", "learnedPauseMs", "draftChars"] as const;
const VAD_FLAGS = ["conversation", "draftMidClause"] as const;
const VAD_WORDS: Record<string, readonly string[]> = {
  signal: ["ml", "energy"], reason: ["auto", "manual"],
  phase: ["Repeat", "Say with help", "Explain", "To a PM", "To an engineer", "Challenge", "Recap"], // sessionEngine.ts view()
};
const VAD_SAMPLE = 5; // ms since the turn began, level, threshold, talking (0/1), quiet ms

/** Keeps only the known fields, so neither a page bug nor an older open page can put what was said on disk. */
export function cleanVadTurn(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  const row = input as Record<string, unknown>, out: Record<string, unknown> = {};
  const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  for (const [k, allowed] of Object.entries(VAD_WORDS)) if (allowed.includes(row[k] as string)) out[k] = row[k];
  for (const k of VAD_FLAGS) if (typeof row[k] === "boolean") out[k] = row[k];
  for (const k of VAD_NUMBERS) if (finite(row[k])) out[k] = row[k];
  const trace = (Array.isArray(row.trace) ? row.trace : []).filter((s) => Array.isArray(s) && s.length === VAD_SAMPLE && s.every(finite));
  return trace.length ? { ...out, trace } : null;
}

export async function appendVadTurn(dataDir: string, input: unknown, now = new Date()) {
  const clean = cleanVadTurn(input);
  if (!clean) return false;
  const id = (input as Record<string, unknown>).sessionId;
  const sessionId = typeof id === "string" && /^ses_[a-z0-9]{8,40}$/.test(id) ? id : "unknown"; // ids.ts newId("ses")
  const dir = path.join(dataDir, "vad-logs");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.appendFile(path.join(dir, `${sessionId}.jsonl`), JSON.stringify({ at: now.toISOString(), sessionId, ...clean }) + "\n", { mode: 0o600 });
  return true;
}

/** The page's voice rows for these days (a torn line is skipped). */
export async function readVoiceRows(dataDir: string, days: string[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const day of days) {
    const raw = await fs.readFile(path.join(dataDir, "voice-diag", `${day}.jsonl`), "utf8").catch(() => "");
    for (const l of raw.split("\n")) if (l) try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

/** docs/gohan/15 §9: author stopped talking → first sound, successful voice turns only, by how the turn ended. Failed,
 * stopped and silent turns are counted, never timed. Rows from before the field existed are counted as "untimed". */
export function firstSoundTable(rows: Record<string, unknown>[]) {
  const voice = rows.filter((r) => r.source === "voice");
  const num = (r: Record<string, unknown>, k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? (r[k] as number) : null);
  const timed = voice.filter((r) => r.outcome === "ok" && num(r, "speechEndToFirstSoundMs") != null);
  const stat = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]! : 0);
    return { n: s.length, median: q(0.5), p90: q(0.9), max: s.length ? s[s.length - 1]! : 0 };
  };
  const by = (end: string) => timed.filter((r) => r.endBy === end);
  return {
    voiceTurns: voice.length, ok: voice.filter((r) => r.outcome === "ok").length, timed: timed.length,
    untimedOk: voice.filter((r) => r.outcome === "ok").length - timed.length,
    notOk: voice.filter((r) => r.outcome !== "ok").length,
    all: stat(timed.map((r) => num(r, "speechEndToFirstSoundMs")!)),
    auto: stat(by("auto").map((r) => num(r, "speechEndToFirstSoundMs")!)),
    key: stat(by("key").map((r) => num(r, "speechEndToFirstSoundMs")!)),
    barge: stat(by("barge").map((r) => num(r, "speechEndToFirstSoundMs")!)),
    endWaitAuto: stat(by("auto").flatMap((r) => (num(r, "endWaitMs") != null ? [num(r, "endWaitMs")!] : []))),
  };
}

const KEEP_LIMIT = 200;
/** Off unless SP_KEEP_STT_AUDIO=1: the author's own voice, kept on this machine only for a speech-recognition test they
 * agreed to. Nothing reads it back except the comparison script (src/benchmarkWp1cSttReal.ts). */
export async function keepSttAudio(dataDir: string, audio: Buffer, meta: { mimeType: string; transcript: string; prompt: string }, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  if (env.SP_KEEP_STT_AUDIO !== "1") return null;
  const dir = path.join(dataDir, "stt-audio");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(dir)).length >= KEEP_LIMIT * 2) return null;
  const base = path.join(dir, now.toISOString().replace(/[:.]/g, "-"));
  await fs.writeFile(base + ".audio", audio, { mode: 0o600 });
  await fs.writeFile(base + ".json", JSON.stringify(meta) + "\n", { mode: 0o600 });
  return base;
}
