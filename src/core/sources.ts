import { promises as fs, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { readStore, updateStore, type StoreOpts } from "./jsonFile";
import { projectRoot, sourceRepo } from "./env";
import { dataDir } from "./ingest";
import { reviewRoot } from "./reviewRoot";
import { codexSessionsDir, listHeads } from "./codexHistory";

// M4 DATA SOURCES + CONSENT. The assistant learns about the author's work only from sources
// the author has explicitly allowed, in the app, one project at a time (author, 2026-10-29).
// A "project" is a folder on this Mac; allowing it covers its Claude Code sessions
// (~/.claude/projects/<encoded path>/*.jsonl) and its git history. Newly found projects start
// UNDECIDED and are never read until the author says yes. Decisions are local, timestamped,
// revocable, and audited.
//
// Why read nightly at all: Claude Code deletes session transcripts after ~30 days by default
// (cleanupPeriodDays), so a day's development detail is lost unless it is distilled in time.

export interface ProjectSource {
  id: string; // "proj:<absolute path>"
  label: string;
  path: string;
  claudeDir: string | null; // ~/.claude/projects/<encoded>, when Claude Code has sessions for it
  sessions: number;
  lastActive: string | null; // ISO timestamp of the newest session entry
  git: boolean;
}

export type Decision = "granted" | "denied" | "undecided";
export interface ConsentRecord {
  granted: boolean;
  at: string;
  label: string;
  path: string;
  /** only on POLICY_ID: "all" = projects found later are granted too (docs/gohan/16 §13 B1) */
  scope?: "all" | "some";
  /** only on POLICY_ID: whether projects granted later by reconcile() also get project memory */
  memory?: boolean;
}

// ---- docs/gohan/16 §3 + §13 B1–B5: the three kinds of project permission ----
// `proj:<path>`          read: answer questions from it (Claude Code read-only — plain folders too)
// `memory:proj:<path>`   project memory: the nightly job collects its Claude Code sessions + git and sends them to the model.
//                        NO record = follows `proj:` (the author's existing grants keep their nightly run, no migration).
// `agents:proj:<path>`   change tasks + Codex (git projects only) — agents.ts changeAllowed() / codexAllowed()
// `policy:projects`      the author's "all projects, including later ones" choice; reconcile() turns it into explicit `proj:` records.
export const POLICY_ID = "policy:projects";
export const memoryConsentId = (projectId: string) => `memory:${projectId}`;
export function memoryOn(records: Record<string, ConsentRecord>, projectId: string): boolean {
  const m = records[memoryConsentId(projectId)];
  return m ? m.granted === true : records[projectId]?.granted === true;
}

/** Folders under the home folder that hold credentials or tool settings (docs/gohan/19 S2-1; re-review S3-c added the second
 * line): each is denied by an absolute rule (secretDirsAbs). `.claude` holds every session record (granting it would bypass
 * each project's own decision); `.codex` holds the ChatGPT token. As a PROJECT, every top-level dot folder of the home folder
 * is refused (forbiddenDir) — this list is only the absolute deny, kept explicit: `~/.claude/projects/<p>/memory` must stay
 * readable through --add-dir (coordinator 2026-11-10). */
export const SETTINGS_DIRS = [".claude", ".codex", ".ssh", ".aws", ".gnupg", ".config", ".docker", ".kube",
  ".azure", ".terraform.d", ".password-store", ".gem", ".local/share/keyrings"];
/** `/System/Volumes/Data/Users/x` is the same folder as `/Users/x` (APFS firmlink) — compare without the prefix */
const unfirm = (p: string) => p.replace(/^\/system\/volumes\/data(?=\/|$)/i, "") || "/";
/** realpath of the deepest part that still exists, the rest appended (a removed review folder under a symlinked data dir) */
const realOr = (p: string): string => {
  const abs = path.resolve(p);
  try { return realpathSync(abs); } catch { const up = path.dirname(abs); return up === abs ? abs : path.join(realOr(up), path.basename(abs)); }
};
/** every spelling of a folder we compare against: as written and after realpath, firmlink prefix off, lower case (APFS is
 * case-insensitive by default) */
const formsOf = (p: string): string[] => [...new Set([path.resolve(p), realOr(unfirm(path.resolve(p)))].map((x) => unfirm(x).replace(/\/+$/, "").toLowerCase() || "/"))];
const inside = (d: string, root: string) => d === root || d.startsWith(root === "/" ? "/" : root + "/");

/** Folders that are never read, whatever the author ticks (§3 永远不读 + docs/gohan/19 S2-1, author 2026-11-10): `/`, the home
 * folder and every folder above it, /Volumes and each disk in it, the roots of 文稿 / 桌面 / 下载, the credential and tool
 * folders (every top-level dot folder of the home folder) and all inside them, Gohan's own data folder and all inside it, and ~/Library — except subfolders
 * of iCloud Drive and of a cloud mount: `CloudStorage/GoogleDrive-*\/<drive>/<folder>` (My Drive / Shared drives themselves are
 * roots) and `CloudStorage/<other mount>/<folder>`. Refused by consent (decide / granted / reconcile), by listing and by launch. */
export function forbiddenDir(dir: string, home = os.homedir(), data = dataDir()): string | null {
  const ds = formsOf(dir), homes = formsOf(home), datas = formsOf(data);
  if (ds.includes("/")) return "磁盘根目录";
  if (ds.some((d) => homes.some((h) => h !== d && inside(h, d)))) return "主目录的上层目录";
  if (ds.some((d) => d === "/volumes" || path.dirname(d) === "/volumes")) return "磁盘根目录";
  // second re-review: the system settings folder (/etc is /private/etc after realpath)
  if (ds.some((d) => inside(d, "/etc") || inside(d, "/private/etc"))) return "系统设置目录";
  if (ds.some((d) => datas.some((r) => inside(d, r)))) return "Gohan 的数据目录";
  for (const d of ds) for (const h of homes) {
    if (!inside(d, h)) continue;
    const rel = d === h ? [] : d.slice(h.length + 1).split("/");
    if (!rel.length) return "主目录";
    if (rel.length === 1 && rel[0] === "documents") return "“文稿”根目录";
    if (rel.length === 1 && rel[0] === "desktop") return "“桌面”根目录";
    if (rel.length === 1 && rel[0] === "downloads") return "“下载”根目录";
    // re-review S3-c: every top-level dot folder (~/.azure, ~/.password-store, ~/.local …) and all inside it, not a list
    if (rel[0]!.startsWith(".")) return "凭据或工具设置目录";
    if (rel[0] !== "library") continue;
    if (rel[1] === "mobile documents" && rel[2] === "com~apple~clouddocs") return rel.length > 3 ? null : "iCloud 云盘根目录";
    if (rel[1] === "cloudstorage" && rel.length >= 3) {
      const need = rel[2]!.startsWith("googledrive-") ? 5 : 4; // mount / drive / folder — or mount / folder
      return rel.length >= need ? null : "云盘根目录";
    }
    return "资源库（~/Library）";
  }
  return null;
}
export class ForbiddenDirError extends Error {}

/** Files no agent may open in any project (B4) — secrets and credentials. Not `.pdf` (the grounding exclude list blocks
 * those; this list must not). Glob syntax works for both Claude Code `Read(...)` deny rules and Codex permission profiles
 * (probe 2026-11-10: research note in the S1 report; re-run with `npm run probe:deny`). docs/gohan/19 S2-4 added the
 * second block (all of them, the author decided 2026-11-10). */
export const SECRET_FILES = [
  ".env", ".env.*", ".envrc", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", ".netrc", ".npmrc", ".pypirc", ".pgpass", ".git-credentials",
  "credentials.json", "client_secret*.json", "*service-account*.json", "*.mobileprovision",
  "token.json", "auth.json", "token.pickle", "*.tfstate", "*.tfstate.*", "*.tfvars", "secrets.toml", "serviceAccountKey*.json",
  "application_default_credentials.json", ".yarnrc.yml", "kubeconfig", "*.ovpn", ".htpasswd",
];
export const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".docker", ".kube", ".azure", ".terraform.d", ".password-store", ".gem", ".local/share/keyrings"];
/** Paths inside a project (not just a name): `.git/config` can hold a token in a remote URL (`https://user:TOKEN@…`); so can a
 * submodule's `.git/modules/<x>/config` (re-review S3-c). */
