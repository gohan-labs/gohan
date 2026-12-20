import http from "node:http";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { projectRoot } from "./env";
import { readStore, type StoreOpts } from "./jsonFile";

export const GOOGLE_ACCOUNT: StoreOpts<{ email: string } | null> = { name: "Google 账号", mode: 0o600, fallback: () => null,
  guard: (x: any): x is { email: string } | null => !!x && typeof x.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.email) };
export const readAccount = (dataDir: string) => readStore(path.join(dataDir, "google", "account.json"), GOOGLE_ACCOUNT);

// P-C phase 1 — the author's Google account (PLAN_CALENDAR.md v2 §1 + review §7 #4 #7).
// Desktop OAuth: loopback redirect on 127.0.0.1 (a random port), PKCE S256, a random state, the scopes the
// author actually granted are checked, the email must be the configured Gmail. The refresh token lives in
// the macOS Keychain (a small helper reads it from stdin — never a process argument), never in data/ or logs.
// What the Keychain protects against: files, backups, iCloud. Not: malware running as the same user.

export const SCOPE_CAL = "https://www.googleapis.com/auth/calendar.events.owned";
export const SCOPE_GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly"; // restricted (PLAN_EMAIL §1.1)
export const SCOPE_GMAIL_SEND = "https://www.googleapis.com/auth/gmail.send"; // sensitive
export const SCOPE_DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"; // non-sensitive: only files this app made (PLAN_CLOUD_DOCS §2)
export const SCOPE_DRIVE_READ = "https://www.googleapis.com/auth/drive.readonly"; // restricted: search + read the author's Docs
export const SCOPES = ["openid", "email", SCOPE_CAL, SCOPE_GMAIL_READ, SCOPE_GMAIL_SEND, SCOPE_DRIVE_FILE, SCOPE_DRIVE_READ];
/** What a grant allows. Each capability checks its own box — an unticked one turns only itself off (PLAN_EMAIL §12 (d)). */
export function grantedCaps(scope: string): { calendar: boolean; mailRead: boolean; mailSend: boolean; docsRead: boolean; docsExport: boolean } {
  const s = new Set(scope.split(" "));
  return { calendar: s.has(SCOPE_CAL), mailRead: s.has(SCOPE_GMAIL_READ), mailSend: s.has(SCOPE_GMAIL_SEND), docsRead: s.has(SCOPE_DRIVE_READ), docsExport: s.has(SCOPE_DRIVE_FILE) };
}
// docs/gohan/16 §5 + §13 B16: she adds Google one item at a time. Each item is a card on /connections and asks only for
// its own scopes; adding asks for the union (include_granted_scopes). Calendar keeps the scope the code already uses.
export type GoogleItem = "gmail" | "calendar" | "drive";
export const GOOGLE_ITEMS: GoogleItem[] = ["gmail", "calendar", "drive"];
export const ITEM_SCOPES: Record<GoogleItem, string[]> = {
  gmail: [SCOPE_GMAIL_READ, SCOPE_GMAIL_SEND],
  calendar: [SCOPE_CAL],
  drive: [SCOPE_DRIVE_READ, SCOPE_DRIVE_FILE],
};
export const ITEM_LABEL: Record<GoogleItem, string> = { gmail: "Gmail", calendar: "日历", drive: "云端硬盘" };
export const isGoogleItem = (x: unknown): x is GoogleItem => typeof x === "string" && (GOOGLE_ITEMS as string[]).includes(x);
/** The scopes to ask Google for: sign-in + the items' own scopes, in a fixed order. */
export function scopesFor(items: readonly GoogleItem[]): string[] {
  const want = new Set(items.flatMap((i) => ITEM_SCOPES[i]));
  return ["openid", "email", ...SCOPES.filter((s) => want.has(s))];
}
/** An item counts as connected when Google granted any of its scopes (a box left unticked turns off only itself). */
export function itemsOf(scope: string): GoogleItem[] {
  const s = new Set(scope.split(" "));
  return GOOGLE_ITEMS.filter((i) => ITEM_SCOPES[i].some((x) => s.has(x)));
}
const SIGN_IN = new Set(["openid", "email", "https://www.googleapis.com/auth/userinfo.email"]);
const PROFILE = new Set(["profile", "https://www.googleapis.com/auth/userinfo.profile"]); // name and photo: not used, not kept
/** a scope in her words; one Gohan doesn't know by its short name */
export const scopeLabel = (x: string): string => CAP_LABEL[x] ?? x.replace("https://www.googleapis.com/auth/", "");
const CAP_LABEL: Record<string, string> = { [SCOPE_CAL]: "日历", [SCOPE_GMAIL_READ]: "读邮件", [SCOPE_GMAIL_SEND]: "发邮件", [SCOPE_DRIVE_READ]: "读 Google 文档", [SCOPE_DRIVE_FILE]: "导出到 Google 文档" };
/** Which of the boxes asked for were left unticked — only the chosen items count, never the ones she didn't add. */
export function missingFor(scope: string, items: readonly GoogleItem[]): string {
  const s = new Set(scope.split(" "));
  return items.flatMap((i) => ITEM_SCOPES[i]).filter((x) => !s.has(x)).map((x) => CAP_LABEL[x]).join("、");
}
/** One line for the author: which boxes were left unticked. */
export function missingCapsText(scope: string): string {
  const c = grantedCaps(scope);
  return [!c.calendar && "日历", !c.mailRead && "读邮件", !c.mailSend && "发邮件", !c.docsRead && "读 Google 文档", !c.docsExport && "导出到 Google 文档"].filter(Boolean).join("、");
}
export const KEYCHAIN_SERVICE = "jarvis.google";

