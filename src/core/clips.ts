import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { readStore, updateStore, type StoreOpts } from "./jsonFile";
import { displayHost } from "./mail";
import { parseInWorker, stripHeavy, TEXT_CAP, type Parsed } from "./web";

// PLAN_BROWSER P4 (§16–§17, approved 2026-11-01) — pages the author sends from their own Chrome with our extension
// (tools/chrome-clip): the logged-in view of 知乎 / 小红书 / LinkedIn …, only on the author's click in the popup.
//   - pairing: a 6-digit code the author starts on the assistant page (5 min, single use, 5 tries per code, 20 per
//     hour) → a random token the server keeps only as a SHA-256, bound to the extension's origin;
//   - the two extension routes check Origin + token from the HEADERS before reading a capped body;
//   - clips live in memory only (≤ 10, 1 hour); the raw HTML is dropped after parsing;
//   - the model has no tool for clips: the author's click moves one into a conversation.

export const CLIP_ROUTES = new Set(["/api/clip", "/api/clip/pair"]);
export const CLIP_BODY_MAX = 6 * 1024 * 1024;
export const PAIR_BODY_MAX = 4 * 1024;
export const CLIP_TTL_MS = 60 * 60 * 1000;
export const CLIP_MAX = 10;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const CODE_TRIES = 5;
export const PAIR_FAILS_PER_HOUR = 20;
export const CLIPS_PER_HOUR = 30;
export const EXT_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

// ---- pairing ----
type PairFile = { origin: string; tokenHash: string; at: string } | null;
export const CLIP_PAIR: StoreOpts<PairFile> = { name: "Chrome 配对", mode: 0o600, fallback: () => null,
  guard: (x: any): x is PairFile => x === null || (!!x && typeof x.origin === "string" && EXT_ORIGIN.test(x.origin) && typeof x.tokenHash === "string" && /^[0-9a-f]{64}$/.test(x.tokenHash) && typeof x.at === "string") };
export class ClipPairing {
  private code: { code: string; until: number; tries: number } | null = null;
  private fails: number[] = [];
  private paired: PairFile | undefined;
  constructor(private readonly file: string, private readonly expectedOrigin: () => string | null = () => null, private readonly now: () => number = Date.now) {}
  private async load(): Promise<PairFile> {
    this.paired = await readStore(this.file, CLIP_PAIR);
    return this.paired;
  }
  /** The author's click on 「连接 Chrome 扩展」 (a cookie route). */
  start(): { code: string; expiresAt: number } {
    this.code = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), until: this.now() + CODE_TTL_MS, tries: 0 };
    return { code: this.code.code, expiresAt: this.code.until };
  }
  codeOpen(): boolean { return !!this.code && this.code.until > this.now(); }
  /** May this origin talk to us at all (CORS + routes)? The paired one; any extension only while a code is open. */
  async originAllowed(origin: string | undefined, forPairing: boolean): Promise<boolean> {
    if (!origin || !EXT_ORIGIN.test(origin)) return false;
    const want = this.expectedOrigin();
    if (want && origin !== want) return false;
    if (forPairing) return this.codeOpen();
    const p = await this.load();
    return !!p && p.origin === origin;
  }
  async pair(code: string, origin: string): Promise<{ token: string } | { error: string; status: number }> {
    await this.load(); // never overwrite a damaged authorization record
    if (!EXT_ORIGIN.test(origin) || (this.expectedOrigin() && origin !== this.expectedOrigin())) return { error: "扩展身份不匹配", status: 403 };
    const t = this.now();
    this.fails = this.fails.filter((x) => x > t - 3_600_000);
    if (this.fails.length >= PAIR_FAILS_PER_HOUR) return { error: "试错太多次了，一小时后再连", status: 429 };
    if (!this.code || this.code.until <= t) { this.code = null; return { error: "配对码过期了，请在助理里重新点「连接 Chrome 扩展」", status: 410 }; }
    if (!same(String(code ?? "").trim(), this.code.code)) {
      this.fails.push(t);
      if (++this.code.tries >= CODE_TRIES) this.code = null;
      return { error: this.code ? "配对码不对" : "配对码错太多次，已作废，请重新获取", status: 403 };
    }
    this.code = null; // single use
    const token = randomBytes(32).toString("hex");
    this.paired = await updateStore(this.file, CLIP_PAIR, () => ({ origin, tokenHash: sha(token), at: new Date(t).toISOString() }));
    return { token };
  }
  async check(token: string, origin: string): Promise<boolean> {
    const p = await this.load();
    return !!p && same(p.origin, origin) && same(p.tokenHash, sha(String(token ?? "")));
  }
  async status(): Promise<{ paired: boolean; at: string | null }> { const p = await this.load(); return { paired: !!p, at: p?.at ?? null }; }
  async disconnect() { this.paired = await updateStore(this.file, CLIP_PAIR, () => null); this.code = null; }
}

