import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { projectRoot } from "./env";
import { readStore, updateStore, type StoreOpts } from "./jsonFile";

// PLAN_BROWSER P4 (review 4 #1, #12): the extension runs from a COPY outside the repo (a change in the repo never
// silently becomes the running extension; the author reloads it on purpose) with a manifest `key`, so its id — and
// the origin the server pins — stays the same wherever the copy lives. Only the public key is kept (unpacked
// extensions are never signed by us).
// docs/gohan/21 §22, §22.1: installed from the 设置 page too. The folder is shared by every checkout on this Mac while
// each checkout has its own key — so an install never replaces a copy made with another key or for another port unless
// told to (`npm run chrome-clip -- --force`, typed yes); a missing key for a known identity is refused, never replaced.

export const CLIP_FILES = ["manifest.json", "popup.html", "popup.js"];
export interface ClipExt { id: string; version: string; dir: string }
export const CLIP_EXT: StoreOpts<ClipExt | null> = { name: "Chrome 扩展身份", mode: 0o600, fallback: () => null,
  guard: (x: any): x is ClipExt | null => !!x && typeof x.id === "string" && /^[a-p]{32}$/.test(x.id) && typeof x.version === "string" && typeof x.dir === "string" && path.isAbsolute(x.dir) };
export const CLIP_KEY: StoreOpts<{ publicKeyDer: string } | null> = { name: "Chrome 扩展公钥", mode: 0o600, fallback: () => null,
  guard: (x: any): x is { publicKeyDer: string } | null => !!x && typeof x.publicKeyDer === "string" && /^[A-Za-z0-9+/]{100,}={0,2}$/.test(x.publicKeyDer) };
/** Chrome's extension id: the first 128 bits of SHA-256(public key DER), hex digits mapped 0–f → a–p. */
export function extensionId(der: Buffer): string {
  return [...createHash("sha256").update(der).digest("hex").slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}
const extFile = (dataDir: string) => path.join(dataDir, "web", "clip-ext.json");
export async function readClipExt(dataDir: string): Promise<ClipExt | null> {
  return readStore(extFile(dataDir), CLIP_EXT);
}

/** Where the extension lives: decided here, never by a request. A data copy keeps it inside its own data dir. */
export function clipInstallDir(o: { dataDir: string; dataCopy: boolean; home?: string }): string {
  return o.dataCopy ? path.join(o.dataDir, "chrome-clip") : path.join(o.home ?? os.homedir(), "Library", "Application Support", "Jarvis", "chrome-clip");
}
/** Installed = the identity record names exactly this folder AND its manifest.json is a plain file there. */
export async function clipInstalled(dataDir: string, dir: string): Promise<ClipExt | null> {
  const ext = await readClipExt(dataDir);
  if (!ext || ext.dir !== dir) return null;
  const st = await fs.lstat(path.join(dir, "manifest.json")).catch(() => null);
  return st?.isFile() ? ext : null;
}
/** The version shipped in this checkout (tools/chrome-clip). */
export async function bundledClipVersion(src = path.join(projectRoot(), "tools", "chrome-clip")): Promise<string> {
  return String(JSON.parse(await fs.readFile(path.join(src, "manifest.json"), "utf8")).version);
}
/** a > b, dotted numbers ("1.0.10" > "1.0.2"); anything unreadable is not newer */
export function newerVersion(a: string, b: string): boolean {
  const p = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null);
  const x = p(a), y = p(b);
  if (!x || !y) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d > 0; }
  return false;
}

/** Refused before anything is written: the message says why, in her words. */
export class ClipInstallRefused extends Error { constructor(m: string, readonly code: "other-key" | "other-port" | "symlink" | "identity") { super(m); this.name = "ClipInstallRefused"; } }
const ANCHOR = /const SERVER = "http:\/\/127\.0\.0\.1:(\d+)";/;

/** `port`: the assistant's port (the server's PORT; a data-copy test server uses another). `force`: replace a copy made
 * with another key or for another port (the CLI, after she typed yes). `src`: tests only. */
