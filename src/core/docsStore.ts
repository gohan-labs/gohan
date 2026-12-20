import { promises as fs, existsSync, watch as fsWatch } from "node:fs";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readStore, repairStore, withFileLock, writeJsonAtomic, StoreBroken, StoreUnreadable, type StoreOpts } from "./jsonFile";

// D1 — DOCUMENTS THE ASSISTANT SAVES (PLAN_DOCS.md, RFC-006, approved 2026-10-30).
// The file is the document: a Markdown file in ~/Documents/Jarvis/docs/ that any editor opens.
// This store owns the files and the INDEX (data/docs-index/, never synced, never shown):
//   - names are built HERE (date + sanitised title, NFC, collision suffix) — never by the model;
//   - `external` / `origin` live in the index; front matter only mirrors them (review M3);
//   - the author's edits win: a changed file is never overwritten by the assistant (§3);
//   - the folder is a hint, the rescan (size/mtime/hash) is the truth (M6);
//   - the author's Documents is iCloud-synced: a file that can't be read in time is "unavailable",
//     never "deleted"; numbered conflict copies are shown as a conflict (§1, M7).

export type DocKind = "conversation" | "research" | "web" | "note";
export type DocStatus = "ok" | "unavailable" | "too_large";
export type OpenHow = "reveal" | "default" | "typora" | "vscode";

export interface DocEntry {
  id: string;
  rel: string; // relative to the root, e.g. "docs/2026-10-30 周会.md"
  title: string;
  kind: DocKind;
  created: string;
  updated: string;
  origin: "assistant" | "author";
  external: boolean; // any content from outside — never downgraded by a file edit
  taintedOrigin: boolean; // written from a session that had read untrusted content
  sources: string[];
  tags: string[];
  size: number;
  mtimeMs: number;
  hash: string;
  writtenHash: string | null; // the last bytes WE wrote (so our own write ≠ "edited outside")
  editedOutside: boolean;
  status: DocStatus;
  conflictCopies: string[]; // e.g. "docs/X 2.md" (iCloud) or a Finder duplicate with the same id
  versions: { n: number; at: string; by: "assistant" | "author" | "outside"; hash: string; pending?: boolean }[];
  /** D2: the full source records (URL, title, date, the quotes numbers were checked against). */
  sourceRecords?: { id: string; url: string; title: string; page_age: string | null; quotes: string[]; retrieved: string }[];
}
export interface Tombstone { id: string; rel: string; title: string; at: string; reason: "deleted_outside" | "undone" }
interface Index { v: 1; nextVersion: number; docs: Record<string, DocEntry>; tombstones: Record<string, Tombstone> }
const object = (x: any) => !!x && typeof x === "object" && !Array.isArray(x);
const validEntry = (x: any): x is DocEntry => object(x) && ["id", "rel", "title", "created", "updated", "hash"].every((k) => typeof x[k] === "string") && /^[\w-]{4,40}$/.test(x.id) && /^docs\/[^/]+\.md$/i.test(x.rel) && Array.isArray(x.versions) && x.versions.every((v: any) => object(v) && Number.isSafeInteger(v.n) && v.n > 0) && Array.isArray(x.conflictCopies) && Array.isArray(x.sources) && Array.isArray(x.tags) && ["ok", "unavailable", "too_large"].includes(x.status);
const validTombstone = (x: any): x is Tombstone => object(x) && ["id", "rel", "title", "at"].every((k) => typeof x[k] === "string") && ["deleted_outside", "undone"].includes(x.reason);
export const DOC_INDEX: StoreOpts<Index> = { name: "文档索引", mode: 0o600, fallback: () => ({ v: 1, nextVersion: 1, docs: {}, tombstones: {} }),
  guard: (x: any): x is Index => object(x) && x.v === 1 && Number.isSafeInteger(x.nextVersion) && x.nextVersion > 0 && object(x.docs) && Object.entries(x.docs).every(([id, e]) => validEntry(e) && e.id === id) && object(x.tombstones) && Object.entries(x.tombstones).every(([id, e]) => validTombstone(e) && e.id === id) };

export const MAX_DOC_BYTES = 1_000_000;
export const MAX_FILES = 2000;
export const MAX_VERSIONS = 20;
const FRONT_MATTER_CAP = 8192;
const CATEGORIES = ["docs"] as const; // D1: only docs/ (email/messages/calendar/work come with their phases)

export const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

