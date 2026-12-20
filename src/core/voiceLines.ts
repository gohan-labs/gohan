import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { OpenAiTtsProvider } from "./ttsProvider";
import { shutdownState, statusOf } from "./voiceShutdown";
import type { openBudgetGroup } from "./wp1cLedger";

// Makes the fixed spoken prompts in src/web/voice-lines/ (the texts are in lines.json) and records where they came from.
// All or nothing: every clip is made and checked in a staging folder first; until all of them pass, no file in the target changes.

export const VOICE_LINES_GROUP = "voice-lines-1";
export const VOICE_LINES_CAP_USD = 0.5;
// Fixed rather than taken from TTS_MODEL / TTS_VOICE, so the provenance record is true on any machine. Both are the product's
// defaults for OpenAI. Not Azure, the default service: its terms give output use rights to paid-tier customers only.
export const VOICE_LINES_MODEL = "gpt-4o-mini-tts";
export const VOICE_LINES_VOICE = "onyx";
const ENDPOINT = "https://api.openai.com/v1/audio/speech";
const TIMEOUT_MS = 60_000;
/** This endpoint reports no usage. Held before each request, and kept if it fails; the longest line costs well under this. */
export const HOLD_USD = 0.02;
/** Twice the published estimate ($0.015 a minute), so the ledger can only be too high. */
const ASSUMED_USD_PER_MIN = 0.03;

export interface VoiceLine { file: string; text: string }
type Fetch = NonNullable<NonNullable<ConstructorParameters<typeof OpenAiTtsProvider>[0]>["fetchImpl"]>;
type Ledger = Pick<Awaited<ReturnType<typeof openBudgetGroup>>, "usedUsd" | "record">;

/** The lines in file order. File names are checked because they become paths. */
export function parseLines(json: string): VoiceLine[] {
  const lines = Object.values(JSON.parse(json) as Record<string, VoiceLine[]>).flat();
  for (const l of lines) if (!/^[A-Za-z0-9-]+\.mp3$/.test(l?.file ?? "") || !l.text?.trim()) throw new Error("lines.json has an entry without a valid file name or text");
  if (!lines.length || new Set(lines.map((l) => l.file)).size !== lines.length) throw new Error("lines.json is empty or names a file twice");
  return lines;
}

const V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Walks every MP3 (layer III) frame. Throws unless the whole file is audio frames with one sample rate and channel count. */
export function readMp3(b: Buffer): { seconds: number; sampleRate: number; channels: number; kbps: number } {
  let at = 0, samples = 0, sampleRate = 0, channels = 0;
  if (b.subarray(0, 3).toString("latin1") === "ID3" && b.length >= 10) at = 10 + ((b[6]! & 127) << 21 | (b[7]! & 127) << 14 | (b[8]! & 127) << 7 | (b[9]! & 127));
  const start = at;
  while (at < b.length) {
    if (b.length - at === 128 && b.subarray(at, at + 3).toString("latin1") === "TAG") break; // ID3v1 at the end
    if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe6) !== 0xe2) throw new Error("not a complete MP3 file");
    const version = b[at + 1]! >> 3 & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const kbps = (version === 3 ? V1 : V2)[b[at + 2]! >> 4], base = [44_100, 48_000, 32_000][b[at + 2]! >> 2 & 3];
    if (version === 1 || !kbps || !base) throw new Error("not a complete MP3 file");
    const rate = version === 3 ? base : version === 2 ? base / 2 : base / 4, ch = b[at + 3]! >> 6 === 3 ? 1 : 2;
    if (sampleRate && (rate !== sampleRate || ch !== channels)) throw new Error("the MP3 changes format part-way");
    sampleRate = rate; channels = ch;
    const perFrame = version === 3 ? 1152 : 576;
    at += Math.floor(perFrame / 8 * kbps * 1000 / rate) + (b[at + 2]! >> 1 & 1);
    if (at > b.length) throw new Error("not a complete MP3 file");
    samples += perFrame;
  }
  if (!samples) throw new Error("not a complete MP3 file");
  const seconds = samples / sampleRate;
  return { seconds, sampleRate, channels, kbps: Math.round((at - start) * 8 / seconds / 1000) };
}