export async function installChromeClip(o: { dataDir: string; dest: string; port?: number; force?: boolean; src?: string }): Promise<ClipExt> {
  const keyFile = path.join(o.dataDir, "web", "clip-ext-key.json");
  const known = await readClipExt(o.dataDir); // validate before writing anything (a damaged identity is never replaced)
  const port = o.port ?? 4321;
  const src = o.src ?? path.join(projectRoot(), "tools", "chrome-clip");
  const js = await fs.readFile(path.join(src, "popup.js"), "utf8");
  if (!ANCHOR.test(js)) throw new Error("扩展的 popup.js 里找不到服务器地址那一行，没有安装（源文件改过？）");
  const manifest = JSON.parse(await fs.readFile(path.join(src, "manifest.json"), "utf8"));
  // every check BEFORE anything is written — the key included (21 §22.2 S2-A): a refusal leaves no trace
  const have = await readStore(keyFile, CLIP_KEY);
  // a key is never made again for an identity already on record (its id would change)
  if (!have && known) throw new ClipInstallRefused("扩展的公钥文件不见了（身份记录还在）：没有生成新的，免得扩展换了身份、要重新配对。请先恢复 data/web/clip-ext-key.json。", "identity");
  if (have && known && known.id !== extensionId(Buffer.from(have.publicKeyDer, "base64"))) throw new ClipInstallRefused("扩展的公钥和记录的身份对不上，没有安装。", "identity");
  // never through a link (the folder or a file in it): writes would land wherever it points
  const dirSt = await fs.lstat(o.dest).catch(() => null);
  if (dirSt?.isSymbolicLink()) throw new ClipInstallRefused("扩展文件夹是一个链接，没有安装。", "symlink");
  for (const f of CLIP_FILES) if ((await fs.lstat(path.join(o.dest, f)).catch(() => null))?.isSymbolicLink()) throw new ClipInstallRefused(`扩展文件夹里的 ${f} 是一个链接，没有安装。`, "symlink");
  // what is already there: another Gohan's copy (another key, or none of ours yet), an unreadable one, or one pointing
  // at another port is left alone
  if (!o.force) {
    const raw = await fs.readFile(path.join(o.dest, "manifest.json"), "utf8").catch(() => null);
    if (raw != null) {
      let there: any;
      try { there = JSON.parse(raw); } catch { throw new ClipInstallRefused("这个文件夹里已经有一个扩展，但它的 manifest.json 读不懂，没有覆盖。", "other-key"); }
      if (!have || there?.key !== have.publicKeyDer) throw new ClipInstallRefused("这个文件夹里是另一份 Gohan 的扩展（用的是另一把钥匙），没有覆盖。", "other-key");
    }
    const thereMatch = (await fs.readFile(path.join(o.dest, "popup.js"), "utf8").catch(() => null))?.match(ANCHOR);
    if (thereMatch && Number(thereMatch[1]) !== port) throw new ClipInstallRefused(`这个文件夹里的扩展连的是另一个端口（${thereMatch[1]}），没有覆盖。`, "other-port");
  }
  // only now: the key — kept, or made once
  const k = have ?? await updateStore(keyFile, CLIP_KEY, (existing) => {
    if (existing) return existing;
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    return { publicKeyDer: Buffer.from(publicKey).toString("base64") };
  });
  if (!k) throw new Error("扩展身份没有生成");
  const id = extensionId(Buffer.from(k.publicKeyDer, "base64"));
  manifest.key = k.publicKeyDer;
  await fs.mkdir(o.dest, { recursive: true });
  // each file written beside, then renamed over: Chrome reloading mid-way never reads half a file
  const put = async (name: string, text: string) => {
    const tmp = path.join(o.dest, `.${name}.${randomBytes(4).toString("hex")}.tmp`);
    try { await fs.writeFile(tmp, text); await fs.rename(tmp, path.join(o.dest, name)); }
    catch (e: any) { await fs.rm(tmp, { force: true }); throw new Error(`扩展文件没有写完（${name}：${e?.code ?? e?.message ?? e}），请再试一次。`); }
  };
  await put("manifest.json", JSON.stringify(manifest, null, 2));
  await put("popup.html", await fs.readFile(path.join(src, "popup.html"), "utf8"));
  await put("popup.js", js.replace(ANCHOR, `const SERVER = "http://127.0.0.1:${port}";`));
  const ext = { id, version: String(manifest.version), dir: o.dest };
  await updateStore(extFile(o.dataDir), CLIP_EXT, () => ext); // locked, 0600
  return ext;
}

/** One install at a time in this process (a double click): the second is refused at once. */
export function singleClipInstall<A extends unknown[], R>(f: (...a: A) => Promise<R>): (...a: A) => Promise<R | "busy"> {
  let busy = false;
  return async (...a: A) => {
    if (busy) return "busy";
    busy = true;
    try { return await f(...a); } finally { busy = false; }
  };
}

/** a path under the home folder shown as ~/… (the page and the log never carry the user's name) */
export function tildePath(p: string, home = os.homedir()): string {
  return p === home ? "~" : p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
}
/** the extension reports its version with each clip: older than the one installed → it should reload (never a downgrade) */
export const clipNeedsReload = (installed: string, reported: string): boolean => newerVersion(installed, reported);
/** a port to write into the extension: an integer 1–65535, or null */
export function validPort(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 && String(v).trim() !== "" ? n : null;
}
