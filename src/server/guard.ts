import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

// LOCAL-SERVER HARDENING (PLAN_M5 D7). Found in the independent review and verified: the
// server bound every network interface with no checks, so any device on the Wi-Fi — or any
// web page, via a cross-site POST or DNS rebinding — could call the API (grant project access,
// read the wiki, spend API credit). Three layers, every one required:
//   1. bind 127.0.0.1 only (index.ts) — the LAN can't connect at all;
//   2. Host must be this machine (defeats DNS rebinding);
//   3. /api/* needs the session cookie (SameSite=Strict, HttpOnly → other sites can't send it),
//      writes need a same-machine Origin and a real content type (no text/plain "simple" POSTs).
// Out of scope by design: other programs running as the same user on this Mac — and, likewise, other browser
// extensions with access to all sites (they can read our pages). PLAN_BROWSER P4: the two routes of OUR extension
// (/api/clip, /api/clip/pair) skip the cookie and check Origin + a paired token themselves, before any body is read.

export const SESSION_COOKIE = "sp_session";
/** The answer to an /api/* request without the session cookie. `npm run doctor` looks for exactly this before it sends the
 * token (70 A7), so it never hands the token to another program listening on the port. */
export const NO_SESSION = "no session — reload the page";

export interface GuardConfig {
  port: number;
  token: string;
}

export interface RequestInfo {
  method: string;
  path: string;
  host?: string;
  origin?: string;
  contentType?: string;
  cookie?: string;
  fetchSite?: string; // Sec-Fetch-Site
}

export type GuardResult = { ok: true } | { ok: false; status: number; reason: string };

export function allowedHosts(port: number): string[] {
  return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
}

export function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function checkRequest(r: RequestInfo, cfg: GuardConfig): GuardResult {
  const hosts = allowedHosts(cfg.port);
  if (!r.host || !hosts.includes(r.host.toLowerCase())) return { ok: false, status: 421, reason: "unexpected Host" };
  if (!r.path.startsWith("/api/")) return { ok: true }; // pages & static files (they receive the cookie)
  if (r.path === "/api/clip" || r.path === "/api/clip/pair") return { ok: true }; // exact match; the route checks Origin + token (clips.ts)
  // the browser says who is asking: anything but our own page (another site, another extension) is refused — an
  // extension with all-sites access otherwise rides on the cookie for GETs (PLAN_BROWSER review 4 #11)
  if (r.fetchSite && r.fetchSite !== "same-origin" && r.fetchSite !== "none") return { ok: false, status: 403, reason: "cross-site request" };

  if (cookieValue(r.cookie, SESSION_COOKIE) !== cfg.token) return { ok: false, status: 401, reason: NO_SESSION };

  if (WRITE.has(r.method)) {
    const origins = hosts.map((h) => `http://${h}`);
    if (r.origin && !origins.includes(r.origin.toLowerCase())) return { ok: false, status: 403, reason: "cross-site request" };
    if (!r.origin && r.fetchSite && r.fetchSite !== "same-origin" && r.fetchSite !== "none") return { ok: false, status: 403, reason: "cross-site request" };
    const ct = (r.contentType ?? "").toLowerCase();
    const wantsAudio = r.path === "/api/stt";
    if (wantsAudio ? !ct.startsWith("audio/") : !ct.startsWith("application/json")) return { ok: false, status: 415, reason: "unsupported content type" };
  }
  return { ok: true };
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

/** A random per-install token, kept (0600) so a dev-server restart doesn't log the open tab out. */
export async function loadOrCreateToken(dir: string): Promise<string> {
  const file = path.join(dir, ".session-token");
  try {
    const t = (await fs.readFile(file, "utf8")).trim();
    if (/^[a-f0-9]{48}$/.test(t)) return t;
  } catch {
    /* first run */
  }
  const t = randomBytes(24).toString("hex");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, t, { mode: 0o600 });
  return t;
}

/** Permission asks the SERVER issued — a grant is accepted only for one of these, once. */
export class PendingPermits<T> {
  private items = new Map<string, { value: T; expires: number }>();
  constructor(private readonly ttlMs = 10 * 60 * 1000) {}
  issue(value: T, now = Date.now()): string {
    const id = randomBytes(12).toString("hex");
    this.items.set(id, { value, expires: now + this.ttlMs });
    return id;
  }
  /** Returns the value and forgets the id (single use); null if unknown, used or expired. */
  redeem(id: string, now = Date.now()): T | null {
    const it = this.items.get(id);
    this.items.delete(id);
    if (!it || it.expires < now) return null;
    return it.value;
  }
}

/** One app-wide security policy on every HTML page (M5-P0 review B1 + PLAN_DOCS review M1/H1):
 *  - only our own scripts run (the speech-detection libraries are served from node_modules, never a
 *    CDN — a CDN-wide allowance would let injected markup load any package); WASM for the VAD model;
 *  - nothing can frame us (clickjacking of the confirm cards) except our own pages (embedded practice);
 *  - images only from us or data: (no tracking pixels in rendered documents); no plugins, no <base>.
 * "Only a click counts" (P0) holds while no attacker script runs in our origin — this is that fence. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");
export const FRAME_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-frame-options": "SAMEORIGIN",
  "x-content-type-options": "nosniff",
};

/** The only third-party browser files we serve: pinned in package.json/package-lock (integrity-checked
 * by npm), byte-identical to the CDN copies they replace (sha256 checked 2026-10-30). */
export const VENDOR: Record<string, { file: string; type: string }> = {
  "/vendor/ort/ort.wasm.min.js": { file: "onnxruntime-web/dist/ort.wasm.min.js", type: "text/javascript; charset=utf-8" },
  "/vendor/ort/ort-wasm-simd-threaded.mjs": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", type: "text/javascript; charset=utf-8" },
  "/vendor/ort/ort-wasm-simd-threaded.wasm": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", type: "application/wasm" },
  "/vendor/vad/bundle.min.js": { file: "@ricky0123/vad-web/dist/bundle.min.js", type: "text/javascript; charset=utf-8" },
  "/vendor/vad/silero_vad_v5.onnx": { file: "@ricky0123/vad-web/dist/silero_vad_v5.onnx", type: "application/octet-stream" },
  // the audio worklet (its fetch doesn't show up in page request events — found when the model failed to start)
  "/vendor/vad/vad.worklet.bundle.min.js": { file: "@ricky0123/vad-web/dist/vad.worklet.bundle.min.js", type: "text/javascript; charset=utf-8" },
};

/** A vendor file's bytes, or null when the route is unknown or the file is unreadable (say, mid `npm install`):
 * this never rejects, so a missing file is a 404 instead of an unhandled rejection that exits the server. */
export async function readVendor(route: string, root: string): Promise<{ body: Buffer; type: string } | null> {
  const v = Object.hasOwn(VENDOR, route) ? VENDOR[route] : undefined;
  if (!v) return null;
  try { return { body: await fs.readFile(path.join(root, "node_modules", v.file)), type: v.type }; }
  catch { return null; }
}
