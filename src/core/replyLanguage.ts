import path from "node:path";
import { readJsonStrict, writeJsonAtomic } from "./jsonFile";

// docs/gohan/59 §5.1 (2a): the reply language — 跟着我 (default) / 中文 / 英文. The author changes it with one sentence
// ("用英文跟我聊吧", "说中文吧", "跟着我说"); the model calls set_reply_language. Kept in the data folder next to the other
// local settings (connections.json, setup.json), so it survives a restart. Speech recognition is NOT changed here (2b).

export type ReplyLang = "follow" | "zh" | "en";
export const REPLY_LANGS: readonly ReplyLang[] = ["follow", "zh", "en"];
export const isReplyLang = (x: unknown): x is ReplyLang => typeof x === "string" && (REPLY_LANGS as readonly string[]).includes(x);
/** the small label on the conversation page: 「回复：跟着我 / 中文 / 英文」 */
export const REPLY_LANG_LABEL: Record<ReplyLang, string> = { follow: "跟着我", zh: "中文", en: "英文" };
export const replyLangFile = (dataDir: string) => path.join(dataDir, "reply-language.json");

export interface ReplyLangStore {
  get(): Promise<ReplyLang>;
  set(mode: ReplyLang): Promise<void>;
}

/** The file store. Missing or unreadable → 跟着我 (an unreadable file is left as it is until the author changes the mode). */
export class FileReplyLang implements ReplyLangStore {
  private cached: ReplyLang | null = null;
  constructor(private readonly file: string) {}
  async get(): Promise<ReplyLang> {
    if (this.cached) return this.cached;
    const rec = await readJsonStrict<{ mode?: unknown }>(this.file).catch(() => null);
    this.cached = isReplyLang(rec?.mode) ? rec.mode : "follow";
    return this.cached;
  }
  async set(mode: ReplyLang): Promise<void> {
    if (!isReplyLang(mode)) throw new Error(`unknown reply language: ${String(mode)}`);
    await writeJsonAtomic(this.file, { mode, at: new Date().toISOString() }, 0o600);
    this.cached = mode;
  }
}

/** No file (tests, or an Assistant built without one): starts at 跟着我. */
export class MemoryReplyLang implements ReplyLangStore {
  constructor(private mode: ReplyLang = "follow") {}
  async get() { return this.mode; }
  async set(mode: ReplyLang) { if (!isReplyLang(mode)) throw new Error(`unknown reply language: ${String(mode)}`); this.mode = mode; }
}

/** The line every turn carries in the context (59 §5.1: the model is told the current mode). */
export function replyLangLine(mode: ReplyLang): string {
  if (mode === "zh") return "Reply language: Chinese (the author set it) — reply in Chinese even when the author speaks English, until they ask to switch.";
  if (mode === "en") return "Reply language: English (the author set it) — reply in English even when the author speaks Chinese, until they ask to switch.";
  return "Reply language: follow the author (default) — reply in the language the author just used.";
}

/** Azure SSML xml:lang (and the system voice's utterance.lang) for a mode — only 英文 changes it; the rest stay zh-CN. */
export const speechLang = (mode: ReplyLang) => (mode === "en" ? "en-US" : "zh-CN");
