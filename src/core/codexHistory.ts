import { createReadStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { localDay } from "./traces";

// 16 方案 §4.4 + §13 B12 — read-only parser for Codex's own session logs (`~/.codex/sessions/**/*.jsonl`),
// turned into per-local-day records. Library only: nothing here is wired into the nightly run yet (S8).
//
// The format (key names counted on the author's Mac, Codex 0.153–0.166; no content read):
//   line 1   {type:"session_meta", payload:{id, cwd, timestamp, source, originator, cli_version, thread_source, …}}
//   later    {timestamp, type:"event_msg", payload:{type:"item_completed", item:{type:"UserMessage"|"AgentMessage", content:[…]}}}
//            UserMessage content parts are {type:"text", text} (images: {type:"local_image", path});
//            AgentMessage content parts are {type:"Text", text}, with phase "commentary" | "final_answer".
//   source   "vscode" (IDE extension and desktop app), "exec" (`codex exec`), {subagent:{…}} (spawned agents).
// Rules this module enforces:
//   - the words the user typed come ONLY from `UserMessage` events. `response_item` user messages also hold
//     injected context (AGENTS.md, environment, permissions) and are never read as the user's words;
//   - the project is decided from the FIRST line only, so a session outside every project is not read further;
//   - `codex exec` runs (scripts, Gohan's own delegated jobs) and subagents are excluded;
//   - anything not recognised is SKIPPED AND REPORTED — never guessed at, never a silent quiet day.

export const codexSessionsDir = () => process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, "sessions") : path.join(os.homedir(), ".codex", "sessions");

/** Interactive sources this parser understands. "cli" (the terminal UI) has not been seen on a real Mac yet. */
const INTERACTIVE = new Set(["vscode", "cli"]);
/** session_meta lines carry the full system prompt; refuse to buffer a "first line" larger than this. */
const MAX_HEAD_BYTES = 8 * 1024 * 1024;

export interface CodexHead {
  file: string;
  sessionId: string;
  cwd: string;
  startedAt: string; // ISO
  source: string; // "vscode" | "cli"
  originator?: string;
  cliVersion?: string;
}

export type CodexSkipReason =
  | "unreadable" // could not open or read the file
  | "unrecognised-first-line" // not a session_meta line we understand (older/newer format)
  | "unknown-source" // a session source we don't know — not guessed to be interactive
  | "excluded-exec" // `codex exec`: scripted or Gohan-delegated, not the user's own conversation
  | "excluded-subagent" // spawned by another Codex session
  | "unrecognised-messages"; // the day has message-like lines but none in the format we parse

export interface CodexSkip {
  file: string;
  reason: CodexSkipReason;
  detail?: string;
}

export interface CodexMessage {
  id: string; // `${sessionId}:${line number}` — stable while the file only grows
  at: string; // ISO, the event's own timestamp
  role: "user" | "assistant";
  text: string; // unredacted, untrimmed: the caller redacts before storing (as traces.ts does)
  phase?: string; // assistant only: "commentary" | "final_answer" as written by Codex
  images?: number; // user only: attached images (paths are not kept)
}

export interface CodexSessionDay {
  head: CodexHead;
  day: string; // YYYY-MM-DD, local
  start: string;
  end: string;
  messages: CodexMessage[];
}