export interface ClientConfig { client_id: string; client_secret?: string; auth_uri: string; token_uri: string }
export async function loadClient(dataDir: string): Promise<ClientConfig> {
  const raw = JSON.parse(await fs.readFile(path.join(dataDir, "google", "client.json"), "utf8"));
  const c = raw.installed ?? raw;
  if (!c?.client_id || !c?.token_uri || !c?.auth_uri) throw new Error("data/google/client.json is not a Desktop OAuth client (installed)");
  return { client_id: c.client_id, ...(c.client_secret ? { client_secret: c.client_secret } : {}), auth_uri: c.auth_uri, token_uri: c.token_uri };
}

/** The client.json she picks on /connections (B16). Refused, with one plain sentence, unless it is a Google Desktop
 * OAuth client whose sign-in addresses are Google's own and whose redirects are this Mac's loopback — so an authorization
 * code can't be sent anywhere else. The secret is never echoed, logged or audited. */
export const GOOGLE_AUTH_URIS = ["https://accounts.google.com/o/oauth2/auth", "https://accounts.google.com/o/oauth2/v2/auth"];
export const GOOGLE_TOKEN_URIS = ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v4/token", "https://accounts.google.com/o/oauth2/token"];
export class ClientFileError extends Error {}
export function parseClientFile(text: string): ClientConfig {
  if (typeof text !== "string" || !text.trim()) throw new ClientFileError("文件是空的，请选择从 Google Cloud 控制台下载的 client.json。");
  if (text.length > 20_000) throw new ClientFileError("这个文件太大，不像 Google 的 client.json。");
  let raw: any;
  try { raw = JSON.parse(text); } catch { throw new ClientFileError("这不是 JSON 文件，请选择从 Google Cloud 控制台下载的 client.json。"); }
  if (raw?.web) throw new ClientFileError("这是“网页应用”类型的客户端。请在 Google Cloud 控制台新建一个“桌面应用”类型的 OAuth 客户端，再下载它的 client.json。");
  const c = raw?.installed;
  if (!c || typeof c !== "object") throw new ClientFileError("文件里没有桌面应用的 OAuth 客户端信息，请重新下载“桌面应用”类型的 client.json。");
  if (typeof c.client_id !== "string" || !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(c.client_id)) throw new ClientFileError("文件里的客户端 ID 不是 Google 的格式，请重新下载 client.json。");
  if (!GOOGLE_AUTH_URIS.includes(c.auth_uri) || !GOOGLE_TOKEN_URIS.includes(c.token_uri)) throw new ClientFileError("文件里的登录地址不是 Google 的地址，Gohan 不会使用它。请重新从 Google Cloud 控制台下载。");
  if (c.client_secret != null && typeof c.client_secret !== "string") throw new ClientFileError("文件里的客户端密钥格式不对，请重新下载 client.json。");
  const redirects = c.redirect_uris ?? [];
  const loopback = (u: unknown) => { try { const x = new URL(String(u)); return x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname) && !x.username && !x.password; } catch { return false; } };
  if (!Array.isArray(redirects) || !redirects.every(loopback)) throw new ClientFileError("文件里的回调地址不是这台电脑本机的地址，Gohan 不会使用它。请重新下载“桌面应用”类型的 client.json。");
  return { client_id: c.client_id, ...(c.client_secret ? { client_secret: c.client_secret } : {}), auth_uri: c.auth_uri, token_uri: c.token_uri };
}
/** Validate, then write <dataDir>/google/client.json (0600) holding only the fields Gohan uses. */
export async function saveClientFile(dataDir: string, text: string): Promise<void> {
  const c = parseClientFile(text);
  const dir = path.join(dataDir, "google");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "client.json");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ installed: { ...c, redirect_uris: ["http://localhost"] } }, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}
