import { taint, type SessionState } from "./actions";
import { fromOwnWords } from "./search";
import { TEXT_CAP, type WebPage } from "./web";
import type { PdfText } from "./pdfText";

// PLAN_CLOUD_DOCS (v2, approved 2026-11-02) — P1: search and read what the author already has in Notion (a personal
// access token, the whole workspace) and Google Docs (drive.readonly). Everything read is other people's text:
// an untrusted block, taint + readPrivate (§4.1). One request function per service with an allowlist (§4.3): P1 can
// only search and read.

export type Service = "notion" | "gdocs";
export const SERVICE_LABEL: Record<Service, string> = { notion: "Notion", gdocs: "Google 文档" };
export const NOTION_VERSION = "2026-03-11";
export const MAX_HITS = 8;
/** 16 §5 team folders: every limit, when reached, is said in the result (never a silent drop). */
export const DRIVE_LIMITS = { folders: 200, depth: 20, pdfBytes: 20 * 1_048_576, sheets: 20, rows: 2_000, idsPerQuery: 30, changes: 500, pages: 10 };
const SHEET_LIMIT = DRIVE_LIMITS.sheets;

// ---- 1. the allowlists (every other method / path is refused before any request) ----
const NID = "[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}";
const NOTION_ALLOW: [string, RegExp][] = [
  ["POST", /^\/v1\/search$/],
  ["GET", new RegExp(`^/v1/pages/${NID}$`)],
  ["GET", new RegExp(`^/v1/pages/${NID}/markdown$`)],
  ["GET", new RegExp(`^/v1/users/(me|${NID})$`)],
];
const GID = "[A-Za-z0-9_-]{10,200}";
// 16 §13 B19: every Drive / Sheets request names its query parameters, and each one must match — a path allowed
// with an unexpected parameter (e.g. `alt=media` on a list, `uploadType`) is refused before it is sent.
type Params = Record<string, RegExp>;
const FIELDS = /^[A-Za-z0-9_(),./ ]{1,1000}$/, TRUE = /^true$/, PAGE = /^\d{1,4}$/, TOKEN = /^[\x21-\x7e]{1,2000}$/;
const LIST_PARAMS: Params = { q: /^[\s\S]{1,8000}$/, orderBy: /^(modifiedTime desc|name)$/, pageSize: PAGE, pageToken: TOKEN, fields: FIELDS, supportsAllDrives: TRUE, includeItemsFromAllDrives: TRUE, corpora: /^(user|allDrives)$/ };
const DRIVE_ALLOW: [string, RegExp, Params][] = [
  ["GET", /^\/drive\/v3\/files$/, LIST_PARAMS],
  ["GET", new RegExp(`^/drive/v3/files/${GID}$`), { fields: FIELDS, supportsAllDrives: TRUE, alt: /^media$/ }],
  ["GET", new RegExp(`^/drive/v3/files/${GID}/export$`), { mimeType: /^text\/(markdown|plain)$/ }],
  ["GET", /^\/drive\/v3\/drives$/, { pageSize: PAGE, pageToken: TOKEN, fields: FIELDS }],
  // Sheets (its own host, sheets.googleapis.com — chosen by driveTransport from this prefix only)
  ["GET", new RegExp(`^/v4/spreadsheets/${GID}$`), { fields: FIELDS }],
  ["GET", new RegExp(`^/v4/spreadsheets/${GID}/values:batchGet$`), { ranges: /^'[^\n]{1,300}'![0-9]{1,6}:[0-9]{1,6}$/, majorDimension: /^ROWS$/, valueRenderOption: /^FORMATTED_VALUE$/ }],
];
const allowed = (list: [string, RegExp][], method: string, p: string) => list.some(([m, re]) => m === method && re.test(p));
export const notionAllowed = (method: string, p: string) => allowed(NOTION_ALLOW, method, p);
/** Path (and, when given, every query parameter and value) on the Drive read allowlist. */
export function driveAllowed(method: string, p: string, query?: Query): boolean {
  const e = DRIVE_ALLOW.find(([m, re]) => m === method && re.test(p));
  if (!e) return false;
  for (const [k, v] of Object.entries(query ?? {})) {
    const re = Object.prototype.hasOwnProperty.call(e[2], k) ? e[2][k] : undefined;
    const vals = Array.isArray(v) ? v : [v];
    if (!re || (Array.isArray(v) && k !== "ranges") || vals.length > SHEET_LIMIT || vals.some((x) => typeof x !== "string" || !re.test(x))) return false;
  }
  return true;
}
/** The Drive read guard: path, parameters and values on the allowlist, or refused before anything is sent. */
export const driveGuard = (t: Transport): Transport => guard(t, driveAllowed, "Drive");
export class CloudError extends Error { constructor(readonly code: string, msg: string) { super(msg); } }

