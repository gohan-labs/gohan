import { execFile } from "node:child_process";
import { promises as fs, constants as FS } from "node:fs";
import path from "node:path";
import os from "node:os";
import { agentEnv } from "./agents";
import { readStore, writeJsonAtomic, type StoreOpts } from "./jsonFile";

// PLAN_AGENTS §17d + §17f — the terminal panel v1 (the author chose Terminal.app, §17c B): OUR tmux server
// (`-S <dataDir>/tmux/jarvis`, our config, a clean env) holds the author's shells `me-<n>`; 「打开」 writes a one-line
// .command file and `open -a Terminal` runs it. No web terminal, no osascript, no tool for the model.
//   Exact targets ALWAYS (`-t '=name'`): tmux prefix-matches `me-1` to `me-10` (verified 2026-10-31).
//   No endpoint takes a command, a path or keys; names are ours and validated; tmux is the truth for the list.
// T2 (§17i/§17j): `jv-<task>` = a finished Claude Code task resumed by the author (「接手」, takeover.ts) — argv form,
//   no shell; its row needs its exact pane; merge/discard wait while it lives (agents.ts).

export const NAME = /^(me|jv)-[a-z0-9]{1,16}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/; // single-quoting in the .command line stays trivially correct
const MAX_SESSIONS = 10, MIN_GAP_MS = 1000;
/** Variable NAMES that must never be in our tmux server's global env (an author-started server, review §17f #3). */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

export class TermUnavailable extends Error {}
export class TermRefused extends Error {}
export interface TermRow { name: string; label: string; project: string; created: number; attached: number; activity: number; manual: string; kind: "shell" | "agent"; task?: string }
/** T2 (§17i #5): an agent row also records its pane — shown only while tmux still has that exact pane */
interface Rec { id: string; name: string; project: string; created: number; kind?: "agent"; task?: string; label?: string; pane?: { id: string; pid: number } }
/** 「接手」 (§17i/§17j): what the server decided — the cwd, the binary and the settings are never from the request */
export interface AgentSpec { task: string; cwd: string; claude: string; session: string; settings: string; label: string; project: string }
interface Records { seq: number; sessions: Rec[] }
export const TERMINALS: StoreOpts<Records> = { name: "终端会话", mode: 0o600, fallback: () => ({ seq: 0, sessions: [] }),
  guard: (x: any): x is Records => !!x && Number.isSafeInteger(x.seq) && x.seq >= 0 && Array.isArray(x.sessions) && x.sessions.every((s: any) => !!s && typeof s.id === "string" && typeof s.name === "string" && NAME.test(s.name) && typeof s.project === "string" && Number.isFinite(s.created) && (s.kind === undefined || s.kind === "agent") && (s.pane === undefined || (!!s.pane && typeof s.pane.id === "string" && Number.isSafeInteger(s.pane.pid)))) };
export interface TermDeps {
  dataDir: string;
  /** read-consent projects: the only folders a new shell may start in (+ $HOME) */
  projects: () => Promise<{ id: string; label: string; path: string }[]>;
  /** `/usr/bin/open` by default; tests and data copies pass a recorder */
  open?: (args: string[]) => Promise<void>;
  tmux?: string; home?: string; now?: () => number; env?: NodeJS.ProcessEnv;
  /** tests: a fixed shell so the author's ~/.zsh* never enters a canary check */
  shell?: string;
}

const run = (bin: string, args: string[], env: Record<string, string>) => new Promise<{ ok: boolean; out: string; err: string }>((res) =>
  execFile(bin, args, { env, timeout: 10_000, maxBuffer: 1024 * 1024 }, (e, out, err) => res({ ok: !e, out: String(out), err: String(err) })));
const q = (s: string) => `'${s}'`; // only ever applied to SAFE_PATH / NAME-checked strings

/** An absolute, regular-file tmux — resolved once; never the Terminal shell's PATH or an alias (§17f #1). */
export async function findTmux(candidates = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]): Promise<string | null> {
  // the stable link (/opt/homebrew/bin/tmux), not its versioned Cellar target: a Homebrew upgrade must not break the
  // 「手动」 line; stat() follows the link, so it still must lead to a regular executable file
  for (const c of candidates) { try { const st = await fs.stat(c); if (st.isFile()) { await fs.access(c, FS.X_OK); return c; } } catch {} }
  return null;
}

export class TermService {
  readonly dir: string; readonly sock: string; private readonly conf: string; private readonly recFile: string; private lastAction = 0; private bin: string | null = null;
  constructor(private readonly d: TermDeps) {
    this.dir = path.join(d.dataDir, "tmux"); this.sock = path.join(this.dir, "jarvis");
    this.conf = path.join(this.dir, "jarvis.conf"); this.recFile = path.join(this.dir, "sessions.json");
  }
  private now() { return this.d.now?.() ?? Date.now(); }
  private env(): Record<string, string> { return agentEnv(this.d.env ?? process.env); } // never the app's .env keys (§17b #4)