export async function hasClient(dataDir: string): Promise<boolean> {
  try { await loadClient(dataDir); return true; } catch { return false; }
}

// ---- the Keychain (injectable: tests use MemorySecrets) ----
export interface SecretStore { get(account: string): Promise<string | null>; set(account: string, secret: string): Promise<void>; delete(account: string): Promise<void> }
export class MemorySecrets implements SecretStore {
  m = new Map<string, string>();
  async get(a: string) { return this.m.get(a) ?? null; }
  async set(a: string, s: string) { this.m.set(a, s); }
  async delete(a: string) { this.m.delete(a); }
}
type Exec = (file: string, args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
const realExec: Exec = (file, args, stdin) => new Promise((res) => {
  const p = execFile(file, args, { timeout: 30_000 }, (e, stdout, stderr) => res({ code: e ? (typeof (e as any).code === "number" ? (e as any).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  if (stdin != null) { p.stdin?.end(stdin); } else p.stdin?.end();
});
export class KeychainSecrets implements SecretStore {
  constructor(private readonly bin: string, private readonly service = KEYCHAIN_SERVICE, private readonly exec: Exec = realExec) {}
  async get(account: string) {
    const r = await this.exec(this.bin, ["get", this.service, account]);
    if (r.code === 2) return null;
    if (r.code !== 0) throw new Error(`keychain get failed: ${r.stderr.trim().slice(0, 120)}`);
    return r.stdout;
  }
  async set(account: string, secret: string) {
    const r = await this.exec(this.bin, ["set", this.service, account], secret); // the secret goes on stdin only
    if (r.code !== 0) throw new Error(`keychain set failed: ${r.stderr.trim().slice(0, 120)}`);
  }
  async delete(account: string) {
    const r = await this.exec(this.bin, ["delete", this.service, account]);
    if (r.code !== 0) throw new Error(`keychain delete failed: ${r.stderr.trim().slice(0, 120)}`);
  }
}
/** Build tools/keychain once (rebuilt only when its source changes — a new signature makes macOS ask once). */
export async function ensureKeychainHelper(dataDir: string, exec: Exec = realExec): Promise<string> {
  const src = path.join(projectRoot(), "tools", "keychain", "main.swift");
  const hash = createHash("sha1").update(await fs.readFile(src)).digest("hex");
  const bin = path.join(dataDir, "bin", "jarvis-keychain");
  const stamp = bin + ".sha1";
  if (existsSync(bin) && (await fs.readFile(stamp, "utf8").catch(() => "")) === hash) return bin;
  await fs.mkdir(path.dirname(bin), { recursive: true });
  const b = await exec("swiftc", ["-O", "-o", bin, src]);
  if (b.code !== 0) throw new Error(`building the keychain helper failed: ${b.stderr.slice(0, 300)}`);
  await exec("codesign", ["--force", "--sign", "-", bin]);
  await fs.writeFile(stamp, hash);
  return bin;
}

// ---- the stored grant ----
export interface Grant { refresh_token: string; email: string; scope: string; linkedAt: string }
const ACCOUNT = "default";
export async function readGrant(store: SecretStore): Promise<Grant | null> {
  const s = await store.get(ACCOUNT);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

// ---- PKCE + the loopback link flow ----
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()), state: b64url(randomBytes(24)) };
}
/** The email inside Google's id_token (received over TLS straight from the token endpoint). */
export function emailFromIdToken(idToken: string | undefined): string | null {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return payload.email_verified === false ? null : String(payload.email ?? "").toLowerCase() || null;
  } catch { return null; }
}

export class LinkError extends Error {}
let linking = false;
export interface LinkOpts {
  client: ClientConfig;
  store: SecretStore;
  openUrl: (url: string) => Promise<void>;
  expectedEmail?: string;
  /** The items to ask for (B16). Omitted = every item (the author's `npm run google -- --link`). */
  items?: readonly GoogleItem[];
  /** Adding an item: Google returns the union with what this app already holds (include_granted_scopes). */
  includeGranted?: boolean;
  /** The item scopes to ask for (default: every scope of `items`); each must belong to one of `items`. */
  scopes?: readonly string[];
  /** The only item scopes that may be kept from Google's answer (default: exactly what was asked for). Sign-in scopes
   * are always kept; anything else Google hands back is dropped and reported in `extra`. */
  allowScopes?: readonly string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}
/** One link flow at a time. Resolves with the linked email, the granted scope and which asked-for boxes were left
 * unticked. Never logs a token. */
export async function linkGoogle(o: LinkOpts): Promise<{ email: string; scope: string; missing: string; extra: string[] }> {
  const items = o.items ?? GOOGLE_ITEMS;
  if (!items.length || !items.every(isGoogleItem)) throw new LinkError("no Google item chosen");
  const ask = new Set(o.scopes ?? items.flatMap((i) => ITEM_SCOPES[i]));
  if (!ask.size || [...ask].some((x) => !items.some((i) => ITEM_SCOPES[i].includes(x)))) throw new LinkError("asked for a permission outside the chosen items");
  if (linking) throw new LinkError("a Google link is already in progress");
  linking = true;
  const f = o.fetchImpl ?? fetch;
  const { verifier, challenge, state } = pkce();
  const server = http.createServer();
  try {
    await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); }); // 127.0.0.1 only (review #7)
    const port = (server.address() as any).port as number;
    const redirect = `http://127.0.0.1:${port}`;
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new LinkError("timed out waiting for Google (3 min)")), o.timeoutMs ?? 180_000);
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", redirect);
        const reply = (status: number, msg: string) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(`<!doctype html><meta charset="utf-8"><title>Gohan</title><p style="font:16px -apple-system">${msg}</p>`); };
        // a request with the wrong path/state never consumes the one slot (another local process can't spoil it)
        if (req.method !== "GET" || url.pathname !== "/" || url.searchParams.get("state") !== state) return reply(400, "这个请求不是这次连接的。");
        if (url.searchParams.get("error")) { clearTimeout(timer); reply(200, "没有连接（你取消了授权）。可以关掉这个页面。"); return reject(new LinkError(`Google: ${url.searchParams.get("error")}`)); }
        const c = url.searchParams.get("code");
        if (!c) return reply(400, "缺少授权码。");
        clearTimeout(timer);
        reply(200, "已连接 Jarvis，可以关掉这个页面了。");
        resolve(c);
      });
      const q = new URLSearchParams({ client_id: o.client.client_id, redirect_uri: redirect, response_type: "code", scope: ["openid", "email", ...SCOPES.filter((x) => ask.has(x))].join(" "), ...(o.includeGranted ? { include_granted_scopes: "true" } : {}), code_challenge: challenge, code_challenge_method: "S256", state, access_type: "offline", prompt: "consent", ...(o.expectedEmail ? { login_hint: o.expectedEmail } : {}) });
      o.openUrl(`${o.client.auth_uri}?${q}`).catch(reject);
    });
    const body = new URLSearchParams({ code, client_id: o.client.client_id, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect, ...(o.client.client_secret ? { client_secret: o.client.client_secret } : {}) });
    const r = await f(o.client.token_uri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.refresh_token) throw new LinkError(`token exchange failed: ${j.error ?? r.status}`);
    // 21 §18.2: Google may hand back more than was asked (an old grant it still remembers: whole items, a box she left
    // unticked, scopes an older Gohan used). Keep only the allowed scopes — the stored scope, and so everything Gohan does,
    // never includes the rest; the caller tells her what was dropped.
    const allow = new Set(o.allowScopes ?? ask); // nothing named: only what was asked for
    const raw = String(j.scope ?? "").split(" ").filter(Boolean);
    const scope = raw.filter((x) => SIGN_IN.has(x) || allow.has(x)).join(" ");
    const extra = [...new Set(raw.filter((x) => !SIGN_IN.has(x) && !PROFILE.has(x) && !allow.has(x)).map(scopeLabel))];
    const email = emailFromIdToken(j.id_token);
    // a revoke Google doesn't confirm is said, never swallowed: Google may still hold that grant
    const unconfirmed = "（Google 没有确认撤销，它那边可能还留着这次的授权，可以到 Google 账号的第三方访问页面收回）";
    const revoke = async () => ((await revokeGrant({ refresh_token: j.refresh_token } as Grant, f)) ? "" : unconfirmed);
    // nothing usable at all → revoke and refuse. With include_granted_scopes the answer also carries what she already
    // had, so an unticked NEW item never reaches here — the old grant stays and `missing` says what wasn't ticked.
    // (when adding, a revoke would also take away what she already had — refuse without revoking or storing)
    if (!itemsOf(scope).length) { const u = o.includeGranted ? "" : await revoke(); throw new LinkError(`Google 页面上一个权限都没有勾选——请重新连接，并勾选${items.map((i) => ITEM_LABEL[i]).join("、")}的方框${u}`); }
    if (!email) { const u = await revoke(); throw new LinkError(`Google didn't return a verified email${u}`); }
    if (o.expectedEmail && email !== o.expectedEmail.toLowerCase()) { const u = await revoke(); throw new LinkError(`连接的是 ${email}，不是 ${o.expectedEmail}${u || "——已撤销"}，请用正确的账号重新连接`); }
    const grant: Grant = { refresh_token: j.refresh_token, email, scope, linkedAt: new Date().toISOString() };
    await o.store.set(ACCOUNT, JSON.stringify(grant));
    const kept = new Set(scope.split(" "));
    return { email, scope, missing: [...ask].filter((x) => !kept.has(x)).map(scopeLabel).join("、"), extra };
  } finally {
    linking = false;
    server.close();
  }
}