// ---- names ----
/** `YYYY-MM-DD 标题.md`: NFC, path/control/reserved characters removed, length-capped. */
export function safeTitle(raw: string): string {
  let t = String(raw ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
  t = t.replace(/[/\\:*?"<>|]/g, " ").replace(/\.{2,}/g, ".").replace(/\s+/g, " ").trim().replace(/^[.\-\s]+/, "").replace(/[.\s]+$/, "");
  const chars = [...t];
  if (chars.length > 60) t = chars.slice(0, 60).join("").trim();
  return t || "未命名";
}
export function fileNameFor(title: string, day: string, taken: (name: string) => boolean): string {
  const base = `${day} ${safeTitle(title)}`;
  for (let i = 1; i < 1000; i++) {
    const name = i === 1 ? `${base}.md` : `${base} (${i}).md`;
    if (!taken(name)) return name;
  }
  throw new Error("too many documents with this title today");
}
/** APFS is case-insensitive and keeps NFC/NFD as written; names from iCloud may arrive NFD. */
export const nameKey = (n: string) => n.normalize("NFC").toLowerCase();
/** Editor temp/swap files, dot files, our own temp files, non-Markdown → ignored by the scan. */
export function ignoredName(n: string): boolean {
  return n.startsWith(".") || n.startsWith("~") || n.endsWith("~") || /\.(swp|swo|tmp|crdownload|icloud)$/i.test(n) || !/\.md$/i.test(n);
}

// ---- flat front matter (quoted scalars; no anchors/aliases/tags/nesting; size-capped) ----
const oneLine = (s: string) => String(s ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").replace(/-{3,}/g, "—").trim();
const q = (s: string) => JSON.stringify(oneLine(s)); // a JSON string is a valid YAML double-quoted scalar
export function writeFrontMatter(m: Pick<DocEntry, "id" | "title" | "kind" | "created" | "updated" | "origin" | "external" | "sources" | "tags">, extra: Record<string, string> = {}): string {
  const list = (k: string, xs: string[]) => (xs.length ? `${k}:\n${xs.map((x) => `  - ${q(x)}`).join("\n")}` : `${k}: []`);
  const lines = [
    `id: ${q(m.id)}`, `title: ${q(m.title)}`, `kind: ${q(m.kind)}`, `created: ${q(m.created)}`, `updated: ${q(m.updated)}`,
    `origin: ${q(m.origin)}`, `external: ${m.external ? "true" : "false"}`, list("sources", m.sources), list("tags", m.tags),
    ...Object.entries(extra).filter(([k]) => /^[A-Za-z_][\w-]{0,40}$/.test(k) && !KNOWN.has(k)).map(([k, v]) => `${k}: ${q(v)}`),
  ];
  return `---\n${lines.join("\n")}\n---\n`;
}
const KNOWN = new Set(["id", "title", "kind", "created", "updated", "origin", "external", "sources", "tags"]);

export interface ParsedDoc { fm: Record<string, string | boolean | string[]> | null; body: string; fmRejected?: string }
function scalar(v: string): string | boolean {
  const s = v.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, s.endsWith('"') ? -1 : undefined); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}
export function parseDoc(text: string): ParsedDoc {
  const t = text.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  if (!t.startsWith("---\n")) return { fm: null, body: t };
  const end = t.indexOf("\n---", 3);
  if (end < 0 || end > FRONT_MATTER_CAP || !/^\n---[ \t]*(\n|$)/.test(t.slice(end, end + 6) + "\n")) return { fm: null, body: t, fmRejected: "no closing --- (or too long)" };
  const head = t.slice(4, end);
  const rest = t.slice(end + 4).replace(/^[ \t]*\n?/, "");
  const fm: Record<string, string | boolean | string[]> = {};
  let listKey: string | null = null;
  for (const line of head.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const v = item[1]!.trim();
      if (/^[&*!]/.test(v)) return { fm: null, body: rest, fmRejected: "anchor/alias/tag" };
      (fm[listKey] as string[]).push(String(scalar(v)));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) return { fm: null, body: rest, fmRejected: `unsupported line: ${line.slice(0, 40)}` }; // nesting, multi-line scalars…
    const [, k, raw = ""] = kv;
    const v = raw.trim();
    if (/^[&*!|>]/.test(v)) return { fm: null, body: rest, fmRejected: "anchor/alias/tag/block scalar" };
    if (v === "" ) { fm[k!] = []; listKey = k!; continue; }
    listKey = null;
    if (v.startsWith("[") && v.endsWith("]")) {
      fm[k!] = v.slice(1, -1).split(",").map((x) => String(scalar(x))).filter(Boolean);
      continue;
    }
    if (v.startsWith("{")) return { fm: null, body: rest, fmRejected: "nested mapping" };
    fm[k!] = scalar(v);
  }
  return { fm, body: rest };
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
const strs = (v: unknown) => (Array.isArray(v) ? v.map(String).map(oneLine).filter(Boolean).slice(0, 50) : []);

// ---- reading with iCloud in mind ----
export class Unavailable extends Error {}
/** Read a file that may be an iCloud placeholder (dataless) or TCC-blocked: timeout/EPERM → Unavailable. */
async function readWithTimeout(file: string, ms: number): Promise<Buffer> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fs.readFile(file),
      new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Unavailable("timed out (iCloud placeholder?)")), ms))),
    ]);
  } catch (e: any) {
    if (e instanceof Unavailable) throw e;
    if (["EPERM", "EACCES", "EDEADLK", "ETIMEDOUT", "EAGAIN"].includes(e?.code)) throw new Unavailable(e.code);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeResult { ok: boolean; root: string; icloud: boolean; error?: string; at: string }
/** Can THIS process read and write the root? (Documents is TCC-protected; run it from launchd too.) */
export async function probeRoot(root: string, ms = 5000): Promise<ProbeResult> {
  const home = os.homedir();
  const icloud = (root + "/").startsWith(path.join(home, "Documents") + "/") && existsSync(path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "Documents"));
  const at = new Date().toISOString();
  const f = path.join(root, `.jarvis-probe-${randomBytes(4).toString("hex")}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        await fs.mkdir(path.join(root, "docs"), { recursive: true, mode: 0o700 });
        await fs.writeFile(f, "probe", { mode: 0o600 });
        if ((await fs.readFile(f, "utf8")) !== "probe") throw new Error("read back differs");
        await fs.unlink(f);
      })(),
      new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("timed out")), ms))),
    ]);
    return { ok: true, root, icloud, at };
  } catch (e: any) {
    return { ok: false, root, icloud, at, error: String(e?.code ?? e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Where the documents live: env (tests/scenarios) > the author's setting > ~/Documents/Jarvis.
 * A run on a data COPY (SP_DATA_DIR) never touches the real Documents folder. */
export async function resolveDocsRoot(dataDir: string): Promise<string> {
  if (process.env.JARVIS_DOCS_ROOT) return path.resolve(process.env.JARVIS_DOCS_ROOT);
  try {
    const s = JSON.parse(await fs.readFile(path.join(dataDir, "docs-index", "settings.json"), "utf8"));
    if (typeof s.root === "string" && path.isAbsolute(s.root)) return s.root;
  } catch {}
  if (process.env.SP_DATA_DIR) return path.join(dataDir, "Documents-Jarvis");
  return path.join(os.homedir(), "Documents", "Jarvis");
}
/** A non-synced fallback for when Documents can't be used (TCC/iCloud probe failed). */
export const FALLBACK_ROOT = () => path.join(os.homedir(), "Jarvis");

// ---- the opener (server-side `open`; tests inject a stub that records argv — silent) ----
export type Opener = (argv: string[]) => Promise<void>;
export const realOpener: Opener = (argv) => new Promise((res, rej) => execFile("/usr/bin/open", argv, { timeout: 10_000 }, (e) => (e ? rej(e) : res())));
const APPS: Record<Exclude<OpenHow, "reveal" | "default">, string> = { typora: "Typora", vscode: "Visual Studio Code" };
export const OPEN_HOWS: OpenHow[] = ["reveal", "default", "typora", "vscode"];
export function installedApps(): OpenHow[] {
  return OPEN_HOWS.filter((h) => h === "reveal" || h === "default" || [path.join("/Applications", `${APPS[h]}.app`), path.join(os.homedir(), "Applications", `${APPS[h]}.app`)].some(existsSync));
}
/** Finder Trash (macOS 15+ ships /usr/bin/trash); tests inject a stub. */
export type Trasher = (absPath: string) => Promise<void>;
export const realTrasher: Trasher = (p) => new Promise((res, rej) => execFile("/usr/bin/trash", [p], { timeout: 10_000 }, (e) => (e ? rej(e) : res())));

export interface DocsStoreOpts { root: string; indexDir: string; opener?: Opener; trasher?: Trasher; readTimeoutMs?: number; now?: () => Date; beforeRename?: (absPath: string) => Promise<void> }

export interface DocView { entry: DocEntry; body: string; text: string; extra: Record<string, string> }

/** The documents store. One instance per process; all index writes go through one queue. */
export class DocsStore extends EventEmitter {
  readonly root: string;
  private queue: Promise<unknown> = Promise.resolve();
  private opener: Opener;
  private trasher: Trasher;
  constructor(private readonly o: DocsStoreOpts) {
    super();
    this.root = path.resolve(o.root);
    this.opener = o.opener ?? realOpener;
    this.trasher = o.trasher ?? realTrasher;
  }
  private now() { return this.o.now?.() ?? new Date(); }
  private localDay() { return this.now().toLocaleDateString("sv-SE"); }
  private abs(rel: string) {
    const a = path.resolve(this.root, rel);
    const rootSep = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (!a.startsWith(rootSep)) throw new Error("path outside the documents folder");
    return a;
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // ---- index ----
  private indexFile() { return path.join(this.o.indexDir, "index.json"); }
  private load(): Promise<Index> { return readStore(this.indexFile(), DOC_INDEX); }
  private async save(ix: Index) {
    await this.load(); // a concurrent corruption must never be overwritten
    if (!DOC_INDEX.guard(ix)) throw new Error("文档索引格式不对");
    await writeJsonAtomic(this.indexFile(), ix, 0o600);
  }
  private async snapshot(ix: Index, e: DocEntry, bytes: Buffer | string, by: DocEntry["versions"][number]["by"], pending = false) {
    const n = ix.nextVersion++;
    const dir = path.join(this.o.indexDir, "versions", e.id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, `${n}.md`), bytes, { mode: 0o600, flag: "wx" });
    e.versions.push({ n, at: this.now().toISOString(), by, hash: sha(bytes), ...(pending ? { pending: true } : {}) });
    while (e.versions.filter((v) => !v.pending).length > MAX_VERSIONS) {
      const i = e.versions.findIndex((v) => !v.pending);
      const [old] = e.versions.splice(i, 1);
      await fs.unlink(path.join(dir, `${old!.n}.md`)).catch(() => {});
    }
  }

  // ---- safe file access (lstat; no symlinks; regular files only; size cap) ----
  private async readSafe(abs: string): Promise<{ bytes: Buffer; size: number; mtimeMs: number } | "too_large"> {
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file");
    if (st.size > MAX_DOC_BYTES) return "too_large";
    const bytes = await readWithTimeout(abs, this.o.readTimeoutMs ?? 3000);
    return { bytes, size: st.size, mtimeMs: st.mtimeMs };
  }
  private async writeAtomic(abs: string, text: string, expectHash: string | null): Promise<void> {
    const dir = path.dirname(abs);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const dst = await fs.lstat(dir);
    if (dst.isSymbolicLink() || !dst.isDirectory()) throw new Error("documents folder is not a plain folder");
    const tmp = path.join(dir, `.jarvis-${randomBytes(6).toString("hex")}.tmp`);
    await fs.writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    try {
      await this.o.beforeRename?.(abs);
      // TOCTOU: re-read what is there RIGHT before replacing it — the author's bytes always win
      let cur: Buffer | null = null;
      try {
        const st = await fs.lstat(abs);
        if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file");
        cur = await readWithTimeout(abs, this.o.readTimeoutMs ?? 3000);
      } catch (e: any) {
        if (e?.code !== "ENOENT") throw e;
      }
      if ((cur ? sha(cur) : null) !== expectHash) throw new ChangedOutside();
      await fs.rename(tmp, abs);
    } catch (e) {
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
  }

  private async listNames(cat: string): Promise<string[]> {
    const dir = path.join(this.root, cat);
    try {
      const st = await fs.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return [];
    } catch (e: any) {
      if (e?.code === "ENOENT") return [];
      throw new Unavailable(String(e?.code ?? e));
    }
    try {
      return (await fs.readdir(dir)).filter((n) => !ignoredName(n)).slice(0, MAX_FILES);
    } catch (e: any) {
      throw new Unavailable(String(e?.code ?? e));
    }
  }

  // ---- the rescan: the truth (the watcher only says "look again") ----
  /** Compare the folder with the index; returns the ids that changed. Never deletes anything on an
   * error: an unreadable folder or file is "unavailable", not "deleted". */
  rescan(): Promise<{ changed: string[]; unavailable: boolean }> {
    return this.serial(async () => {
      const ix = await this.load();
      const changed = new Set<string>();
      let unavailable = false;
      const seen = new Map<string, string>(); // id → rel actually seen (first file with that id)
      const present = new Set<string>(); // rel keys present on disk
      const conflicts = new Map<string, string[]>();
      const byRel = new Map(Object.values(ix.docs).map((d) => [nameKey(d.rel), d]));
      const listed: [string, string[]][] = [];
      for (const cat of CATEGORIES) {
        try { listed.push([cat, await this.listNames(cat)]); } catch { unavailable = true; }
      }
      for (const [cat, names] of listed) for (const n of names) present.add(nameKey(`${cat}/${n}`));
      for (const [cat, names] of listed) {
        // canonical names first, so "X 2.md" is the copy, not "X.md"
        names.sort((a, b) => a.length - b.length || a.localeCompare(b));
        for (const name of names) {
          const rel = `${cat}/${name.normalize("NFC")}`;
          const relDisk = `${cat}/${name}`;
          const known = byRel.get(nameKey(rel));
          let st;
          try { st = await fs.lstat(this.abs(relDisk)); } catch { continue; }
          if (st.isSymbolicLink() || !st.isFile()) continue;
          // unchanged size + mtime → trust the index (cheap; the hash is checked on open/before writes)
          if (known && known.size === st.size && known.mtimeMs === st.mtimeMs && known.status === "ok") {
            if (seen.has(known.id)) { conflicts.set(known.id, [...(conflicts.get(known.id) ?? []), rel]); continue; }
            seen.set(known.id, rel);
            continue;
          }
          let r;
          try { r = await this.readSafe(this.abs(relDisk)); } catch (e) {
            if (known) { if (known.status !== "unavailable") changed.add(known.id); known.status = "unavailable"; seen.set(known.id, rel); }
            continue;
          }
          if (r === "too_large") { if (known) { known.status = "too_large"; seen.set(known.id, rel); changed.add(known.id); } continue; }
          const text = r.bytes.toString("utf8");
          const hash = sha(r.bytes);
          const { fm } = parseDoc(text);
          const fmId = str(fm?.id);
          // which entry is this file? its front-matter id (survives a Finder rename) → path → content hash
          let e: DocEntry | undefined = (fmId && ix.docs[fmId]) || known || Object.values(ix.docs).find((d) => d.hash === hash && !present.has(nameKey(d.rel)) && d.rel !== rel);
          if (fmId && ix.tombstones[fmId] && !e) continue; // a tombstoned doc's leftover copy: never revived
          if (e && seen.has(e.id) && seen.get(e.id) !== rel) {
            // a second file with the same id: an iCloud conflict copy ("X 2.md") or a Finder duplicate
            conflicts.set(e.id, [...(conflicts.get(e.id) ?? []), rel]);
            continue;
          }
          if (!e) {
            // a file the author (or another tool) put in the folder: indexed as theirs, and untrusted
            const id = fmId && /^[\w-]{4,40}$/.test(fmId) && !ix.tombstones[fmId] ? fmId : "d_" + sha(rel).slice(0, 12);
            if (ix.tombstones[id]) continue;
            e = ix.docs[id] = {
              id, rel, title: oneLine(str(fm?.title)) || name.replace(/\.md$/i, ""), kind: "note", created: new Date(st.birthtimeMs || st.mtimeMs).toISOString(), updated: new Date(st.mtimeMs).toISOString(),
              origin: "author", external: true, taintedOrigin: false, sources: strs(fm?.sources), tags: strs(fm?.tags), size: r.size, mtimeMs: r.mtimeMs, hash, writtenHash: null,
              editedOutside: true, status: "ok", conflictCopies: [], versions: [],
            };
            seen.set(id, rel);
            changed.add(id);
            continue;
          }
          seen.set(e.id, rel);
          const moved = e.rel !== rel;
          if (moved) e.rel = rel; // a Finder rename re-links by id (fallback: hash)
          if (e.hash !== hash) {
            if (hash !== e.writtenHash) { e.editedOutside = true; this.emit("authorEdit", e.id); } // our own write is not "edited outside"; PLAN_RELIABILITY §3.2
            e.hash = hash;
            e.updated = new Date(r.mtimeMs).toISOString();
          }
          if (fm) {
            const t = oneLine(str(fm.title));
            if (t) e.title = t;
            if (fm.external === true) e.external = true; // can be raised by a file edit, never lowered
            e.tags = strs(fm.tags);
          }
          if (e.status !== "ok" || moved || e.size !== r.size || e.mtimeMs !== r.mtimeMs) changed.add(e.id);
          e.size = r.size;
          e.mtimeMs = r.mtimeMs;
          e.status = "ok";
        }
      }
      for (const e of Object.values(ix.docs)) {
        const cc = conflicts.get(e.id) ?? [];
        if (cc.join("|") !== e.conflictCopies.join("|")) { e.conflictCopies = cc; changed.add(e.id); }
        if (seen.has(e.id)) continue;
        if (unavailable) { if (e.status !== "unavailable") { e.status = "unavailable"; changed.add(e.id); } continue; }
        // gone from the folder (and the folder itself was readable): the author deleted it → tombstone
        ix.tombstones[e.id] = { id: e.id, rel: e.rel, title: e.title, at: this.now().toISOString(), reason: "deleted_outside" };
        delete ix.docs[e.id];
        changed.add(e.id);
      }
      await this.save(ix);
      const out = { changed: [...changed], unavailable };
      if (out.changed.length) this.emit("change", out.changed);
      return out;
    });
  }

  /** Read-only folder listing while the index is broken. Never persists reconstructed metadata. */
  private async readableIndex(): Promise<Index> {
    try { return await this.load(); } catch (e) {
      if (!(e instanceof StoreBroken || e instanceof StoreUnreadable)) throw e;
      const ix = DOC_INDEX.fallback();
      for (const name of await this.listNames("docs")) {
        const rel = `docs/${name}`;
        let r; try { r = await this.readSafe(this.abs(rel)); } catch { continue; }
        if (r === "too_large") continue;
        const { fm } = parseDoc(r.bytes.toString("utf8"));
        const rawId = str(fm?.id), id = /^[\w-]{4,40}$/.test(rawId) ? rawId : "d_" + sha(rel).slice(0, 12);
        if (ix.docs[id]) { ix.docs[id]!.conflictCopies.push(rel); continue; }
        const date = new Date(r.mtimeMs).toISOString();
        ix.docs[id] = { id, rel, title: oneLine(str(fm?.title)) || name.replace(/\.md$/i, ""), kind: "note", created: date, updated: date, origin: "author", external: true, taintedOrigin: true, sources: strs(fm?.sources), tags: strs(fm?.tags), size: r.size, mtimeMs: r.mtimeMs, hash: sha(r.bytes), writtenHash: null, editedOutside: true, status: "ok", conflictCopies: [], versions: [] };
      }
      return ix;
    }
  }
  /** Explicit repair only: rescan the folder, salvage deletion records and keep all snapshots. */
  repair() {
    return this.serial(() => withFileLock(`${this.indexFile()}.lock`, async () => {
      const scanned = await this.readableIndex();
      let max = 0;
      const versions = path.join(this.o.indexDir, "versions");
      const dirs = await fs.readdir(versions, { withFileTypes: true }).catch((e) => { if (e.code === "ENOENT") return []; throw new StoreUnreadable("文档历史版本", String(e.code)); });
      for (const d of dirs) if (d.isDirectory() && !d.isSymbolicLink()) {
        for (const f of await fs.readdir(path.join(versions, d.name))) {
          const n = /^(\d+)\.md$/.exec(f)?.[1]; if (n && Number.isSafeInteger(Number(n))) max = Math.max(max, Number(n));
        }
      }
      return repairStore(this.indexFile(), DOC_INDEX, (parsed: any) => {
        const tombstones = Object.fromEntries(Object.entries(object(parsed?.tombstones) ? parsed.tombstones : {}).filter(([id, e]) => validTombstone(e) && e.id === id)) as Record<string, Tombstone>;
        for (const id of Object.keys(tombstones)) delete scanned.docs[id];
        return { ...scanned, tombstones, nextVersion: Math.max(max + 1, Number.isSafeInteger(parsed?.nextVersion) ? parsed.nextVersion : 1) };
      }, { fence: (ix) => ({ ...ix, nextVersion: Math.max(ix.nextVersion, max + 1) }) });
    }));
  }
  async list(): Promise<DocEntry[]> {
    const ix = await this.readableIndex();
    return Object.values(ix.docs).sort((a, b) => b.updated.localeCompare(a.updated));
  }
  async get(id: string): Promise<DocEntry | null> {
    return (await this.readableIndex()).docs[String(id)] ?? null;
  }
  async tombstones(): Promise<Tombstone[]> {
    return Object.values((await this.load()).tombstones);
  }

  /** Read a doc fresh from disk (rescans first — the file may have changed outside). */
  async read(id: string): Promise<DocView | null> {
    try { await this.rescan(); } catch (e) { if (!(e instanceof StoreBroken || e instanceof StoreUnreadable)) throw e; }
    const e = await this.get(id);
    if (!e) return null;
    if (e.status !== "ok") return { entry: e, body: "", text: "", extra: {} };
    let r;
    try { r = await this.readSafe(this.abs(await this.diskRel(e.rel))); } catch { return { entry: { ...e, status: "unavailable" }, body: "", text: "", extra: {} }; }
    if (r === "too_large") return { entry: { ...e, status: "too_large" }, body: "", text: "", extra: {} };
    const text = r.bytes.toString("utf8");
    const { fm, body } = parseDoc(text);
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(fm ?? {})) if (!KNOWN.has(k) && typeof v === "string") extra[k] = v;
    return { entry: { ...e, hash: sha(r.bytes) }, body, text, extra };
  }
  /** The name as it is on disk (NFD from iCloud/other tools vs our NFC index key). */
  private async diskRel(rel: string): Promise<string> {
    const [cat, name] = [path.dirname(rel), path.basename(rel)];
    try {
      const hit = (await fs.readdir(path.join(this.root, cat))).find((n) => nameKey(n) === nameKey(name));
      return hit ? `${cat}/${hit}` : rel;
    } catch {
      return rel;
    }
  }

  /** A new doc the assistant (or the author) creates. Name built here; file 0600; our write recorded. */
  async create(d: { title: string; kind: DocKind; body: string; origin: "assistant" | "author"; external: boolean; taintedOrigin?: boolean; sources: string[]; tags?: string[]; sourceRecords?: DocEntry["sourceRecords"] }): Promise<DocEntry> {
    await this.rescan(); // a name taken on disk right now must not be reused
    return this.serial(async () => {
      const ix = await this.load();
      const taken = new Set<string>();
      for (const cat of CATEGORIES) for (const n of await this.listNames(cat).catch(() => [])) taken.add(nameKey(`${cat}/${n}`));
      for (const e of Object.values(ix.docs)) taken.add(nameKey(e.rel));
      const day = this.localDay();
      const rel = `docs/${fileNameFor(d.title, day, (n) => taken.has(nameKey(`docs/${n}`)))}`;
      const now = this.now().toISOString();
      const external = !!(d.external || d.taintedOrigin);
      const meta = { id: "d_" + randomBytes(8).toString("hex"), title: oneLine(d.title).slice(0, 200) || "未命名", kind: d.kind, created: now, updated: now, origin: d.origin, external, sources: d.sources.map(oneLine).filter(Boolean).slice(0, 50), tags: (d.tags ?? []).map(oneLine).filter(Boolean).slice(0, 20) };
      const text = writeFrontMatter(meta) + "\n" + d.body.replace(/\r\n/g, "\n").replace(/\s+$/, "") + "\n";
      if (Buffer.byteLength(text) > MAX_DOC_BYTES) throw new Error("document too large");
      const abs = this.abs(rel);
      await this.writeAtomic(abs, text, null);
      const st = await fs.lstat(abs);
      const hash = sha(text);
      const e: DocEntry = { ...meta, rel, taintedOrigin: !!d.taintedOrigin, size: st.size, mtimeMs: st.mtimeMs, hash, writtenHash: hash, editedOutside: false, status: "ok", conflictCopies: [], versions: [], ...(d.sourceRecords ? { sourceRecords: d.sourceRecords.slice(0, 30) } : {}) };
      ix.docs[e.id] = e;
      await this.save(ix);
      this.emit("change", [e.id]);
      return e;
    });
  }

  /** Replace a doc's body. `baseHash` = the bytes the writer last saw. If the file changed since
   * (an edit in another tool), nothing is overwritten: the author is told; an ASSISTANT revision is
   * kept as a separate pending version and both are shown (§3). */
  async revise(id: string, body: string, baseHash: string, by: "assistant" | "author"): Promise<{ ok: true; entry: DocEntry } | { ok: false; reason: "changed_outside" | "unavailable" | "missing"; version?: number }> {
    await this.rescan();
    return this.serial(async () => {
      const ix = await this.load();
      const e = ix.docs[String(id)];
      if (!e) return { ok: false as const, reason: "missing" as const };
      if (e.status !== "ok") return { ok: false as const, reason: "unavailable" as const };
      const relDisk = await this.diskRel(e.rel);
      const cur = await this.readSafe(this.abs(relDisk)).catch(() => null);
      if (!cur || cur === "too_large") return { ok: false as const, reason: "unavailable" as const };
      const curHash = sha(cur.bytes);
      const { fm } = parseDoc(cur.bytes.toString("utf8"));
      const extra: Record<string, string> = {};
      for (const [k, v] of Object.entries(fm ?? {})) if (!KNOWN.has(k) && typeof v === "string") extra[k] = v;
      const now = this.now().toISOString();
      const next = writeFrontMatter({ ...e, updated: now }, extra) + "\n" + body.replace(/\r\n/g, "\n").replace(/\s+$/, "") + "\n";
      if (Buffer.byteLength(next) > MAX_DOC_BYTES) throw new Error("document too large");
      const conflict = async () => {
        if (by === "assistant") {
          await this.snapshot(ix, e, next, "assistant", true);
          await this.save(ix);
          return { ok: false as const, reason: "changed_outside" as const, version: e.versions[e.versions.length - 1]!.n };
        }
        return { ok: false as const, reason: "changed_outside" as const };
      };
      if (curHash !== baseHash) return conflict();
      try {
        await this.writeAtomic(this.abs(relDisk), next, curHash);
      } catch (err) {
        if (err instanceof ChangedOutside) return conflict();
        throw err;
      }
      await this.snapshot(ix, e, cur.bytes, by === "assistant" ? "assistant" : "author"); // what was replaced
      // PLAN_RELIABILITY §3.2: only a real change of the text counts as the author's hand edit (a save with the same body doesn't)
      const norm = (t: string) => t.replace(/\r\n/g, "\n").trim();
      if (by === "author" && norm(parseDoc(cur.bytes.toString("utf8")).body) !== norm(body)) this.emit("authorEdit", e.id);
      const st = await fs.lstat(this.abs(relDisk));
      e.hash = e.writtenHash = sha(next);
      e.size = st.size;
      e.mtimeMs = st.mtimeMs;
      e.updated = now;
      await this.save(ix);
      this.emit("change", [e.id]);
      return { ok: true as const, entry: { ...e } };
    });
  }

  /** Undo of a save: to the Finder Trash ONLY if the file is exactly what we wrote, then tombstone. */
  async trashIfUnchanged(id: string, writtenHash: string): Promise<void> {
    await this.rescan();
    return this.serial(async () => {
      const ix = await this.load();
      const e = ix.docs[String(id)];
      if (!e) return; // already gone (deleted in Finder → tombstoned by the rescan)
      const relDisk = await this.diskRel(e.rel);
      const cur = await this.readSafe(this.abs(relDisk));
      if (cur === "too_large" || sha(cur.bytes) !== writtenHash) throw new Error("文档保存后被改过，没有撤销（你的修改优先）");
      await this.trasher(this.abs(relDisk));
      ix.tombstones[e.id] = { id: e.id, rel: e.rel, title: e.title, at: this.now().toISOString(), reason: "undone" };
      delete ix.docs[e.id];
      await this.save(ix);
      this.emit("change", [e.id]);
    });
  }

  /** Reveal in Finder / open with the default app / an allow-listed app. Only an INDEXED path. */
  async open(id: string, how: OpenHow): Promise<string[]> {
    if (!OPEN_HOWS.includes(how)) throw new Error("unknown way to open");
    const e = await this.get(id);
    if (!e) throw new Error("no such document");
    const abs = this.abs(await this.diskRel(e.rel));
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file");
    const argv = how === "reveal" ? ["-R", abs] : how === "default" ? [abs] : ["-a", APPS[how], abs];
    await this.opener(argv);
    return argv;
  }

  /** Keyword search over titles and bodies (joins the wiki search). */
  async search(qs: string): Promise<{ id: string; title: string; snippet: string }[]> {
    const words = qs.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const out: { id: string; title: string; snippet: string; score: number }[] = [];
    for (const e of await this.list()) {
      if (e.status !== "ok") continue;
      let body = "";
      try { const r = await this.readSafe(this.abs(await this.diskRel(e.rel))); if (r !== "too_large") body = parseDoc(r.bytes.toString("utf8")).body; } catch { continue; }
      const hay = (e.title + "\n" + body).toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const i = Math.max(0, body.toLowerCase().indexOf(words[0]!));
      out.push({ id: e.id, title: e.title, snippet: body.slice(Math.max(0, i - 30), i + 90).replace(/\s+/g, " ").trim(), score: words.filter((w) => e.title.toLowerCase().includes(w)).length });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 20).map(({ score, ...h }) => h);
  }

  /** Watch the folder as a HINT (FSEvents via fs.watch on the directory) → rescan → "change". */
  watch(): () => void {
    const watchers = new Map<string, ReturnType<typeof fsWatch>>();
    let timer: NodeJS.Timeout | undefined;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => this.rescan().catch(() => {}), 250); };
    const attach = () => {
      for (const cat of CATEGORIES) {
        if (watchers.has(cat)) continue;
        try { watchers.set(cat, fsWatch(path.join(this.root, cat), kick)); } catch { /* folder not created yet */ }
      }
    };
    attach();
    // fs.watch can miss events (iCloud, network volumes) and the folder may appear later
    const poll = setInterval(() => { attach(); kick(); }, 5000);
    poll.unref();
    return () => { clearInterval(poll); clearTimeout(timer); for (const w of watchers.values()) w.close(); };
  }
}

export class ChangedOutside extends Error {
  constructor() { super("the file changed outside the app"); }
}

/** Does reading this doc make the session untrusted? (review M4) */
export const docTaints = (e: DocEntry) => e.external || e.editedOutside || e.taintedOrigin;

/** Titles the model sees without reading anything. A title from outside the app is someone else's text, and listing it
 * would reach every later session with no taint, so those stay out: read_doc finds them by the author's words, and taints. */
export function promptDocTitles(all: DocEntry[], cap = 30): string[] {
  const own = all.filter((e) => !docTaints(e));
  const hidden = all.length - own.length;
  const listed = own.slice(0, hidden ? cap - 1 : cap).map((e) => `${e.title} [${e.id}]`);
  if (hidden) listed.push(`(+${hidden} from outside the app, titles not shown: call read_doc with the words the author used)`);
  return listed;
}