/** Same format as the clips the page has always played, and a length a person could take to say the line. */
export function checkClip(audio: Buffer, text: string) {
  const info = readMp3(audio);
  if (info.sampleRate !== 24_000 || info.channels !== 1) throw new Error(`expected 24 kHz mono, got ${info.sampleRate} Hz, ${info.channels} channel(s)`);
  const perChar = info.seconds / [...text].length;
  if (perChar < 0.1 || perChar > 0.6) throw new Error(`${info.seconds.toFixed(1)} s is not a plausible length for ${[...text].length} characters`);
  return info;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export interface MadeClip extends VoiceLine { seconds: number; kbps: number; sha256: string }

export function provenance(clips: MadeClip[], date: string): string {
  return `# Where these spoken prompts come from

Written by \`npm run exp:voice-lines -- --run\` (\`src/voiceLines.ts\`, \`src/core/voiceLines.ts\`). Do not edit by hand.

**These voices are AI-generated. No person recorded them.**

- Service: OpenAI API, \`POST ${ENDPOINT}\`
- Model: \`${VOICE_LINES_MODEL}\`
- Voice: \`${VOICE_LINES_VOICE}\` (one of OpenAI's built-in voices; not a custom or cloned voice)
- Parameters: \`response_format: mp3\`; no instructions, speed or other options. The audio is stored exactly as received.
- Generated: ${date}
- Texts: written for this project, in \`lines.json\`

## Terms relied on

Read on 2026-12-17. This is a record of what the pages said, not legal advice.

- [OpenAI Services Agreement](https://openai.com/policies/services-agreement/) (effective 2026-01-01), which covers the API. Section 4.1: the customer "owns all Output. OpenAI hereby assigns to Customer all OpenAI's right, title, and interest, if any, in and to Output."
- Nothing found there or in the [Service Terms](https://openai.com/policies/service-terms/) forbids redistributing API speech. The ban on distributing recordings in the Service Terms is about ChatGPT's voice conversations, not the API.
- [Text to speech guide](https://developers.openai.com/api/docs/guides/text-to-speech): "Our usage policies require you to provide a clear disclosure to end users that the TTS voice they are hearing is AI-generated and not a human voice." If you reuse these clips, say so too.
- The Services Agreement (section 3.3) and the [Usage Policies](https://openai.com/policies/usage-policies/) do not let OpenAI's customers use output, or supply it, to develop models that compete with OpenAI.

## Files

| File | Text | Seconds | kbps | SHA-256 |
| --- | --- | --- | --- | --- |
${clips.map((c) => `| \`${c.file}\` | ${c.text} | ${c.seconds.toFixed(2)} | ${c.kbps} | \`${c.sha256}\` |`).join("\n")}
`;
}

/** Puts all files in place, or puts the old ones back. */
async function replaceAll(dir: string, files: { file: string; data: Buffer }[]) {
  const old = await Promise.all(files.map(async (f) => ({ file: f.file, data: await fs.readFile(path.join(dir, f.file)).catch((e) => { if (e.code === "ENOENT") return null; throw e; }) })));
  const tmp = (file: string) => path.join(dir, `.${file}.new`);
  try {
    for (const f of files) await fs.writeFile(tmp(f.file), f.data);
    for (const f of files) await fs.rename(tmp(f.file), path.join(dir, f.file));
  } catch (e) {
    for (const o of old) {
      if (o.data) await fs.writeFile(path.join(dir, o.file), o.data);
      else await fs.rm(path.join(dir, o.file), { force: true });
    }
    throw e;
  } finally {
    for (const f of files) await fs.rm(tmp(f.file), { force: true });
  }
}

/** The paid run. Errors never carry the service's reply: OpenAI repeats part of a refused key in it. */
export async function generateVoiceLines(o: { dir: string; staging: string; apiKey: string; ledger: Ledger; fetchImpl?: Fetch; now?: Date; log?: (line: string) => void }) {
  const now = o.now ?? new Date(), log = o.log ?? (() => {});
  if (shutdownState(VOICE_LINES_MODEL, now)?.state === "closed") throw new Error(`${VOICE_LINES_MODEL} has been shut down: choose another service and check its terms first`);
  const lines = parseLines(await fs.readFile(path.join(o.dir, "lines.json"), "utf8"));
  const doFetch = o.fetchImpl ?? (globalThis.fetch as unknown as Fetch);
  const tts = new OpenAiTtsProvider({ apiKey: o.apiKey, model: VOICE_LINES_MODEL, voice: VOICE_LINES_VOICE, timeoutMs: TIMEOUT_MS, fetchImpl: (url, init) => doFetch(url, { ...init, redirect: "error" }) });
  let spent = 0;
  const clips: MadeClip[] = [];
  for (const line of lines) {
    if (o.ledger.usedUsd + spent + HOLD_USD > VOICE_LINES_CAP_USD) throw new Error(`stopped before ${line.file}: the next request could pass the $${VOICE_LINES_CAP_USD} cap. No file was replaced.`);
    await o.ledger.record(o.ledger.usedUsd + spent + HOLD_USD);
    const { audio } = await tts.synthesize(line.text).catch((e) => { throw new Error(`${line.file} failed (${statusOf(e) ?? "no answer"}). No file was replaced.`); });
    await fs.writeFile(path.join(o.staging, line.file), audio);
    let info;
    try { info = checkClip(audio, line.text); } catch (e) { throw new Error(`${line.file}: ${(e as Error).message}. No file was replaced.`); }
    spent += info.seconds / 60 * ASSUMED_USD_PER_MIN;
    await o.ledger.record(o.ledger.usedUsd + spent);
    clips.push({ ...line, seconds: info.seconds, kbps: info.kbps, sha256: sha256(audio) });
    log(`${line.file}  ${info.seconds.toFixed(2)} s  ${line.text}`);
  }
  const files = await Promise.all(clips.map(async (c) => ({ file: c.file, data: await fs.readFile(path.join(o.staging, c.file)) })));
  await replaceAll(o.dir, [...files, { file: "PROVENANCE.md", data: Buffer.from(provenance(clips, now.toLocaleDateString("sv-SE"))) }]);
  return { clips, spentUsd: spent, ledgerUsd: o.ledger.usedUsd + spent };
}