export const SECRET_PATHS = [".git/config", ".git/modules/**/config"];
/** `**\/<name>` for every secret file and path, `**\/<dir>/**` for every secret folder — relative to the agent's folder */
export const secretGlobs = (): string[] => [...SECRET_FILES.map((f) => `**/${f}`), ...SECRET_PATHS.map((f) => `**/${f}`), ...SECRET_DIRS.map((d) => `**/${d}/**`)];
/** docs/gohan/19 S2-1 + S3-7: absolute folders denied on top of the relative globs — a relative `**\/.aws/**` misses when the
 * agent's folder IS `.aws`. The credential folders in the home folder (SETTINGS_DIRS minus `.claude`: a read task reads its
 * own `~/.claude/projects/<p>/memory`; `.claude` is kept out by forbiddenDir and the working-directory limit) and Gohan's
 * data folder (session token, consent, wiki, task results — PLAN_AGENTS #12). Each in every spelling: as written, after
 * realpath, and through the `/System/Volumes/Data` firmlink. No trailing slash. */
export function secretDirsAbs(home = os.homedir(), data = dataDir()): string[] {
  const spell = (p: string) => { const a = path.resolve(p), r = realOr(a); return [a, r, ...[a, r].filter((x) => !x.startsWith("/System/Volumes/Data/")).map((x) => "/System/Volumes/Data" + x)]; };
  return [...new Set([...SETTINGS_DIRS.filter((d) => d !== ".claude").map((d) => path.join(home, d)), data].flatMap(spell))];
}