/** CORS for the two extension routes: exactly that origin, no credentials, POST + two headers. */
export function corsHeaders(origin: string): Record<string, string> {
  return { "access-control-allow-origin": origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600", vary: "Origin" };
}

/** Read a body with a hard byte cap — the request is destroyed past it (review #6). */
export function readCapped(req: http.IncomingMessage, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > cap) { req.destroy(); return reject(Object.assign(new Error("too big"), { status: 413 })); }
    const parts: Buffer[] = []; let n = 0;
    req.on("data", (c: Buffer) => { n += c.length; if (n > cap) { req.destroy(); reject(Object.assign(new Error("too big"), { status: 413 })); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

// ---- clips ----
export interface ClipIn { action: "read" | "save"; url: string; title: string; html: string; text: string; selection: string; onlySelection: boolean }
export interface Clip { id: string; at: number; action: "read" | "save"; url: string; title: string; site: string; text: string; private: boolean; truncated: boolean; claimed: boolean }
const PRIVATE_HOSTS = /(^|\.)(mail\.google\.com|outlook\.(live|office)\.com|mail\.qq\.com|mail\.163\.com|web\.whatsapp\.com|wx\.qq\.com|web\.wechat\.com|app\.slack\.com|messages\.google\.com|.*bank.*|paypal\.com|alipay\.com|pay\..*)$/i;
const PRIVATE_PATH = /(^|\/)(inbox|messages?|messaging|chat|dm|direct|settings|account|billing|notifications)(\/|$)/i;
export function privatePage(url: string): boolean {
  try { const u = new URL(url); return /^accounts?\./i.test(u.hostname) || PRIVATE_HOSTS.test(u.hostname) || PRIVATE_PATH.test(u.pathname); } catch { return false; }
}
/** What the log and a saved doc keep of a clip's URL: origin + path (no query, no fragment — review #9). */
export function clipSource(url: string): string { try { const u = new URL(url); return u.origin + u.pathname; } catch { return ""; } }

export function validClip(body: any): ClipIn | { error: string } {
  const action = body?.action === "save" ? "save" : body?.action === "read" ? "read" : null;
  if (!action) return { error: "action must be read or save" };
  let u: URL;
  try { u = new URL(String(body.url ?? "")); } catch { return { error: "bad url" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "只能发普通网页" };
  if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return { error: "这是助理自己的页面" };
  return { action, url: u.href, title: String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300), html: String(body.html ?? ""), text: String(body.text ?? "").slice(0, TEXT_CAP), selection: String(body.selection ?? "").slice(0, 20_000), onlySelection: body.onlySelection === true };
}

/** Clip → readable text. The author SEES this page: no "too short / JS shell" refusals (review #7); Readability when it
 * found an article, else the page's visible text. The raw HTML is not kept. */
export async function clipText(c: ClipIn, parse: typeof parseInWorker = parseInWorker): Promise<{ title: string; site: string; text: string; truncated: boolean }> {
  const host = displayHost(c.url);
  if (c.onlySelection && c.selection.trim()) return { title: c.title || host, site: host, text: c.selection.trim(), truncated: false };
  let p: Parsed | null = null;
  if (c.html) { try { p = await parse(stripHeavy(c.html), c.url); } catch { p = null; } }
  const visible = c.text.replace(/\n{3,}/g, "\n\n").trim();
  const article = p?.readable && p.text.length >= 500 ? p.text : "";
  const text = article || visible || p?.text || "";
  return { title: c.title || p?.title || host, site: p?.site || host, text: text.slice(0, TEXT_CAP), truncated: text.length > TEXT_CAP };
}

export class ClipInbox extends EventEmitter {
  private clips: Clip[] = [];
  private hits: number[] = [];
  constructor(private readonly now: () => number = Date.now) { super(); }
  /** ≤ 30 clips an hour from the extension. */
  rateOk(): boolean { const t = this.now(); this.hits = this.hits.filter((x) => x > t - 3_600_000); if (this.hits.length >= CLIPS_PER_HOUR) return false; this.hits.push(t); return true; }
  private prune() { const t = this.now(); this.clips = this.clips.filter((c) => c.at > t - CLIP_TTL_MS && !c.claimed); }
  add(c: Omit<Clip, "id" | "at" | "claimed">): Clip {
    this.prune();
    const clip: Clip = { ...c, id: "c_" + randomBytes(8).toString("hex"), at: this.now(), claimed: false };
    this.clips.push(clip);
    while (this.clips.length > CLIP_MAX) { const old = this.clips.shift()!; this.emit("event", { type: "gone", id: old.id }); }
    this.emit("event", { type: "clip", ...summary(clip) });
    return clip;
  }
  list() { this.prune(); return this.clips.map(summary); }
  /** The first page that claims a clip gets it; it leaves the inbox (other pages drop the card). */
  claim(id: string): Clip | null {
    this.prune();
    const c = this.clips.find((x) => x.id === id);
    if (!c) return null;
    c.claimed = true;
    this.clips = this.clips.filter((x) => x !== c);
    this.emit("event", { type: "gone", id });
    return c;
  }
  discard(id: string): boolean { const n = this.clips.length; this.clips = this.clips.filter((x) => x.id !== id); if (n !== this.clips.length) { this.emit("event", { type: "gone", id }); return true; } return false; }
  /** ⌘. — stop everything forgets every clip. */
  clear() { for (const c of this.clips) this.emit("event", { type: "gone", id: c.id }); this.clips = []; }
}
export const summary = (c: Clip) => ({ id: c.id, action: c.action, title: c.title, host: displayHost(c.url), private: c.private, at: c.at, chars: c.text.length });