// ---- access tokens (memory only; one refresh at a time) ----
export class RelinkNeeded extends Error { constructor() { super("Google 的授权失效了，需要重新连接"); } }
export class GoogleAuth {
  private token: { value: string; until: number } | null = null;
  private inflight: Promise<string> | null = null;
  constructor(private readonly o: { client: ClientConfig; store: SecretStore; fetchImpl?: typeof fetch; now?: () => number }) {}
  private now() { return this.o.now?.() ?? Date.now(); }
  async accessToken(force = false): Promise<string> {
    if (!force && this.token && this.token.until > this.now() + 60_000) return this.token.value;
    this.inflight ??= this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  private async refresh(): Promise<string> {
    const g = await readGrant(this.o.store);
    if (!g) throw new RelinkNeeded();
    const f = this.o.fetchImpl ?? fetch;
    const body = new URLSearchParams({ client_id: this.o.client.client_id, refresh_token: g.refresh_token, grant_type: "refresh_token", ...(this.o.client.client_secret ? { client_secret: this.o.client.client_secret } : {}) });
    const r = await f(this.o.client.token_uri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    if (j.error === "invalid_grant") { this.token = null; throw new RelinkNeeded(); }
    if (!r.ok || !j.access_token) throw new Error(`Google token refresh failed: ${j.error ?? r.status}`);
    this.token = { value: j.access_token, until: this.now() + Number(j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }
  forget() { this.token = null; }
}

/** Revoke at Google and report whether Google confirmed it (200, or 400 invalid_token = already gone). */
export async function revokeGrant(g: Grant, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchImpl(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(g.refresh_token)}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10_000) });
    if (r.ok) return true;
    const j: any = await r.json().catch(() => ({}));
    return r.status === 400 && j.error === "invalid_token";
  } catch { return false; }
}