export function claudeProjectsDir(): string {
  return process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");
}

async function readSlice(file: string, fromEnd: boolean, bytes = 64 * 1024): Promise<string> {
  try {
    const fh = await fs.open(file, "r");
    const { size } = await fh.stat();
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, fromEnd ? size - len : 0);
    await fh.close();
    return buf.toString("utf8");
  } catch {
    return "";
  }
}
const CWD = /"cwd":"((?:[^"\\]|\\.)*)"/;

/** The project's real path, from a transcript's `cwd` (dashes in the folder name are ambiguous).
 * Transcripts total hundreds of MB, so read heads first (smallest file first) and fall back to
 * one full read — a file can open with >64KB of attachments before any cwd (caught in review:
 * a 45-session project vanished when only heads were read). */
async function projectPathOf(files: string[]): Promise<string | null> {
  const bySize = (await Promise.all(files.map(async (f) => ({ f, size: (await fs.stat(f).catch(() => null))?.size ?? 0 })))).sort((a, b) => a.size - b.size);
  for (const { f } of bySize) {
    const m = (await readSlice(f, false)).match(CWD);
    if (m) return JSON.parse(`"${m[1]}"`);
  }
  for (const { f } of bySize) {
    const m = (await fs.readFile(f, "utf8").catch(() => "")).match(CWD);
    if (m) return JSON.parse(`"${m[1]}"`);
  }
  return null;
}

/** Newest activity = the last `timestamp` in each transcript's TAIL (file mtimes drift — the
 * system touches old transcripts, which made a 66-day-old project read as "yesterday"). */
async function newestTimestamp(files: string[]): Promise<string | null> {
  let best: string | null = null;
  for (const f of files) {
    const all = (await readSlice(f, true)).match(/"timestamp":"([^"]+)"/g) ?? [];
    const last = all.length ? all[all.length - 1]!.slice(13, -1) : null;
    if (last && (!best || last > best)) best = last;
  }
  return best;
}

/** docs/gohan/16 §13 B9: the folders where Gohan runs a relay's review step (Claude Code there leaves session records under
 * ~/.claude/projects). They are never a project: never listed, never granted, so never imported. */
// F2: the review root moved out of the data folder ($TMPDIR/gohan-review, reviewRoot.ts); the old one stays listed so
// session records left there before the move are still never a project
export function gohanRunDirs(): string[] { return [reviewRoot(), path.join(dataDir(), "agents", "review")]; }
/** Is `p` one of those folders or inside one — compared both as written and after realpath (a review folder may be gone already). */
export function underGohanRunDir(p: string, roots = gohanRunDirs()): boolean {
  const forms = [...new Set([path.resolve(p), realOr(p)])];
  return roots.flatMap((r) => [...new Set([path.resolve(r), realOr(r)])]).some((r) => forms.some((f) => f === r || f.startsWith(r + path.sep)));
}