/** A query: a repeated parameter (Sheets `ranges`) is an array. */
export type Query = Record<string, string | string[]>;
export function queryString(q: Query): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) for (const x of Array.isArray(v) ? v : [v]) u.append(k, x);
  return u.toString();
}
/** `binary`: the body comes back as `bytes` (not text), refused past `maxBytes`, with the longer download timeout. */
export interface TransportOpts { query?: Query; body?: unknown; raw?: { body: string; contentType: string }; signal?: AbortSignal; binary?: { maxBytes: number } }
/** The raw transport (real HTTPS, or a fixture in tests / data copies). Never called except through `guard`. */
export interface Transport { (method: string, p: string, o: TransportOpts): Promise<{ status: number; text: string; bytes?: Buffer }> }
export const TIMEOUT_MS = 20_000, DOWNLOAD_TIMEOUT_MS = 60_000;
const tooBig = (max: number) => new CloudError("too_big", `文件太大了（超过 ${Math.round(max / 1_048_576)} MB），读不了`);
/** Read a response body as bytes, stopping (and aborting) once it passes `max`. */
async function readCapped(r: Response, max: number, abort: () => void): Promise<Buffer> {
  const len = Number(r.headers.get("content-length"));
  if (Number.isFinite(len) && len > max) { abort(); throw tooBig(max); }
  const chunks: Buffer[] = [];
  let n = 0;
  if (!r.body) return Buffer.alloc(0);
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { abort(); await reader.cancel().catch(() => {}); throw tooBig(max); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
function bodyOf(o: Parameters<Transport>[2]): { headers: Record<string, string>; body?: string } {
  if (o.raw) return { headers: { "content-type": o.raw.contentType }, body: o.raw.body };
  if (o.body !== undefined) return { headers: { "content-type": "application/json" }, body: JSON.stringify(o.body) };
  return { headers: {} };
}
function guard(t: Transport, ok: (m: string, p: string, q?: Query) => boolean, svc: string): Transport {
  return (method, p, o) => {
    if (!ok(method, p, o.query)) return Promise.reject(new CloudError("not_allowed", `${svc}: ${method} ${p} is not allowed`));
    return t(method, p, o);
  };
}
async function json(t: Transport, method: string, p: string, o: Parameters<Transport>[2] = {}): Promise<any> {
  const r = await t(method, p, o);
  if (r.status === 401 || r.status === 403) throw new CloudError("auth", r.status === 401 ? "连接失效了，要重新连接" : "没有权限读这个");
  if (r.status === 404) throw new CloudError("missing", "找不到这一页（可能被删了，或没有权限）");
  if (r.status === 429) throw new CloudError("rate", "请求太快了，过一会儿再试");
  if (r.status >= 400) throw new CloudError("http", `出错了（${r.status}）`);
  try { return JSON.parse(r.text); } catch { throw new CloudError("http", "返回的内容看不懂"); }
}

export function notionTransport(token: () => Promise<string | null>, f: typeof fetch = fetch): Transport {
  return async (method, p, o) => {
    const t = await token();
    if (!t) throw new CloudError("auth", "Notion 还没连接（在设置里连接）");
    const signal = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    const b = bodyOf(o);
    const r = await f(`https://api.notion.com${p}`, { method, headers: { authorization: `Bearer ${t}`, "notion-version": NOTION_VERSION, ...b.headers }, ...(b.body !== undefined ? { body: b.body } : {}), signal });
    return { status: r.status, text: await r.text() };
  };
}
export function driveTransport(accessToken: (force?: boolean) => Promise<string>, f: typeof fetch = fetch): Transport {
  return async (method, p, o) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await accessToken(attempt > 0);
      const stop = new AbortController();
      const timeout = AbortSignal.timeout(o.binary ? DOWNLOAD_TIMEOUT_MS : TIMEOUT_MS);
      const signal = AbortSignal.any([stop.signal, timeout, ...(o.signal ? [o.signal] : [])]);
      // the Sheets API lives on its own host; only its path prefix goes there (the guard decides which paths exist)
      const host = p.startsWith("/v4/spreadsheets/") ? "https://sheets.googleapis.com" : "https://www.googleapis.com";
      const url = `${host}${p}${o.query ? "?" + queryString(o.query) : ""}`;
      const b = bodyOf(o);
      const r = await f(url, { method, headers: { authorization: `Bearer ${t}`, ...b.headers }, ...(b.body !== undefined ? { body: b.body } : {}), signal });
      if (r.status === 401 && attempt === 0) continue;
      if (o.binary && r.status < 400) return { status: r.status, text: "", bytes: await readCapped(r, o.binary.maxBytes, () => stop.abort()) };
      return { status: r.status, text: await r.text() };
    }
    return { status: 401, text: "" };
  };
}