  /** Everything that must hold before tmux is touched; the reason is shown on the list. */
  async ready(): Promise<string> {
    const tmux = this.d.tmux ?? (await findTmux());
    if (!tmux) throw new TermUnavailable("没有找到 tmux（Homebrew：brew install tmux）——终端功能关闭");
    if (!SAFE_PATH.test(this.sock) || Buffer.byteLength(this.sock) >= 100 || !SAFE_PATH.test(tmux)) throw new TermUnavailable(`终端的连接文件路径不合适（太长或含空格、引号）：${this.sock}——终端功能关闭`);
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(this.dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid!()) throw new TermUnavailable("终端文件夹不是你自己的普通文件夹——终端功能关闭");
    if ((st.mode & 0o777) !== 0o700) await fs.chmod(this.dir, 0o700);
    await fs.writeFile(this.conf, [
      "# written by the assistant — our tmux server never reads ~/.tmux.conf (PLAN_AGENTS §17f #3)",
      'set -g update-environment ""', "set -g set-clipboard off", "set -g allow-rename off", "set -g history-limit 20000",
      ...(this.d.shell ? [`set -g default-shell ${this.d.shell}`] : []), "",
    ].join("\n"), { mode: 0o600 });
    return (this.bin = tmux);
  }
  private async tm(args: string[]) { const tmux = await this.ready(); return run(tmux, ["-f", this.conf, "-S", this.sock, ...args], this.env()); }
  private records(): Promise<Records> { return readStore(this.recFile, TERMINALS); }
  private async save(r: Records) { await this.records(); await writeJsonAtomic(this.recFile, r, 0o600); }
  private async panes(): Promise<Set<string>> {
    const r = await this.tm(["list-panes", "-a", "-F", "#{session_id}|#{pane_id}|#{pane_pid}"]);
    return new Set(r.ok ? r.out.split("\n").filter(Boolean) : []);
  }
  private async live(): Promise<{ id: string; name: string; created: number; attached: number; activity: number }[]> {
    // tmux rewrites a TAB in -F output to "_" (found in T1's tests) → "|", and the NAME LAST: a hand-made name may
    // contain anything, the four fields before it can't
    const r = await this.tm(["list-sessions", "-F", "#{session_id}|#{session_created}|#{session_attached}|#{session_activity}|#{session_name}"]);
    if (!r.ok) return []; // no server yet
    return r.out.split("\n").filter(Boolean).map((l) => { const [id, c, a, act, ...rest] = l.split("|"); return { id: id!, name: rest.join("|"), created: Number(c), attached: Number(a), activity: Number(act) }; });
  }
  private rate() { const t = this.now(); if (t - this.lastAction < MIN_GAP_MS) throw new TermRefused("太快了——稍等一下再点"); this.lastAction = t; }

  /** tmux ∩ our records, joined on session_id AND name; stale records dropped; hand-made sessions hidden (§17f #7). */
  async list(): Promise<TermRow[]> {
    const [live, rec] = [await this.live(), await this.records()];
    const panes = rec.sessions.some((s) => s.kind === "agent") ? await this.panes() : new Set<string>();
    // an agent row also needs ITS pane (§17i #5; pane_current_command is useless — it reads "2.1.316")
    const keep = rec.sessions.filter((s) => live.some((l) => l.id === s.id && l.name === s.name) && (s.kind !== "agent" || (!!s.pane && panes.has(`${s.id}|${s.pane.id}|${s.pane.pid}`))));
    if (keep.length !== rec.sessions.length) await this.save({ ...rec, sessions: keep });
    return keep.map((s) => { const l = live.find((x) => x.id === s.id)!; return { name: s.name, label: s.kind === "agent" ? s.label ?? s.name : `我的终端 ${s.name.slice(3)}`, project: s.project, created: s.created, attached: l.attached, activity: l.activity, manual: this.attachLine(s.name), kind: s.kind === "agent" ? "agent" : "shell", ...(s.task ? { task: s.task } : {}) }; });
  }