export interface CodexDay {
  date: string;
  sessions: CodexSessionDay[];
  skipped: CodexSkip[];
  warnings: string[];
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/** Classify a session_meta line. Pure: used on the first line of every file. */
export function headOf(firstLine: string, file: string): { head: CodexHead } | { skip: CodexSkip } {
  let e: any;
  try {
    e = JSON.parse(firstLine);
  } catch {
    return { skip: { file, reason: "unrecognised-first-line", detail: "not JSON" } };
  }
  const p = e?.payload;
  if (!isObj(e) || e.type !== "session_meta" || !isObj(p)) return { skip: { file, reason: "unrecognised-first-line", detail: "no session_meta" } };
  if (typeof p.id !== "string" || !p.id || typeof p.cwd !== "string" || !path.isAbsolute(p.cwd) || !isIso(p.timestamp ?? e.timestamp))
    return { skip: { file, reason: "unrecognised-first-line", detail: "session_meta without id/cwd/timestamp" } };
  const src = p.source;
  if (isObj(src) && "subagent" in src) return { skip: { file, reason: "excluded-subagent" } };
  if (p.thread_source === "subagent" || typeof p.parent_thread_id === "string") return { skip: { file, reason: "excluded-subagent" } };
  if (src === "exec") return { skip: { file, reason: "excluded-exec" } };
  if (typeof src !== "string" || !INTERACTIVE.has(src))
    return { skip: { file, reason: "unknown-source", detail: typeof src === "string" ? src.slice(0, 40) : typeof src } };
  return {
    head: {
      file,
      sessionId: p.id,
      cwd: p.cwd,
      startedAt: new Date(p.timestamp ?? e.timestamp).toISOString(),
      source: src,
      ...(typeof p.originator === "string" ? { originator: p.originator.slice(0, 80) } : {}),
      ...(typeof p.cli_version === "string" ? { cliVersion: p.cli_version.slice(0, 40) } : {}),
    },
  };
}

/** The first line of a file, without reading the rest (session files reach hundreds of MB). */
export async function readFirstLine(file: string, max = MAX_HEAD_BYTES): Promise<string> {
  const fh = await fs.open(file, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    while (total < max) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (!bytesRead) break;
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        return Buffer.concat(chunks).toString("utf8");
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    if (total >= max) throw Object.assign(new Error(`first line over ${max} bytes`), { code: "EFBIG" });
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await fh.close();
  }
}

export async function readHead(file: string): Promise<{ head: CodexHead } | { skip: CodexSkip }> {
  try {
    return headOf(await readFirstLine(file), file);
  } catch (e: any) {
    return { skip: { file, reason: "unreadable", detail: String(e?.code ?? e?.message ?? e).slice(0, 80) } };
  }
}

/** Every regular *.jsonl under the sessions folder (symlinks are not followed). Missing folder = none. */
export async function listSessionFiles(dir = codexSessionsDir(), modifiedSince?: Date): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch (e: any) {
      if (e.code === "ENOENT" && d === dir) return;
      throw e;
    }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        if (modifiedSince && (await fs.stat(full)).mtimeMs < modifiedSince.getTime()) continue;
        out.push(full);
      }
    }
  };
  await walk(dir);
  return out.sort();
}

/** Heads of the user's own sessions (first lines only) — for project discovery by cwd. */
export async function listHeads(dir = codexSessionsDir()): Promise<{ heads: CodexHead[]; skipped: CodexSkip[] }> {
  const heads: CodexHead[] = [];
  const skipped: CodexSkip[] = [];
  for (const f of await listSessionFiles(dir)) {
    const r = await readHead(f);
    if ("head" in r) heads.push(r.head);
    else skipped.push(r.skip);
  }
  return { heads, skipped };
}

function textParts(content: unknown, partType: string): { text: string; images: number } | null {
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  let images = 0;
  for (const c of content) {
    if (!isObj(c)) return null;
    if (c.type === partType && typeof c.text === "string") texts.push(c.text);
    else if (c.type === "local_image" || c.type === "image") images++;
    else return null; // a part we don't know: don't guess what it holds
  }
  return { text: texts.join("\n"), images };
}

export interface ParsedBody {
  /** recognised messages, grouped by local day */
  days: Map<string, CodexMessage[]>;
  /** per local day: message-like lines that were not recognised (unknown shape, or response_item messages only) */
  unrecognised: Map<string, number>;
  /** per local day: response_item ASSISTANT messages — the model answered, so a turn really happened.
   *  (response_item user messages are not counted: injected context alone is not a conversation.) */
  modelReplies: Map<string, number>;
  badLines: number;
}