// ---- 2. what a hit is, and who wrote it (a label, never trust — §4.1) ----
export interface CloudHit { handle: string; service: Service; id: string; title: string; edited: string; url: string; owner: string; others: boolean;
  /** a Drive hit: its type and last modifier (`folder` is not filled by the whole-account search — F6) */ mime?: string; folder?: string; modifiedBy?: string }
export interface CloudBox { seq: number; hits: CloudHit[] }
export function cloudBox(s: SessionState): CloudBox { const m = s as SessionState & { cloud?: CloudBox }; return (m.cloud ??= { seq: 0, hits: [] }); }

/** A Drive query value: `\` and `'` escaped, so the model's words can't add clauses (§2). */
export function driveQuote(s: string): string { return `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`; }
export function driveOwner(f: any): { owner: string; others: boolean } {
  const parts: string[] = [];
  let others = false;
  if (f.ownedByMe) {
    parts.push("你的文档");
    if (f.lastModifyingUser && f.lastModifyingUser.me === false) { parts.push(`最后由 ${f.lastModifyingUser.displayName || "别人"} 改过`); others = true; }
    if (f.shared) parts.push("已共享");
  } else {
    others = true;
    parts.push(f.sharingUser?.displayName ? `别人分享给你的：${f.sharingUser.displayName}` : `别人的：${f.owners?.[0]?.displayName || "不知道是谁"}`);
    if (!f.viewedByMeTime) parts.push("从没打开过");
  }
  return { owner: parts.join(" · "), others };
}
export function notionTitle(p: any): string {
  for (const v of Object.values(p?.properties ?? {}) as any[]) if (v?.type === "title") return (v.title ?? []).map((x: any) => x.plain_text ?? x.text?.content ?? "").join("").trim();
  return "";
}
export function notionOwner(p: any, me: string | null, name: (id: string) => string): { owner: string; others: boolean } {
  const by = p?.created_by?.id, last = p?.last_edited_by?.id;
  const parts: string[] = [];
  let others = false;
  if (me && by === me) parts.push("你写的");
  else { parts.push(`别人写的${by ? "：" + name(by) : ""}`); others = true; }
  if (me && last && last !== me && last !== by) { parts.push(`最后由 ${name(last)} 改过`); others = true; }
  if (p?.public_url) { parts.push("已公开发布"); others = true; }
  return { owner: parts.join(" · "), others };
}

// ---- 3. cleaning what comes back ----
/** Notion's Markdown v1 returns tables as HTML: turn them into text rows (the reader never renders HTML). */
export function notionTablesToText(md: string): string {
  return md.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, inner: string) => {
    const rows = [...inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()));
    return rows.map((r) => `| ${r.join(" | ")} |`).join("\n");
  });
}
/** Inline images (base64) and reference-style image definitions out BEFORE the cap (review #8). */
export function stripImages(md: string): string {
  return md.replace(/!\[[^\]]*\]\(data:[^)]*\)/g, "[图片]").replace(/data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[图片]").replace(/^\s*\[[^\]]+\]:\s*<?data:[^\n]*$/gim, "");
}
export function cleanText(md: string, service: Service): { text: string; truncated: boolean } {
  let t = stripImages(service === "notion" ? notionTablesToText(md) : md).replace(/\n{3,}/g, "\n\n").trim();
  const truncated = t.length > TEXT_CAP;
  if (truncated) t = t.slice(0, TEXT_CAP);
  return { text: t, truncated };
}

// ---- 4. the tainted-session search check (review #6): the author's own words, or at least the service name ----
const SERVICE_WORDS: Record<Service, RegExp> = { notion: /notion/i, gdocs: /google\s*(文档|docs?|云端硬盘|drive)|谷歌\s*(文档|云端硬盘)|云端硬盘|google\s*drive|团队(的)?(资料|文件夹|文档|文件)/i };
export function searchAllowed(query: string, service: Service | "both", s: Pick<SessionState, "tainted">, utterance: string): boolean {
  if (!s.tainted) return true;
  if (query.trim() && fromOwnWords(query, utterance).ok) return true;
  const svcs: Service[] = service === "both" ? ["notion", "gdocs"] : [service];
  return svcs.every((x) => SERVICE_WORDS[x].test(utterance));
}