/** The Codex sessions folder to read alongside `ccDir`: the real one only when the Claude Code folder is the real one too —
 * a caller (a test) that points at a fixture Claude Code folder never reads this Mac's real Codex sessions by accident. */
export const codexDirFor = (ccDir: string): string | null => (ccDir === claudeProjectsDir() ? codexSessionsDir() : null);

/** Every project on this Mac the assistant COULD read: Claude Code projects, Codex working folders (B12: first lines only) and
 * configured repos — never Gohan's own run folders. Forbidden folders are listed here and refused by every consumer. */
export async function discoverSources(extraRepos: string[] = [], ccDir = claudeProjectsDir(), skip = gohanRunDirs(), codexDir: string | null = codexDirFor(ccDir)): Promise<ProjectSource[]> {
  const byPath = new Map<string, ProjectSource>();
  const add = (p: Omit<ProjectSource, "id" | "label" | "git">) => {
    if (underGohanRunDir(p.path, skip)) return;
    const prev = byPath.get(p.path);
    if (prev) {
      prev.sessions += p.sessions;
      prev.claudeDir ??= p.claudeDir;
      if (p.lastActive && (!prev.lastActive || p.lastActive > prev.lastActive)) prev.lastActive = p.lastActive;
      return;
    }
    byPath.set(p.path, { ...p, id: `proj:${p.path}`, label: p.path === os.homedir() ? "主目录" : path.basename(p.path), git: existsSync(path.join(p.path, ".git")) });
  };
  let dirs: string[] = [];
  try {
    dirs = (await fs.readdir(ccDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    /* no Claude Code on this machine */
  }
  for (const name of dirs) {
    const dir = path.join(ccDir, name);
    const files = (await fs.readdir(dir)).filter((n) => n.endsWith(".jsonl")).map((n) => path.join(dir, n));
    if (!files.length) continue; // only memory notes left — nothing to read
    const cwd = await projectPathOf(files);
    if (!cwd) continue;
    add({ path: cwd, claudeDir: dir, sessions: files.length, lastActive: await newestTimestamp(files) });
  }
  if (codexDir) {
    // the user's own sessions only (exec runs and subagents are skipped by the parser); a broken folder hides nothing else
    const { heads } = await listHeads(codexDir).catch(() => ({ heads: [] as Awaited<ReturnType<typeof listHeads>>["heads"] }));
    for (const h of heads) add({ path: h.cwd, claudeDir: null, sessions: 1, lastActive: h.startedAt });
  }
  for (const repo of extraRepos) if (repo && existsSync(repo)) add({ path: path.resolve(repo), claudeDir: null, sessions: 0, lastActive: null });
  return [...byPath.values()].sort((a, b) => (b.lastActive ?? "").localeCompare(a.lastActive ?? "") || a.label.localeCompare(b.label));
}

export const CONSENT: StoreOpts<Record<string, ConsentRecord>> = { name: "项目授权", fallback: () => ({}),
  guard: (x): x is Record<string, ConsentRecord> => !!x && typeof x === "object" && !Array.isArray(x) && Object.values(x).every((r: any) => !!r && typeof r === "object" && typeof r.granted === "boolean") };
export class ConsentStore {
  constructor(private readonly root: string) {}
  private file() {
    return path.join(this.root, "consent.json");
  }
  /** PLAN_IMPROVE 1.1: a broken file reads as NOTHING granted (fail-closed) and is never overwritten; decisions refuse */
  async all(): Promise<Record<string, ConsentRecord>> {
    return readStore(this.file(), CONSENT).catch(() => ({} as Record<string, ConsentRecord>));
  }
  /** the settings page says so instead of showing a switch that would then refuse */
  async broken(): Promise<boolean> {
    return readStore(this.file(), CONSENT).then(() => false, () => true);
  }
  async decision(id: string): Promise<Decision> {
    const r = (await this.all())[id];
    return r ? (r.granted ? "granted" : "denied") : "undecided";
  }
  async decide(sources: ProjectSource[], granted: boolean, o: { kind?: "read" | "memory"; by?: string } = {}): Promise<void> {
    // B1/B5: a forbidden folder is never written as granted — refused here, so every caller (page, CLI, card) is covered
    const bad = granted ? sources.filter((s) => s.id.startsWith("proj:") && forbiddenDir(s.path)) : [];
    if (bad.length) throw new ForbiddenDirError(`这些文件夹永远不读：${bad.map((s) => `${s.label}（${forbiddenDir(s.path)}）`).join("、")}`);
    const id = (s: ProjectSource) => (o.kind === "memory" ? memoryConsentId(s.id) : s.id);
    const at = new Date().toISOString();
    await updateStore(this.file(), CONSENT, (all) => {
      for (const s of sources) all[id(s)] = { granted, at, label: s.label, path: s.path };
      return all;
    });
    await this.audit({ at, granted, ids: sources.map(id), ...(o.by ? { by: o.by } : {}) });
  }
  /** One 设置 save (docs/gohan/21 §17.1 S2-1): read and memory decisions written in ONE store update, so a failure or a
   * nightly run in between can never see a read grant without the memory record that goes with it (memory would follow
   * read). A forbidden folder is refused before anything is written. Audited per kind, memory first. */
  async applyDecisions(d: { policy?: { scope: "all" | "some"; memory: boolean }; grant?: ProjectSource[]; deny?: ProjectSource[]; memoryOn?: ProjectSource[]; memoryOff?: ProjectSource[] }): Promise<void> {
    const bad = [...(d.grant ?? []), ...(d.memoryOn ?? [])].filter((s) => s.id.startsWith("proj:") && forbiddenDir(s.path));
    if (bad.length) throw new ForbiddenDirError(`这些文件夹永远不读：${bad.map((s) => `${s.label}（${forbiddenDir(s.path)}）`).join("、")}`);
    const at = new Date().toISOString();
    const rec = (s: ProjectSource, granted: boolean) => ({ granted, at, label: s.label, path: s.path });
    if (!d.policy && ![d.grant, d.deny, d.memoryOn, d.memoryOff].some((x) => x?.length)) return;
    const changeOff: string[] = [];
    await updateStore(this.file(), CONSENT, (all) => {
      // the 授权方式 goes in the same write (review of b3d2769, S2-2): a reconcile can never run between it and the decisions
      if (d.policy) all[POLICY_ID] = { granted: d.policy.scope === "all", at, label: "项目授权方式", path: "", scope: d.policy.scope, memory: d.policy.memory };
      for (const s of d.memoryOn ?? []) all[memoryConsentId(s.id)] = rec(s, true);
      for (const s of d.memoryOff ?? []) all[memoryConsentId(s.id)] = rec(s, false);
      for (const s of d.grant ?? []) {
        // reading back ON for a project that wasn't readable: 修改和 Codex stays off until it is confirmed again in the row
        // (review of a7fb2e2, S3-2 — a change grant left behind by a race can't come back silently)
        const ag = `agents:${s.id}`;
        if (all[s.id]?.granted !== true && all[ag]?.granted) { all[ag] = { ...all[ag]!, granted: false, at }; changeOff.push(ag); }
        all[s.id] = rec(s, true);
      }
      for (const s of d.deny ?? []) {
        all[s.id] = rec(s, false);
        // reading off also switches 修改和 Codex off, here for every caller (review of b3d2769, S2-1): switching reading back
        // on must never bring change back without its confirm. Same id as agents.ts agentsConsentId (no import: a cycle).
        const ag = `agents:${s.id}`;
        if (all[ag]?.granted) { all[ag] = { ...all[ag]!, granted: false, at }; changeOff.push(ag); }
      }
      return all;
    });
    // every audit line of this save in ONE append (review of a7fb2e2, S3-1): a failure can't keep the later lines out
    const lines: Record<string, unknown>[] = [];
    if (d.policy) lines.push({ at, granted: d.policy.scope === "all", ids: [POLICY_ID], scope: d.policy.scope, memory: d.policy.memory });
    if (changeOff.length) lines.push({ at, granted: false, ids: changeOff, by: "read-change" });
    if (d.memoryOn?.length) lines.push({ at, granted: true, ids: d.memoryOn.map((s) => memoryConsentId(s.id)) });
    if (d.memoryOff?.length) lines.push({ at, granted: false, ids: d.memoryOff.map((s) => memoryConsentId(s.id)) });
    if (d.grant?.length) lines.push({ at, granted: true, ids: d.grant.map((s) => s.id) });
    if (d.deny?.length) lines.push({ at, granted: false, ids: d.deny.map((s) => s.id) });
    if (lines.length) await fs.appendFile(path.join(this.root, "consent-audit.jsonl"), lines.map((l) => JSON.stringify(l) + "\n").join(""));
  }
  /** The chat card's 总是允许 (author 2026-11-11): read granted and — when the project has no memory decision yet — memory
   * written as off, in ONE store write, so no failure or concurrent nightly can ever see the read grant without the
   * memory record (memory would follow read). The existence check happens under the store lock. */
  async grantReadOnly(src: ProjectSource): Promise<void> {
    if (src.id.startsWith("proj:") && forbiddenDir(src.path)) throw new ForbiddenDirError(`这些文件夹永远不读：${src.label}（${forbiddenDir(src.path)}）`);
    const at = new Date().toISOString();
    const ids = [src.id];
    await updateStore(this.file(), CONSENT, (all) => {
      if (!all[memoryConsentId(src.id)]) { all[memoryConsentId(src.id)] = { granted: false, at, label: src.label, path: src.path }; ids.push(memoryConsentId(src.id)); }
      all[src.id] = { granted: true, at, label: src.label, path: src.path };
      return all;
    });
    // memory-off first: if an append fails, the safer half is the one on record
    if (ids.length > 1) await this.audit({ at, granted: false, ids: [memoryConsentId(src.id)], by: "card:always" });
    await this.audit({ at, granted: true, ids: [src.id], by: "card:always" });
  }
  private audit(entry: Record<string, unknown>) {
    return fs.appendFile(path.join(this.root, "consent-audit.jsonl"), JSON.stringify(entry) + "\n");
  }
  /** A non-project source (e.g. "cal:apple"), decided by the author in the app or the CLI. */
  async decideOne(id: string, label: string, granted: boolean): Promise<void> {
    await this.decide([{ id, label, path: "" } as ProjectSource], granted);
  }
  /** Only the sources the author said yes to — the ONLY ones any reader may touch. */
  async granted(sources: ProjectSource[]): Promise<ProjectSource[]> {
    const all = await this.all();
    return sources.filter((s) => all[s.id]?.granted === true && !forbiddenDir(s.path));
  }
  async policy(): Promise<{ scope: "all" | "some"; memory: boolean } | null> {
    const r = (await this.all())[POLICY_ID];
    return r && (r.scope === "all" || r.scope === "some") ? { scope: r.scope, memory: r.memory === true } : null;
  }
  async setPolicy(scope: "all" | "some", memory: boolean): Promise<void> {
    const at = new Date().toISOString();
    await updateStore(this.file(), CONSENT, (all) => { all[POLICY_ID] = { granted: scope === "all", at, label: "项目授权方式", path: "", scope, memory }; return all; });
    await this.audit({ at, granted: scope === "all", ids: [POLICY_ID], scope, memory });
  }
  /** B1: with the "all" policy, every project found that has NO decision yet becomes an explicit grant (read, and memory as
   * the policy says), audited. A project the author refused is never flipped; a forbidden folder is never written.
   * Returns what was added. Without the policy (or with "some") nothing happens — a new project stays undecided.
   * Gohan's own code (its source checkout and the deployed copy) is never granted automatically — the author decided
   * 2026-11-10 that "all" means the user's projects, not Gohan itself; it can still be ticked by hand. */
  async reconcile(sources: ProjectSource[], gohanPaths: string[] = gohanOwnPaths()): Promise<ProjectSource[]> {
    const pol = await this.policy().catch(() => null);
    if (pol?.scope !== "all") return [];
    const all = await this.all();
    const fresh = sources.filter((s) => s.id.startsWith("proj:") && !all[s.id] && !forbiddenDir(s.path) && !isGohanOwn(s.path, gohanPaths));
    if (!fresh.length) return [];
    // read and memory in ONE write (re-checked under the lock): with memory off, a failure between two writes would leave
    // read granted with no memory record, and memory would follow read (review of 0b55ecd; same fix as grantReadOnly)
    const at = new Date().toISOString();
    const added: ProjectSource[] = [], memWritten: ProjectSource[] = [];
    await updateStore(this.file(), CONSENT, (cur) => {
      for (const s of fresh) {
        if (cur[s.id]) continue;
        // a memory choice she already made (e.g. under "only these") stays hers — 21 §17.1 S1-2
        if (!cur[memoryConsentId(s.id)]) { cur[memoryConsentId(s.id)] = { granted: pol.memory, at, label: s.label, path: s.path }; memWritten.push(s); }
        cur[s.id] = { granted: true, at, label: s.label, path: s.path };
        added.push(s);
      }
      return cur;
    });
    if (!added.length) return [];
    if (memWritten.length) await this.audit({ at, granted: pol.memory, ids: memWritten.map((s) => memoryConsentId(s.id)), by: "policy:all" });
    await this.audit({ at, granted: true, ids: added.map((s) => s.id), by: "policy:all" });
    return added;
  }
}

/** Gohan's own code: its source checkout and the copy it runs from (the deployed copy's `.git` points at the source). */
export const gohanOwnPaths = (): string[] => [sourceRepo(), projectRoot()];
/** A small regular file's text, or null — never blocks on a FIFO or reads a device or a huge file (`.git`, `commondir`). */
function smallFile(f: string): string | null {
  try { const st = statSync(f); return st.isFile() && st.size <= 4096 ? readFileSync(f, "utf8") : null; } catch { return null; }
}
/** The git repository a folder belongs to, as its common git directory (realpath, firmlink prefix off), or null. Looks at
 * `<dir>/.git` — a directory (a normal checkout), or a file `gitdir: <dir>` (a linked worktree or a submodule) whose
 * `commondir` names the shared directory. `walk` also looks in the parent folders (for a project inside a checkout);
 * once a `.git` is found it is the answer — a broken one gives null, never the repository above it. Reads small files
 * only and never runs git: this is called for every project listed. */
export function gitCommonDir(dir: string, walk = true): string | null {
  let d = realOr(dir); // through symlinks first, so a link to a folder inside a checkout walks up that checkout
  for (;;) {
    const dot = path.join(d, ".git");
    let st;
    try { st = statSync(dot); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return null; st = null; }
    if (st) {
      try {
        if (st.isDirectory()) return unfirm(realpathSync(dot));
        const m = smallFile(dot)?.match(/^gitdir:\s*(.+?)\s*$/m);
        if (!m) return null;
        const gitdir = path.resolve(d, m[1]!);
        const rel = smallFile(path.join(gitdir, "commondir"));
        return unfirm(realpathSync(rel === null ? gitdir : path.resolve(gitdir, rel.trim()))); // a submodule has no commondir
      } catch { return null; }
    }
    const up = path.dirname(d);
    if (!walk || up === d) return null;
    d = up;
  }
}

const ownCommon = new Map<string, Set<string>>();
/** Gohan's own repositories, once per process (the list is fixed): only a `.git` directly in each of Gohan's folders —
 * a copy without one (an unpacked zip) must not adopt the repository above it, or a dotfiles repo at HOME would make
 * every project "Gohan's own". */
function gohanCommonDirs(gohanPaths: string[]): Set<string> {
  const key = gohanPaths.join("\0");
  let set = ownCommon.get(key);
  if (!set) {
    const found = gohanPaths.map((g) => gitCommonDir(g, false));
    set = new Set(found.filter((c): c is string => !!c).map((c) => c.toLowerCase()));
    // cached only when every folder answered: a .git briefly unreadable at the first call must not stick until restart
    // (a copy that has no .git at all simply asks again each time — a few stat calls)
    if (found.every((c) => c)) ownCommon.set(key, set);
  }
  return set;
}

/** The author decided 2026-11-10 that "all projects" means the user's projects, not Gohan itself: never granted by the
 * "all" policy (reconcile) and never pre-ticked on the consent page; it can still be ticked by hand. "Gohan itself"
 * (author 2026-11-11) is every checkout of Gohan's repository — the source, the deployed copy, development worktrees —
 * and any folder inside one, recognised by the shared git directory, never by a name or a path prefix. */
export function isGohanOwn(dir: string, gohanPaths: string[] = gohanOwnPaths()): boolean {
  // realpath of what exists (a folder may be gone or not created yet), firmlink prefix off, case-insensitive like APFS
  const norm = (p: string) => unfirm(realOr(p)).toLowerCase();
  const d = norm(dir);
  if (gohanPaths.some((g) => { const n = norm(g); return d === n || d.startsWith(n.endsWith(path.sep) ? n : n + path.sep); })) return true;
  const own = gohanCommonDirs(gohanPaths);
  const mine = own.size ? gitCommonDir(dir) : null;
  return !!mine && own.has(mine.toLowerCase());
}

// ---- reading one day of Claude Code work (only for granted sources) ----

export interface SessionDigest {
  sessionId: string;
  title: string;
  project: string;
  start: string;
  end: string;
  asks: string[]; // what the author asked (their own words, trimmed)
  replies: string[]; // what Claude said back (text only — no thinking, no tool payloads)
  filesChanged: string[];
}

const localDay = (iso: string) => new Date(iso).toLocaleDateString("sv-SE"); // YYYY-MM-DD in local time

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n");
  return "";
}

/** Digest of every session of `source` that has activity on `day` (local YYYY-MM-DD). */
export async function readClaudeCodeDay(source: ProjectSource, day: string, maxChars = 600): Promise<SessionDigest[]> {
  if (!source.claudeDir) return [];
  const out: SessionDigest[] = [];
  const files = (await fs.readdir(source.claudeDir)).filter((n) => n.endsWith(".jsonl"));
  for (const name of files) {
    const text = await fs.readFile(path.join(source.claudeDir, name), "utf8").catch(() => "");
    const d: SessionDigest = { sessionId: name.replace(/\.jsonl$/, ""), title: "", project: source.label, start: "", end: "", asks: [], replies: [], filesChanged: [] };
    const files = new Set<string>();
    for (const line of text.split("\n")) {
      if (!line) continue;
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "ai-title" && typeof e.aiTitle === "string") d.title = e.aiTitle;
      if ((e.type !== "user" && e.type !== "assistant") || e.isSidechain || !e.timestamp || localDay(e.timestamp) !== day) continue;
      d.start ||= e.timestamp;
      d.end = e.timestamp;
      const content = e.message?.content;
      if (e.type === "user") {
        const t = textOf(content).trim(); // tool results come back as user turns with no text → skipped
        if (t && !t.startsWith("<")) d.asks.push(t.slice(0, maxChars));
      } else {
        const t = textOf(content).trim();
        if (t) d.replies.push(t.slice(0, maxChars));
        if (Array.isArray(content))
          for (const b of content)
            if (b?.type === "tool_use" && /^(Edit|Write|NotebookEdit|MultiEdit)$/.test(b.name) && b.input?.file_path) files.add(String(b.input.file_path));
      }
    }
    if (!d.start) continue;
    d.filesChanged = [...files].map((f) => path.relative(source.path, f) || f);
    out.push(d);
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/** One local day's git commits of a project (subjects only). */
export async function gitDay(repo: string, day: string): Promise<{ hash: string; subject: string }[]> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  try {
    const { stdout } = await promisify(execFile)("git", ["-C", repo, "log", `--since=${day} 00:00:00`, `--until=${day} 23:59:59`, "--pretty=%h|%s"], { maxBuffer: 8 * 1024 * 1024 });
    return stdout.split("\n").filter(Boolean).map((l) => { const i = l.indexOf("|"); return { hash: l.slice(0, i), subject: l.slice(i + 1) }; });
  } catch {
    return [];
  }
}

const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }); // local time

/** Compact, model-ready text of one project's day: Claude Code sessions + commits. */
export async function projectDayText(source: ProjectSource, day: string, maxTotal = 12000): Promise<string> {
  const sessions = await readClaudeCodeDay(source, day, 300);
  const commits = source.git ? await gitDay(source.path, day) : [];
  if (!sessions.length && !commits.length) return `No activity in ${source.label} on ${day}.`;
  const parts: string[] = [`Project ${source.label} — ${day}`];
  for (const s of sessions) {
    parts.push(`\nClaude Code session "${s.title || "untitled"}" (${hm(s.start)}–${hm(s.end)})`);
    s.asks.slice(0, 6).forEach((a) => parts.push(`  author asked: ${a}`));
    s.replies.slice(-4).forEach((r) => parts.push(`  Claude said: ${r}`));
    if (s.filesChanged.length) parts.push(`  files changed: ${s.filesChanged.slice(0, 12).join(", ")}`);
  }
  if (commits.length) parts.push(`\nCommits: ${commits.map((c) => `${c.hash} ${c.subject}`).join("; ")}`);
  const text = parts.join("\n");
  return text.length > maxTotal ? text.slice(0, maxTotal) + "\n…(truncated)" : text;
}