/** Parse the lines after the head. Only `event_msg / item_completed / UserMessage|AgentMessage` become messages. */
export function parseLine(line: string, n: number, sessionId: string, acc: ParsedBody, wantDay?: (day: string) => boolean): void {
  // cheap pre-filter: most lines are tool calls, reasoning and token counts
  if (!line.includes("UserMessage") && !line.includes("AgentMessage") && !line.includes("response_item")) return;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    acc.badLines++;
    return;
  }
  if (!isObj(e) || !isIso(e.timestamp) || !isObj(e.payload)) return;
  const day = localDay(e.timestamp);
  if (wantDay && !wantDay(day)) return;
  const bump = (m: Map<string, number>) => m.set(day, (m.get(day) ?? 0) + 1);
  const p = e.payload;
  if (e.type === "response_item") {
    // never read as the user's words (it carries injected context); only counted as evidence that messages exist
    if (p.type === "message" && p.role === "assistant") bump(acc.modelReplies);
    return;
  }
  if (e.type !== "event_msg" || p.type !== "item_completed" || !isObj(p.item)) return;
  const it = p.item;
  if (it.type !== "UserMessage" && it.type !== "AgentMessage") return;
  const user = it.type === "UserMessage";
  const parts = textParts(it.content, user ? "text" : "Text");
  if (!parts) return void bump(acc.unrecognised);
  if (!parts.text.trim() && !parts.images) return;
  const msg: CodexMessage = { id: `${sessionId}:${n}`, at: new Date(e.timestamp).toISOString(), role: user ? "user" : "assistant", text: parts.text };
  if (!user && typeof it.phase === "string") msg.phase = it.phase.slice(0, 40);
  if (user && parts.images) msg.images = parts.images;
  const list = acc.days.get(day) ?? [];
  list.push(msg);
  acc.days.set(day, list);
}

export const emptyBody = (): ParsedBody => ({ days: new Map(), unrecognised: new Map(), modelReplies: new Map(), badLines: 0 });

/** Stream one session file's body (line 1 is the head and is not re-parsed). */
export async function parseSessionFile(head: CodexHead, wantDay?: (day: string) => boolean): Promise<ParsedBody> {
  const acc = emptyBody();
  const rl = readline.createInterface({ input: createReadStream(head.file, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    n++;
    if (n === 1 || !line) continue;
    parseLine(line, n, head.sessionId, acc, wantDay);
  }
  return acc;
}

export interface CodexDayOptions {
  dir?: string;
  /** which session working folders may be read — e.g. inside a granted project and not a Gohan run folder.
   *  Decided on the head alone; a rejected session's body is never opened. */
  accept: (cwd: string) => boolean;
}

/** All of the user's own Codex conversations on one local day, split per session. */
export async function codexDay(day: string, o: CodexDayOptions): Promise<CodexDay> {
  const out: CodexDay = { date: day, sessions: [], skipped: [], warnings: [] };
  // a file that has events on `day` was written on or after that day's start (minus a margin for clock/TZ edges)
  const since = new Date(new Date(`${day}T00:00:00`).getTime() - 60 * 60 * 1000);
  let files: string[];
  try {
    files = await listSessionFiles(o.dir ?? codexSessionsDir(), since);
  } catch (e: any) {
    out.warnings.push(`codex sessions: ${String(e?.code ?? e?.message ?? e).slice(0, 80)}`);
    return out;
  }
  for (const file of files) {
    const r = await readHead(file);
    if ("skip" in r) {
      out.skipped.push(r.skip);
      continue;
    }
    if (!o.accept(r.head.cwd)) continue; // outside every granted project: not opened further, not a problem
    let body: ParsedBody;
    try {
      body = await parseSessionFile(r.head, (d) => d === day);
    } catch (e: any) {
      out.skipped.push({ file, reason: "unreadable", detail: String(e?.code ?? e?.message ?? e).slice(0, 80) });
      continue;
    }
    if (body.badLines) out.warnings.push(`${path.basename(file)}: ${body.badLines} line(s) were not JSON`);
    const msgs = body.days.get(day) ?? [];
    const unknown = body.unrecognised.get(day) ?? 0;
    if (!msgs.length && (unknown || (body.modelReplies.get(day) ?? 0) > 0)) {
      // the session clearly talked on this day, but not in a shape we parse: report, don't return a quiet day
      out.skipped.push({ file, reason: "unrecognised-messages", detail: unknown ? `${unknown} message(s) in an unknown shape` : "messages only in a format not read" });
      continue;
    }
    if (unknown) out.warnings.push(`${path.basename(file)}: ${unknown} message(s) in an unknown shape were skipped`);
    if (!msgs.length) continue;
    msgs.sort((a, b) => a.at.localeCompare(b.at));
    out.sessions.push({ head: r.head, day, start: msgs[0]!.at, end: msgs[msgs.length - 1]!.at, messages: msgs });
  }
  out.sessions.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}