/** Removing one item (B16). Google revokes the WHOLE grant, so: revoke → drop the stored grant → straight away ask
 * again for the items she keeps (none left → stop after the revoke). If the revoke isn't confirmed nothing changes. If
 * the re-link fails she has no Google access; the caller says which items need connecting again.
 * Order chosen because revoking an old token is expected to take the new one with it (same client + user) —
 * NOT yet verified against real Google (B16: 需真机实测). */
export async function removeGoogleItem(o: { store: SecretStore; item: GoogleItem; relink: (keep: GoogleItem[]) => Promise<unknown>; fetchImpl?: typeof fetch }): Promise<{ keep: GoogleItem[]; relinked: boolean }> {
  const g = await readGrant(o.store);
  if (!g) throw new LinkError("Google 还没有连接");
  return replaceGoogleItems({ ...o, target: itemsOf(g.scope).filter((i) => i !== o.item) });
}

/** docs/gohan/21 §18.1: from what she has to EXACTLY `target` — one revoke of the whole grant (Google can't take back a
 * part), the stored token deleted, then one link of `target` only (nothing when it is empty). If the link doesn't
 * finish, the token is already gone: Google is "not connected" in the Keychain, and the server shows the same. */
export async function replaceGoogleItems(o: { store: SecretStore; target: GoogleItem[]; relink: (keep: GoogleItem[]) => Promise<unknown>; fetchImpl?: typeof fetch }): Promise<{ keep: GoogleItem[]; relinked: boolean }> {
  const g = await readGrant(o.store);
  if (!g) throw new LinkError("Google 还没有连接");
  const keep = GOOGLE_ITEMS.filter((i) => o.target.includes(i));
  if (!(await revokeGrant(g, o.fetchImpl))) throw new LinkError("Google 没有确认撤销授权，什么都没有改。请检查网络后再试一次。");
  await o.store.delete(ACCOUNT);
  if (!keep.length) return { keep, relinked: false };
  await o.relink(keep);
  return { keep, relinked: true };
}

/** `npm run google -- --unlink`: revoke, then delete the stored grant either way. `revoked: false` = Google didn't confirm,
 * so it may still hold the grant (21 §18.2: no longer swallowed — the CLI says so). */
export async function unlinkGoogle(store: SecretStore, fetchImpl: typeof fetch = fetch): Promise<{ revoked: boolean } | null> {
  const g = await readGrant(store);
  if (!g) return null;
  const revoked = await revokeGrant(g, fetchImpl);
  await store.delete(ACCOUNT);
  return { revoked };
}

/** `npm run google` uses the real Keychain: a data copy (SP_DATA_DIR) never runs it (integration review S3, 11-11). */
export function googleCliRefusal(env: NodeJS.ProcessEnv): string | null {
  return env.SP_DATA_DIR ? "设置了 SP_DATA_DIR（数据副本）：npm run google 会用这台 Mac 真实的钥匙串，所以在副本里不运行。去掉 SP_DATA_DIR 再运行。" : null;
}