// ---- 5. Drive types (16 §13 B19) and the optional team folders (16 §5, B20) ----
// F6 (author, 2026-11-11, docs/gohan/19 last section): search and read cover everything her account can see, shared
// drives included. Team folders no longer limit anything; they are only bound to project cards for the nightly change
// feed (changedSince / rootFolderId).
export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
/** The types search lists. `read: false` = listed, but reading says plainly it can't yet (B19). */
export const DRIVE_TYPES: Record<string, { label: string; read: boolean }> = {
  "application/vnd.google-apps.document": { label: "Google 文档", read: true },
  "application/vnd.google-apps.spreadsheet": { label: "Google 表格", read: true },
  "application/vnd.google-apps.presentation": { label: "Google 幻灯片", read: true },
  "application/pdf": { label: "PDF", read: true },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { label: "Word", read: false },
  "application/msword": { label: "Word", read: false },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { label: "Excel", read: false },
  "application/vnd.ms-excel": { label: "Excel", read: false },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": { label: "PowerPoint", read: false },
  "application/vnd.ms-powerpoint": { label: "PowerPoint", read: false },
};
const DOC_MIME = "application/vnd.google-apps.document";
const TYPE_CLAUSE = `(${Object.keys(DRIVE_TYPES).map((m) => `mimeType='${m}'`).join(" or ")})`;
const ALL_DRIVES = { supportsAllDrives: "true", includeItemsFromAllDrives: "true", corpora: "allDrives" } as const;
const HIT_FIELDS = "id,name,mimeType,parents,modifiedTime,ownedByMe,owners(displayName),lastModifyingUser(displayName,me),sharingUser(displayName),shared,viewedByMeTime,webViewLink,size";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A folder from a pasted link (drive.google.com/drive/folders/<id>, …/u/0/folders/<id>, open?id=<id>) or a bare id. */
export function folderIdFromLink(s: string): string | null {
  const t = String(s ?? "").trim();
  if (new RegExp(`^${GID}$`).test(t)) return t;
  let u: URL;
  try { u = new URL(t); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== "drive.google.com") return null;
  const m = u.pathname.match(new RegExp(`^/drive/(?:u/\\d+/)?folders/(${GID})/?$`));
  if (m) return m[1]!;
  const id = u.searchParams.get("id");
  return u.pathname === "/open" && id && new RegExp(`^${GID}$`).test(id) ? id : null;
}
const chunks = <T>(xs: T[], n: number): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const inParents = (ids: string[]) => `(${ids.map((id) => `${driveQuote(id)} in parents`).join(" or ")})`;
/** One spreadsheet's values → text, one `## sheet` block each; cells on one line. */
export function sheetsToText(sheets: { title: string; rows: string[][] }[]): string {
  return sheets.map((x) => `## ${x.title}\n${x.rows.map((r) => `| ${r.map((c) => String(c ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()).join(" | ")} |`).join("\n") || "（空表）"}`).join("\n\n");
}
/** What changed in the bound team folders since a time (16 §13 B20 — metadata only, the caller marks it untrusted). */
export interface DriveChange { fileId: string; name: string; folderId: string; folder: string;
  /** the chosen (top-level, team-folders.json) folder this file is under — S8 keys `drive:<rootFolderId>` on it */ rootFolderId: string; modifiedTime: string; modifiedBy: string; mime: string; type: string; url: string }
export interface Scope { ids: Set<string>; names: Map<string, string>; notes: string[]; /** folder id → the chosen folder it was reached from */ roots: Map<string, string> }

// ---- 6. the service ----
export interface CloudDeps { notion?: Transport | null; drive?: Transport | null; now?: () => Date;
  /** The team folders bound to project cards (team-folders.json). Used ONLY by the nightly change feed (changedSince,
   *  B20); search and read never look at them (F6). */
  driveFolders?: () => string[] | null;
  /** the PDF reader (pdfText.ts pdfReader) for PDFs */
  pdf?: ((bytes: Buffer, signal?: AbortSignal) => Promise<PdfText>) | null }
export class CloudDocs {
  private names = new Map<string, string>();
  private me: string | null | undefined;
  constructor(private readonly deps: () => CloudDeps) {}
  private n() { const t = this.deps().notion; return t ? guard(t, notionAllowed, "Notion") : null; }
  private d() { const t = this.deps().drive; return t ? driveGuard(t) : null; }
  available(): Service[] { return [this.deps().notion && "notion", this.deps().drive && "gdocs"].filter(Boolean) as Service[]; }

  /** The Notion person behind the token (a PAT's bot owner). */
  async notionMe(signal?: AbortSignal): Promise<{ person: string | null; workspace: string }> {
    const t = this.n();
    if (!t) throw new CloudError("auth", "Notion 还没连接");
    const u = await json(t, "GET", "/v1/users/me", { signal });
    const person = u?.bot?.owner?.type === "user" ? (u.bot.owner.user?.id ?? null) : null;
    this.me = person;
    return { person, workspace: String(u?.bot?.workspace_name ?? "") };
  }
  private async notionName(id: string, signal?: AbortSignal): Promise<string> {
    if (this.names.has(id)) return this.names.get(id)!;
    let name = "别人";
    try { const u = await json(this.n()!, "GET", `/v1/users/${id}`, { signal }); name = String(u?.name || "别人"); } catch { /* the user-info capability may be off */ }
    this.names.set(id, name);
    return name;
  }

  /** `shared` is accepted for the existing tool schema and ignored: since F6 nothing is hidden for being never opened. */
  async search(s: SessionState, service: Service | "both", query: string, o: { shared?: boolean; signal?: AbortSignal } = {}): Promise<{ hits: CloudHit[]; notes: string[] }> {
    const box = cloudBox(s);
    const notes: string[] = [];
    const out: CloudHit[] = [];
    const q = String(query ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
    const want: Service[] = service === "both" ? ["notion", "gdocs"] : [service];
    for (const svc of want) {
      try {
        if (svc === "notion") {
          const t = this.n();
          if (!t) { notes.push("Notion 还没连接"); continue; }
          if (this.me === undefined) await this.notionMe(o.signal);
          const r = await json(t, "POST", "/v1/search", { body: { ...(q ? { query: q } : {}), filter: { property: "object", value: "page" }, sort: { direction: "descending", timestamp: "last_edited_time" }, page_size: MAX_HITS }, signal: o.signal });
          for (const p of (r?.results ?? []).slice(0, MAX_HITS)) {
            if (p?.in_trash) continue;
            const names = new Map<string, string>();
            for (const id of [p?.created_by?.id, p?.last_edited_by?.id]) if (id && id !== this.me) names.set(id, await this.notionName(id, o.signal));
            const ow = notionOwner(p, this.me ?? null, (id) => names.get(id) ?? "别人");
            out.push({ handle: "", service: "notion", id: String(p.id), title: notionTitle(p) || "（没有标题）", edited: String(p.last_edited_time ?? ""), url: String(p.url ?? ""), ...ow });
          }
          if (q && !(r?.results ?? []).length) notes.push("Notion 只能按标题搜，标题里没有这些词");
        } else {
          const t = this.d();
          if (!t) { notes.push("Google 云端硬盘还没连接（在「设置 · 连接的服务」里添加「云端硬盘」）"); continue; }
          out.push(...(await this.driveSearch(t, q, notes, o.signal)));
        }
      } catch (e) {
        if (e instanceof CloudError) notes.push(`${SERVICE_LABEL[svc]}：${e.message}`);
        else throw e;
      }
    }
    for (const h of out) h.handle = `${h.service === "notion" ? "n" : "g"}${++box.seq}`;
    box.hits = out; // only the latest search can be read by handle
    if (out.length) taint(s, `${out[0]!.service}: search results (titles by others)`);
    s.readPrivate = true;
    return { hits: out, notes };
  }

  hit(s: SessionState, handle: string): CloudHit | undefined { return cloudBox(s).hits.find((h) => h.handle === String(handle ?? "").trim().toLowerCase()); }

  /** Read one hit of the latest search → a page (the caller stores it with storePage, kind = service). */
  async read(h: CloudHit, signal?: AbortSignal): Promise<Omit<WebPage, "handle" | "turn">> {
    const readAt = (this.deps().now?.() ?? new Date()).toISOString();
    let raw = "";
    if (h.service === "notion") {
      const t = this.n();
      if (!t) throw new CloudError("auth", "Notion 还没连接");
      const m = await json(t, "GET", `/v1/pages/${h.id}/markdown`, { signal });
      raw = String(m?.markdown ?? "");
      if (!raw.trim()) raw = "（这一页只有属性，没有正文）";
      else if (m?.truncated) raw += "\n\n（Notion 只给了这一页的前面一部分）";
    } else {
      const t = this.d();
      if (!t) throw new CloudError("auth", "Google 文档还没连接");
      const x = await this.driveRead(t, h, signal);
      raw = x.raw; h = { ...h, ...x.hit };
    }
    const c = cleanText(raw, h.service);
    return { url: h.url, finalUrl: h.url, title: h.title, site: SERVICE_LABEL[h.service], byline: h.owner, text: c.text, truncated: c.truncated, readAt, kind: h.service, others: h.others };
  }

  // ---- Drive: the whole account (F6), and the optional team folders for the nightly change feed (16 §5, B20) ----
  /** The bound team folders (for changedSince / scope only). */
  folders(): string[] { return [...new Set((this.deps().driveFolders?.() ?? []).filter((x) => new RegExp(`^${GID}$`).test(x)))]; }

  /** A pasted folder, checked: it exists, is a folder, isn't in the trash (for binding to a card; reads the name). */
  async describeFolder(id: string, signal?: AbortSignal): Promise<{ id: string; name: string; driveId: string | null }> {
    const t = this.d();
    if (!t) throw new CloudError("auth", "Google 云端硬盘还没连接");
    const f = await json(t, "GET", `/drive/v3/files/${id}`, { query: { fields: "id,name,mimeType,driveId,trashed", supportsAllDrives: "true" }, signal });
    if (f?.mimeType !== FOLDER_MIME) throw new CloudError("not_folder", "这个链接不是文件夹");
    if (f?.trashed) throw new CloudError("missing", "这个文件夹在回收站里");
    return { id: String(f.id), name: String(f.name ?? ""), driveId: f.driveId ? String(f.driveId) : null };
  }

  /** The shared drives the account can see (the picker can show where a folder lives). */
  async sharedDrives(signal?: AbortSignal): Promise<{ drives: { id: string; name: string }[]; truncated: boolean }> {
    const t = this.d();
    if (!t) throw new CloudError("auth", "Google 云端硬盘还没连接");
    const drives: { id: string; name: string }[] = [];
    let token = "";
    for (let i = 0; i < DRIVE_LIMITS.pages; i++) {
      const r = await json(t, "GET", "/drive/v3/drives", { query: { pageSize: "100", fields: "nextPageToken,drives(id,name)", ...(token ? { pageToken: token } : {}) }, signal });
      for (const d of r?.drives ?? []) drives.push({ id: String(d.id), name: String(d.name ?? "") });
      token = String(r?.nextPageToken ?? "");
      if (!token) return { drives, truncated: false };
    }
    return { drives, truncated: true };
  }

  /** All pages of one files.list (bounded); `truncated` when the bound was hit. */
  private async listAll(t: Transport, q: string, fields: string, signal?: AbortSignal, max = 1000): Promise<{ files: any[]; truncated: boolean }> {
    const files: any[] = [];
    let token = "";
    for (let i = 0; i < DRIVE_LIMITS.pages; i++) {
      const r = await json(t, "GET", "/drive/v3/files", { query: { q, fields: `nextPageToken,files(${fields})`, pageSize: "1000", orderBy: "modifiedTime desc", ...ALL_DRIVES, ...(token ? { pageToken: token } : {}) }, signal });
      files.push(...(r?.files ?? []));
      token = String(r?.nextPageToken ?? "");
      if (files.length >= max) return { files: files.slice(0, max), truncated: files.length > max || !!token };
      if (!token) return { files, truncated: false };
    }
    return { files, truncated: true };
  }

  /** The bound folders and every folder under them, for changedSince (walked each time, shortcuts never followed). */
  async scope(signal?: AbortSignal): Promise<Scope> {
    const t = this.d();
    if (!t) throw new CloudError("auth", "Google 云端硬盘还没连接");
    const ids = new Set<string>(), names = new Map<string, string>(), roots = new Map<string, string>(), notes: string[] = [];
    // the chosen folders themselves: still folders, not in the trash (their names label the hits)
    for (const id of this.folders()) {
      try {
        const f = await json(t, "GET", `/drive/v3/files/${id}`, { query: { fields: "id,name,mimeType,trashed", supportsAllDrives: "true" }, signal });
        if (f?.mimeType === FOLDER_MIME && !f.trashed) { ids.add(id); names.set(id, String(f.name ?? "")); roots.set(id, id); }
        else notes.push("有一个选定的文件夹已经不在了（被删或移到回收站），跳过了");
      } catch (e) {
        if (!(e instanceof CloudError) || e.code !== "missing") throw e;
        notes.push("有一个选定的文件夹找不到了（被删或没有权限），跳过了");
      }
    }
    let frontier = [...ids];
    for (let depth = 0; frontier.length; depth++) {
      if (depth >= DRIVE_LIMITS.depth) { notes.push(`文件夹层数超过 ${DRIVE_LIMITS.depth} 层，更深的没有搜（已截断）`); break; }
      const next: string[] = [];
      for (const part of chunks(frontier, DRIVE_LIMITS.idsPerQuery)) {
        const r = await this.listAll(t, `${inParents(part)} and mimeType='${FOLDER_MIME}' and trashed=false`, "id,name,mimeType,parents", signal, DRIVE_LIMITS.folders + 1);
        if (r.truncated) notes.push("有的文件夹里子文件夹太多，没有全部列出（已截断）");
        for (const f of r.files) {
          const id = String(f?.id ?? "");
          if (!new RegExp(`^${GID}$`).test(id) || ids.has(id)) continue;
          if (ids.size >= DRIVE_LIMITS.folders) { notes.push(`选定的文件夹里子文件夹超过 ${DRIVE_LIMITS.folders} 个，只搜了前 ${DRIVE_LIMITS.folders} 个（已截断）`); return { ids, names, notes, roots }; }
          const parent = (f.parents ?? []).find((p: string) => roots.has(p));
          ids.add(id); names.set(id, String(f.name ?? "")); roots.set(id, parent ? roots.get(parent)! : ""); next.push(id);
        }
      }
      frontier = next;
    }
    return { ids, names, notes: [...new Set(notes)], roots };
  }

  /** Files of the listed types under the scope, newest first. */
  private async scopedFiles(t: Transport, sc: Scope, extra: string, max: number, signal?: AbortSignal): Promise<{ files: any[]; truncated: boolean }> {
    const files: any[] = [];
    let truncated = false;
    for (const part of chunks([...sc.ids], DRIVE_LIMITS.idsPerQuery)) {
      const r = await this.listAll(t, `${inParents(part)} and trashed=false and ${TYPE_CLAUSE}${extra}`, HIT_FIELDS, signal, max);
      files.push(...r.files); truncated ||= r.truncated;
    }
    files.sort((a, b) => String(b?.modifiedTime ?? "").localeCompare(String(a?.modifiedTime ?? "")));
    return { files: files.slice(0, max), truncated: truncated || files.length > max };
  }

  /** F6: the whole account — My Drive, shared with her, shared drives — the listed types, newest first. Nothing is hidden
   *  for being never opened; every title is still other people's text (the caller taints, the model sees UNTRUSTED). */
  private async driveSearch(t: Transport, q: string, notes: string[], signal?: AbortSignal): Promise<CloudHit[]> {
    const clauses = ["trashed=false", TYPE_CLAUSE];
    if (q) clauses.push(`(fullText contains ${driveQuote(q)} or name contains ${driveQuote(q)})`);
    const r = await json(t, "GET", "/drive/v3/files", { query: { q: clauses.join(" and "), orderBy: "modifiedTime desc", pageSize: String(MAX_HITS + 1), fields: `nextPageToken,incompleteSearch,files(${HIT_FIELDS})`, ...ALL_DRIVES }, signal });
    const files: any[] = r?.files ?? [];
    if (files.length > MAX_HITS || r?.nextPageToken) notes.push(`云端硬盘里还有更多结果，只列了最新的 ${MAX_HITS} 个`);
    if (r?.incompleteSearch) notes.push("Google 没有搜完所有共享云端硬盘，结果可能不全");
    return files.slice(0, MAX_HITS).map((f) => {
      const type = DRIVE_TYPES[f.mimeType]?.label ?? "文件";
      const ow = driveOwner(f);
      return { handle: "", service: "gdocs" as const, id: String(f.id), title: String(f.name ?? "（没有标题）"), edited: String(f.modifiedTime ?? ""), url: String(f.webViewLink ?? ""),
        owner: `${type} · ${ow.owner}`, others: ow.others, mime: String(f.mimeType ?? ""), modifiedBy: f.lastModifyingUser?.me ? "我" : String(f.lastModifyingUser?.displayName ?? "") };
    });
  }

  /** Read one Drive hit: looked up again (type, trash, size), then by type. Any file her account can open (F6). */
  private async driveRead(t: Transport, h: CloudHit, signal?: AbortSignal): Promise<{ raw: string; hit: Partial<CloudHit> }> {
    if (!new RegExp(`^${GID}$`).test(h.id)) throw new CloudError("not_allowed", "Drive: bad id");
    const f = await json(t, "GET", `/drive/v3/files/${h.id}`, { query: { fields: `${HIT_FIELDS},trashed`, supportsAllDrives: "true" }, signal });
    if (f?.trashed) throw new CloudError("missing", "这个文件在回收站里");
    const mime = String(f?.mimeType ?? "");
    const type = DRIVE_TYPES[mime];
    if (!type) throw new CloudError("unsupported", "这种文件 Gohan 读不了（只读 Google 文档、表格、幻灯片和 PDF）");
    if (!type.read) throw new CloudError("unsupported", `这是上传的 ${type.label} 文件，Gohan 暂时读不了（这一轮只读 Google 文档、表格、幻灯片和 PDF）`);
    const hit: Partial<CloudHit> = { mime, title: String(f.name ?? h.title), modifiedBy: f.lastModifyingUser?.me ? "我" : String(f.lastModifyingUser?.displayName ?? ""), edited: String(f.modifiedTime ?? h.edited) };
    if (mime === DOC_MIME || mime === "application/vnd.google-apps.presentation") {
      const r = await t("GET", `/drive/v3/files/${h.id}/export`, { query: { mimeType: mime === DOC_MIME ? "text/markdown" : "text/plain" }, signal });
      if (r.status === 403 && /exportSizeLimitExceeded/.test(r.text)) throw new CloudError("too_big", "这份文件太大了（超过 10 MB），读不了");
      if (r.status >= 400) throw new CloudError(r.status === 404 ? "missing" : "http", r.status === 404 ? "找不到这个文件（可能被删了，或没有权限）" : `出错了（${r.status}）`);
      return { raw: r.text, hit };
    }
    if (mime === "application/vnd.google-apps.spreadsheet") return { raw: await this.readSheets(t, h.id, signal), hit };
    // PDF: bytes (bounded) → the sandboxed PDF reader
    const max = DRIVE_LIMITS.pdfBytes;
    if (Number(f.size) > max) throw tooBig(max);
    const pdf = this.deps().pdf;
    if (!pdf) throw new CloudError("unsupported", "读 PDF 的工具还没准备好");
    const r = await t("GET", `/drive/v3/files/${h.id}`, { query: { alt: "media", supportsAllDrives: "true" }, signal, binary: { maxBytes: max } });
    if (r.status >= 400 || !r.bytes) throw new CloudError("http", `出错了（${r.status}）`);
    const p = await pdf(r.bytes, signal);
    if (p.encrypted) throw new CloudError("unsupported", "这个 PDF 加了密码，读不了");
    let raw = p.text.join("\n\n").trim() || "（这个 PDF 里没有可读的文字，可能是扫描件）";
    if (p.truncated || p.read < p.pages) raw += `\n\n（PDF 共 ${p.pages} 页，只读了前 ${p.read} 页，已截断）`;
    return { raw, hit };
  }

  /** B19: every grid sheet (not only the first, which is all CSV export gives) via values:batchGet; bounded. */
  private async readSheets(t: Transport, id: string, signal?: AbortSignal): Promise<string> {
    const meta = await json(t, "GET", `/v4/spreadsheets/${id}`, { query: { fields: "sheets(properties(title,sheetType,gridProperties(rowCount)))" }, signal });
    const all = (meta?.sheets ?? []).map((x: any) => x?.properties ?? {}).filter((p: any) => (p.sheetType ?? "GRID") === "GRID" && typeof p.title === "string");
    const use = all.slice(0, DRIVE_LIMITS.sheets);
    const notes: string[] = [];
    if (all.length > use.length) notes.push(`共 ${all.length} 个工作表，只读了前 ${use.length} 个（已截断）`);
    if (!use.length) return "（这个表格里没有工作表）";
    const ranges = use.map((p: any) => `'${String(p.title).replace(/'/g, "''")}'!1:${DRIVE_LIMITS.rows}`);
    const v = await json(t, "GET", `/v4/spreadsheets/${id}/values:batchGet`, { query: { ranges, majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" }, signal });
    const vr: any[] = v?.valueRanges ?? [];
    const sheets = use.map((p: any, i: number) => {
      const rows = ((vr[i]?.values ?? []) as any[]).map((r) => (Array.isArray(r) ? r.map(String) : []));
      if (Number(p.gridProperties?.rowCount) > DRIVE_LIMITS.rows && rows.length >= DRIVE_LIMITS.rows) notes.push(`「${p.title}」超过 ${DRIVE_LIMITS.rows} 行，只读了前 ${DRIVE_LIMITS.rows} 行（已截断）`);
      return { title: String(p.title), rows };
    });
    return sheetsToText(sheets) + (notes.length ? `\n\n（${notes.join("；")}）` : "");
  }

  /** B20 (the library half): files in the bound team folders changed after `since` — metadata only, newest first. */
  async changedSince(since: string, signal?: AbortSignal): Promise<{ changes: DriveChange[]; notes: string[] }> {
    if (!ISO.test(since)) throw new CloudError("not_allowed", "since must be an ISO time");
    const t = this.d();
    if (!t) throw new CloudError("auth", "Google 云端硬盘还没连接");
    if (!this.folders().length) return { changes: [], notes: ["还没有选定团队文件夹"] };
    const sc = await this.scope(signal);
    const r = await this.scopedFiles(t, sc, ` and modifiedTime > ${driveQuote(since)}`, DRIVE_LIMITS.changes, signal);
    const notes = [...sc.notes, ...(r.truncated ? [`变化超过 ${DRIVE_LIMITS.changes} 个，只列了最新的 ${DRIVE_LIMITS.changes} 个（已截断）`] : [])];
    const changes = r.files.map((f) => {
      const folderId = (f.parents ?? []).find((p: string) => sc.ids.has(p)) ?? "";
      return { fileId: String(f.id), name: String(f.name ?? ""), folderId, folder: sc.names.get(folderId) ?? "", rootFolderId: sc.roots.get(folderId) ?? "", modifiedTime: String(f.modifiedTime ?? ""), modifiedBy: f.lastModifyingUser?.me ? "我" : String(f.lastModifyingUser?.displayName ?? ""), mime: String(f.mimeType ?? ""), type: DRIVE_TYPES[f.mimeType]?.label ?? "文件", url: String(f.webViewLink ?? "") };
    });
    return { changes, notes };
  }
}