  /** A new shell for the author in a read-allowed project (by id) or $HOME. Never a command, never a path from outside. */
  async create(projectId: string | null): Promise<TermRow> {
    this.rate();
    const tmuxOk = await this.ready();
    let cwd = this.d.home ?? os.homedir(), label = "主目录";
    if (projectId) {
      const p = (await this.d.projects()).find((x) => x.id === projectId);
      if (!p) throw new TermRefused("这个项目没有允许读取——只能在允许的项目或主目录里开终端");
      cwd = await fs.realpath(p.path); label = p.label;
      if (!(await fs.stat(cwd)).isDirectory()) throw new TermRefused("项目文件夹不在了");
    }
    await this.preflight(tmuxOk);
    const rec = await this.records();
    const name = `me-${rec.seq + 1}`; // never reused (§17f #1)
    const r = await this.spawn(tmuxOk, ["new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, "-c", cwd]);
    if (!r.ok) throw new TermRefused(`开不了终端：${r.err.slice(0, 120)}`);
    const id = r.out.trim();
    rec.seq += 1; rec.sessions.push({ id, name, project: label, created: this.now() }); await this.save(rec);
    return (await this.list()).find((x) => x.name === name)!;
  }
  /** ≤ 10 sessions; a server someone started by hand on our socket with keys in its env → refuse (§17f #3) */
  private async preflight(tmux: string) {
    if ((await this.list()).length >= MAX_SESSIONS) throw new TermRefused(`已经有 ${MAX_SESSIONS} 个终端了——先在终端里输入 exit 关掉一个`);
    const g = await this.tm(["show-environment", "-g"]);
    if (g.ok) { const bad = g.out.split("\n").map((l) => l.replace(/^-/, "").split("=")[0]!).filter((n) => SECRET_NAME.test(n)); if (bad.length) throw new TermRefused(`终端服务的环境里有密钥类变量（${bad.slice(0, 3).join("、")}）——为安全没有开新终端；在终端里运行 ${tmux} -S ${this.sock} kill-server 后重试`); }
  }
  /** detached: the tmux server must not live in node's process group (survives `tsx watch` restarts) */
  private spawn(tmux: string, args: string[]) {
    return new Promise<{ ok: boolean; out: string; err: string }>((res) => {
      const c = execFile(tmux, ["-f", this.conf, "-S", this.sock, ...args], { env: this.env(), timeout: 10_000 }, (e, out, err) => res({ ok: !e, out: String(out), err: String(err) }));
      c.unref();
    });
  }

  /** Does OUR session `name` exist, exactly (`=name`)? */
  async alive(name: string): Promise<boolean> {
    if (!NAME.test(name)) return false;
    const tmux = await this.ready();
    return (await run(tmux, ["-f", this.conf, "-S", this.sock, "has-session", "-t", `=${name}`], this.env())).ok;
  }

  /** 「接手」 (§17i #3): `jv-<task>` runs the resumed Claude Code in argv form (no shell), then opens in Terminal.
   * An existing take-over is reused. The pane IS Claude Code: when it exits, the session is gone. */
  async takeover(spec: AgentSpec): Promise<TermRow> {
    const name = `jv-${spec.task}`;
    if (!NAME.test(name)) throw new TermRefused("任务编号不对");
    for (const p of [spec.cwd, spec.claude]) if (!path.isAbsolute(p)) throw new TermRefused("路径不对");
    let row = (await this.list()).find((x) => x.name === name);
    if (!row) {
      this.rate();
      const tmux = await this.ready();
      await this.preflight(tmux);
      const r = await this.spawn(tmux, ["new-session", "-d", "-P", "-F", "#{session_id}|#{pane_id}|#{pane_pid}", "-s", name, "-c", spec.cwd, "-e", "NO_AUTOPUSH=1",
        "--", spec.claude, "--resume", spec.session, "--settings", spec.settings]);
      if (!r.ok) throw new TermRefused(`开不了 Claude Code：${r.err.slice(0, 120)}`);
      const [id, paneId, pid] = r.out.trim().split("|");
      const rec = await this.records();
      rec.sessions = rec.sessions.filter((s) => s.name !== name);
      rec.sessions.push({ id: id!, name, project: spec.project, created: this.now(), kind: "agent", task: spec.task, label: spec.label, pane: { id: paneId!, pid: Number(pid) } });
      await this.save(rec);
      row = (await this.list()).find((x) => x.name === name);
      if (!row) throw new TermRefused("Claude Code 一启动就退出了——在终端里手动运行 claude --resume 看看原因");
    }
    await this.openNow(name);
    return row;
  }

  /** The exact line the .command file runs — also shown on the row for attaching by hand (§17f #2: one function). */
  attachLine(name: string): string {
    if (!NAME.test(name)) throw new TermRefused("终端名字不对");
    const tmux = this.bin ?? this.d.tmux;
    if (!tmux) throw new TermUnavailable("tmux 还没准备好");
    return `exec ${q(tmux)} -S ${q(this.sock)} attach -t ${q(`=${name}`)}`;
  }

  /** 「打开」: the session must be one of OURS and exist EXACTLY; a .command file opened by Terminal. */
  async open(name: string): Promise<void> {
    if (!NAME.test(String(name ?? ""))) throw new TermRefused("终端名字不对");
    this.rate();
    await this.openNow(name);
  }
  private async openNow(name: string): Promise<void> {
    const tmux = await this.ready();
    const ours = (await this.list()).some((x) => x.name === name);
    const exact = await run(tmux, ["-f", this.conf, "-S", this.sock, "has-session", "-t", `=${name}`], this.env());
    if (!ours || !exact.ok) throw new TermRefused("这个终端已经关掉了——刷新列表");
    const line = this.attachLine(name);
    const dir = path.join(this.dir, "open"); await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${name}.command`);
    await fs.writeFile(file, `#!/bin/sh\n${line}\n`, { mode: 0o700 }); await fs.chmod(file, 0o700);
    await (this.d.open ?? ((args) => new Promise<void>((ok, bad) => execFile("/usr/bin/open", args, (e) => (e ? bad(e) : ok())))))(["-a", "Terminal", file]);
  }
}
