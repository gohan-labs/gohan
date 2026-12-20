import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { ConsentStore, ForbiddenDirError, POLICY_ID, forbiddenDir, gitCommonDir, gohanOwnPaths, isGohanOwn, memoryConsentId, memoryOn, secretGlobs, type ProjectSource } from "../src/core/sources";
import { grantedProjects, memoryProjects, mergeStored, encodeProjectDir, type DayTraces } from "../src/core/traces";
import { NightlyPaths, buildSources, processDay, reconcileProjects } from "../src/core/nightly";
import { AgentService, AgentLimitError, readSettings, agentConnector, agentsAllowed, agentsConsentId, allowedProjects, changeAllowed, claudeReadArgv, codexAllowed, readAllowed } from "../src/core/agents";
import { codexProfile, codexReadArgv } from "../src/core/codex";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService } from "../src/core/actionService";

// docs/gohan/16 §3 + §13 B1–B5 (S1 权限): synthetic consent records only — never the author's data.

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "perm-"));
const src = (p: string, git = true): ProjectSource => ({ id: `proj:${p}`, label: path.basename(p), path: p, claudeDir: null, sessions: 1, lastActive: null, git });
const readAudit = async (d: string) => (await fs.readFile(path.join(d, "consent-audit.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("forbidden folders: home, the roots of 文稿/桌面/下载, iCloud Drive and each CloudStorage mount — never their subfolders", async () => {
  const home = await tmp();
  for (const d of ["Documents/work", "Desktop", "Downloads", "Library/Mobile Documents/com~apple~CloudDocs/team", "Library/CloudStorage/GoogleDrive-x/Shared/proj", "code/app"]) await fs.mkdir(path.join(home, d), { recursive: true });
  assert.equal(forbiddenDir(home, home), "主目录");
  assert.equal(forbiddenDir(home + "/", home), "主目录");
  assert.equal(forbiddenDir(path.join(home, "Documents"), home), "“文稿”根目录");
  assert.equal(forbiddenDir(path.join(home, "documents"), home), "“文稿”根目录", "APFS is case-insensitive");
  assert.equal(forbiddenDir(path.join(home, "Desktop"), home), "“桌面”根目录");
  assert.equal(forbiddenDir(path.join(home, "Downloads"), home), "“下载”根目录");
  assert.equal(forbiddenDir(path.join(home, "Library/Mobile Documents/com~apple~CloudDocs"), home), "iCloud 云盘根目录");
  assert.equal(forbiddenDir(path.join(home, "Library/CloudStorage/GoogleDrive-x"), home), "云盘根目录");
  assert.equal(forbiddenDir("/", home), "磁盘根目录");
  // subfolders stay grantable
  for (const ok of ["Documents/work", "Library/Mobile Documents/com~apple~CloudDocs/team", "Library/CloudStorage/GoogleDrive-x/Shared/proj", "code/app"]) assert.equal(forbiddenDir(path.join(home, ok), home), null, ok);
  // a symlink that points at home is home
  const link = path.join(await tmp(), "looks-like-a-project");
  await fs.symlink(home, link);
  assert.equal(forbiddenDir(link, home), "主目录");
});

test("a forbidden folder can't be written as granted (read or memory); refusing it is fine; nothing is half-written", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const ok = src(path.join(d, "ok"));
  const home = src(os.homedir());
  await assert.rejects(store.decide([ok, home], true), ForbiddenDirError);
  await assert.rejects(store.decide([home], true, { kind: "memory" }), ForbiddenDirError);
  assert.deepEqual(await store.all(), {}, "the allowed one in the same request was not written either");
  await store.decide([home], false);
  assert.equal((await store.all())[home.id]?.granted, false);
});

test("old records need no migration: a read grant = memory on; the agents switch = change + Codex; nothing shrinks", async () => {
  const d = await tmp();
  const git = path.join(d, "repo"), plain = path.join(d, "notes");
  await fs.mkdir(git); await fs.mkdir(plain);
  // exactly the shape the author's consent.json has today
  const records = {
    [`proj:${git}`]: { granted: true, at: "x", label: "repo", path: git },
    [agentsConsentId(`proj:${git}`)]: { granted: true, at: "x", label: "Claude Code / Codex · repo", path: "" },
    [`proj:${plain}`]: { granted: true, at: "x", label: "notes", path: plain },
  };
  assert.equal(memoryOn(records, `proj:${git}`), true);
  assert.deepEqual(memoryProjects(records).map((p) => p.label).sort(), ["notes", "repo"]);
  assert.deepEqual(grantedProjects(records).map((p) => p.label).sort(), ["notes", "repo"]);
  const sources = [src(git, true), src(plain, false)];
  assert.equal(changeAllowed(sources[0]!, records), true);
  assert.equal(codexAllowed(sources[0]!, records), true);
  assert.deepEqual(agentsAllowed(sources, records).map((p) => p.label), ["repo"], "the change list is what it was");
  // B2: a plain folder is now READ by Claude Code (read-only) — nothing more
  assert.equal(readAllowed(sources[1]!, records), true);
  assert.equal(changeAllowed(sources[1]!, records), false);
  assert.equal(codexAllowed(sources[1]!, records), false);
  const listed = allowedProjects(sources, records);
  assert.deepEqual(listed.map((p) => [p.label, p.git, p.change, p.codex]), [["repo", true, true, true], ["notes", false, false, false]]);
  // a read grant alone (no agents switch) on a git project: read only
  const readOnly = { [`proj:${git}`]: records[`proj:${git}`]! };
  assert.equal(changeAllowed(sources[0]!, readOnly), false);
  assert.equal(codexAllowed(sources[0]!, readOnly), false);
});

test("memory is its own record: off → not collected but stored evidence kept; on without read → collected", async () => {
  const d = await tmp();
  const a = path.join(d, "alpha"), b = path.join(d, "beta");
  const records = {
    [`proj:${a}`]: { granted: true, at: "x", label: "alpha", path: a },
    [memoryConsentId(`proj:${a}`)]: { granted: false, at: "x", label: "alpha", path: a },
    [`proj:${b}`]: { granted: false, at: "x", label: "beta", path: b },
    [memoryConsentId(`proj:${b}`)]: { granted: true, at: "x", label: "beta", path: b },
  };
  assert.deepEqual(memoryProjects(records).map((p) => p.id), [`proj:${b}`]);
  await fs.mkdir(path.join(d, "data"), { recursive: true });
  await fs.writeFile(path.join(d, "data", "consent.json"), JSON.stringify(records));
  const s = await buildSources(path.join(d, "data"), path.join(d, "no-cc"));
  assert.deepEqual(s.sources.map((x) => x.name).filter((n) => n.includes(":")), ["claude-code:beta", "git:beta"], "only memory projects are collected");
  assert.deepEqual([...s.granted], [`proj:${b}`], "assistant replies are filtered by the memory set");
  assert.deepEqual([...s.keep].sort(), [`proj:${a}`, `proj:${b}`].sort(), "evidence is kept for read ∪ memory");
  // B3: switching memory off never silently deletes what was stored
  const stored: DayTraces = { date: "2026-11-01", sources: [], traces: [{ id: "cc:old", source: "claude-code", projectId: `proj:${a}`, at: "2026-11-01T09:00:00Z", text: "old", untrusted: false }] } as any;
  const fresh: DayTraces = { date: "2026-11-01", sources: [], traces: [] } as any;
  assert.equal(mergeStored(fresh, stored, s.keep).traces.length, 1);
  assert.equal(mergeStored(fresh, stored, s.granted).traces.length, 0, "(the memory set alone would have dropped it)");
  // and processDay uses `keep`
  const p = new NightlyPaths(path.join(d, "data"));
  await fs.mkdir(path.dirname(p.traces("2026-11-01")), { recursive: true });
  await fs.writeFile(p.traces("2026-11-01"), JSON.stringify(stored));
  const o = await processDay(p, "2026-11-01", s, { dryRun: true });
  assert.ok(o.traces?.traces.some((t) => t.id === "cc:old"), "the stored trace of a read-only project survives the night");
});

test("reconcile (B1): only with the 'all' policy; new projects become explicit read + memory grants, audited; refusals never flip; forbidden never written", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const a = src(path.join(d, "a")), b = src(path.join(d, "b")), c = src(path.join(d, "c")), home = src(os.homedir());
  await store.decide([b], false);
  // no policy → nothing (the author's case: new projects stay undecided)
  assert.deepEqual(await store.reconcile([a, b, c, home]), []);
  await store.setPolicy("some", true);
  assert.deepEqual(await store.reconcile([a, b, c, home]), []);
  assert.equal((await store.all())[a.id], undefined);
  await store.setPolicy("all", false);
  const added = await store.reconcile([a, b, c, home]);
  assert.deepEqual(added.map((s) => s.label), ["a", "c"]);
  const all = await store.all();
  assert.equal(all[a.id]?.granted, true);
  assert.equal(all[memoryConsentId(a.id)]?.granted, false, "memory follows the policy, written explicitly");
  assert.equal(memoryOn(all, a.id), false);
  assert.equal(all[b.id]?.granted, false, "a refused project is never flipped");
  assert.equal(all[home.id], undefined, "a forbidden folder is never written");
  assert.deepEqual(all[POLICY_ID] && { scope: all[POLICY_ID]!.scope, memory: all[POLICY_ID]!.memory }, { scope: "all", memory: false });
  // Gohan's own code is never auto-granted (author 2026-11-10); a later run still leaves it undecided
  const gohan = src(path.join(d, "gohan-src"));
  await fs.mkdir(gohan.path, { recursive: true });
  assert.deepEqual(await store.reconcile([gohan], [gohan.path]), []);
  assert.equal((await store.all())[gohan.id], undefined, "Gohan's own checkout stays undecided under 'all'");
  const audit = await readAudit(d);
  assert.ok(audit.some((e) => e.by === "policy:all" && e.granted === true && e.ids.includes(a.id)), "audited as the policy's doing");
  assert.deepEqual(await store.reconcile([a, b, c, home]), [], "idempotent");
});

test("reconcile at the start of a night: discovered projects are granted before the sources are built", async () => {
  const root = await tmp();
  const data = path.join(root, "data"), cc = path.join(root, "cc"), proj = path.join(root, "code", "newproj");
  await fs.mkdir(proj, { recursive: true });
  await fs.mkdir(path.join(cc, encodeProjectDir(proj)), { recursive: true });
  await fs.writeFile(path.join(cc, encodeProjectDir(proj), "s.jsonl"), JSON.stringify({ type: "user", cwd: proj, timestamp: "2026-11-01T09:00:00Z", message: { content: "hi" } }) + "\n");
  await fs.mkdir(data, { recursive: true });
  assert.deepEqual(await reconcileProjects(data, [], cc), [], "no policy → nothing discovered or written");
  assert.equal(existsSync(path.join(data, "consent.json")), false);
  await new ConsentStore(data).setPolicy("all", true);
  assert.deepEqual(await reconcileProjects(data, [], cc), ["newproj"]);
  const s = await buildSources(data, cc);
  assert.ok(s.sources.some((x) => x.name === "claude-code:newproj"));
});

// ---- B2: hard refusals in launch; agent_change always a card ----
async function agentWorld() {
  const dir = await tmp();
  const repo = path.join(dir, "repo"), plain = path.join(dir, "plain");
  await fs.mkdir(repo); await fs.mkdir(plain);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await fs.writeFile(path.join(repo, "a.txt"), "a\n");
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "init"], { cwd: repo });
  const svc = new AgentService({ dataDir: path.join(dir, "data"), managedSettings: path.join(dir, "cc-managed.json"), /* 69a: never the machine's own Claude Code settings */ bin: "/nonexistent-claude", worktreesDir: path.join(dir, "wt"),
    codex: async () => { throw new Error("THE GATE RAN"); } });
  return { dir, repo, plain, svc };
}

test("launch refuses (before anything starts): change / Codex in a plain folder, without their grant, and any forbidden folder", async () => {
  const w = await agentWorld();
  const plain = { id: `proj:${w.plain}`, label: "plain", path: w.plain, git: false, change: false, codex: false };
  const repoReadOnly = { id: `proj:${w.repo}`, label: "repo", path: w.repo, git: true, change: false, codex: false };
  const lying = { ...plain, change: true, codex: true }; // a list that says yes doesn't make a plain folder git
  await assert.rejects(w.svc.startChange(plain, "改一下"), (e: any) => e instanceof AgentLimitError && /Git 项目/.test(e.message));
  await assert.rejects(w.svc.startChange(lying, "改一下"), /Git 项目/);
  await assert.rejects(w.svc.start(lying, "让 Codex 查一下进度", {}, "codex"), /Git 项目/);
  await assert.rejects(w.svc.startChange(repoReadOnly, "改一下"), /没有允许修改/);
  await assert.rejects(w.svc.start(repoReadOnly, "让 Codex 查一下进度", {}, "codex"), /没有允许 Codex/);
  const home = { id: `proj:${os.homedir()}`, label: "主目录", path: os.homedir(), git: true, change: true, codex: true };
  await assert.rejects(w.svc.start(home, "看看"), /永远不读/);
  assert.equal(w.svc.list().length, 0);
  assert.equal(existsSync(path.join(w.dir, "wt")), false, "no copy made");
});

test("a task whose binary fails to start leaves no poller or deadline behind (else the process never exits)", async () => {
  const w = await agentWorld();
  const repo = { id: `proj:${w.repo}`, label: "repo", path: w.repo, git: true, change: true, codex: true };
  const svc = w.svc as any;
  try {
    const t = await w.svc.start(repo, "看看");
    for (let i = 0; i < 50 && w.svc.get(t.id)?.status === "running"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.svc.get(t.id)?.status, "failed");
    assert.equal(svc.tails.size, 0, "no timers left for a task that already ended");
  } finally {
    for (const st of svc.tails.values()) { clearInterval(st.timer); clearTimeout(st.deadline); }
  }
});

test("agent_change is ALWAYS a card — even with 「以后这类不用问」 ticked in a clean session — and only in change-allowed projects", async () => {
  const w = await agentWorld();
  const repo = { id: `proj:${w.repo}`, label: "repo", path: w.repo, git: true, change: true, codex: true };
  const notes = { id: `proj:${w.plain}`, label: "notes", path: w.plain, git: false, change: false, codex: false };
  const reg = new Registry();
  reg.register(agentConnector({ svc: w.svc, allowed: async () => [repo, notes] }));
  const sessions = new Sessions();
  const actions = new ActionService(reg, sessions, new ActionLog(path.join(w.dir, "a")), new AlwaysAllow(path.join(w.dir, "a", "always.json")));
  await actions.always.set("agent_change", true);
  const s = sessions.get(undefined);
  assert.equal(s.tainted, false);
  const o = await actions.propose(s, "agent_change", { project: "repo" }, { utterance: "把 a 改成 b" });
  assert.equal(o.kind, "card");
  assert.equal(w.svc.list().length, 0, "nothing started by policy");
  await assert.rejects(actions.propose(s, "agent_change", { project: "notes" }, { utterance: "改" }), /只能在这些项目里改：repo/);
});

// ---- B4: the secret-file list reaches both agents ----
test("secret files are denied for Claude Code (settings deny rules) and Codex (profile globs); PDFs are not", () => {
  const g = secretGlobs();
  for (const want of ["**/.env", "**/.env.*", "**/*.pem", "**/id_rsa*", "**/.ssh/**"]) assert.ok(g.includes(want), want);
  assert.ok(!g.some((x) => /pdf/i.test(x)), "PDFs stay readable");
  assert.ok(readSettings().permissions.deny.includes("Read(**/.env)"));
  const argv = claudeReadArgv("q");
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
  assert.ok(settings.permissions.deny.includes("Read(**/*.pem)"), "the read task gets the rules");
  const prof = codexProfile(null, g);
  assert.match(prof, /":workspace_roots"=\{"\."="read", "\*\*\/\.env"="deny"/);
  assert.match(codexReadArgv("q", { cwd: "/x", model: "m", deny: g }).join(" "), /"\*\*\/\.ssh\/\*\*"="deny"/);
  // a glob with TOML-breaking characters never reaches the profile
  assert.doesNotMatch(codexProfile(null, ['a"="read", "/', "**/.env"]), /a"="read/);
});

test("isGohanOwn (author 2026-11-10): Gohan's own code is recognised by real path, so the consent page never pre-ticks it", async () => {
  const d = await tmp();
  const own = path.join(d, "gohan-src"), other = path.join(d, "client-site"), link = path.join(d, "gohan-link");
  await fs.mkdir(own, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  await fs.symlink(own, link);
  assert.equal(isGohanOwn(own, [own]), true);
  assert.equal(isGohanOwn(link, [own]), true, "a symlinked path to the same checkout");
  assert.equal(isGohanOwn(own + path.sep, [own]), true);
  assert.equal(isGohanOwn(other, [own]), false);
  assert.equal(isGohanOwn(path.join(own, "sub"), [own]), true, "a folder inside the checkout is Gohan itself too (author 2026-11-11)");
  assert.equal(isGohanOwn(own + "-other", [own]), false, "a sibling whose name only starts the same is not");
  assert.equal(isGohanOwn("/System/Volumes/Data" + (await fs.realpath(own)), [own]), true, "the APFS firmlink spelling");
  assert.equal(isGohanOwn(own.toUpperCase(), [own]), true, "APFS is case-insensitive");
  // the default list is this very checkout (source repo + the copy it runs from)
  const here = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  assert.ok(gohanOwnPaths().length === 2);
  assert.equal(isGohanOwn(here), true, "the running checkout counts as Gohan's own");
});

test("the chat card's 总是允许 grants read only — nightly memory stays off unless already decided (author 2026-11-11)", async () => {
  const { consentConnector } = await import("../src/core/localActions");
  const d = await tmp();
  const fresh = src(path.join(d, "fresh")), chosen = src(path.join(d, "chosen")), once = src(path.join(d, "once"));
  const store = new ConsentStore(d);
  await store.decide([fresh], false); // declined earlier on the page, no memory record — the case the review found
  await store.decide([chosen], true, { kind: "memory" }); // memory already chosen on the page: the card leaves it alone
  const all = [fresh, chosen, once];
  const permit = consentConnector({ dataDir: d, findSource: async (id) => all.find((s) => s.id === id) ?? null }).actions[0]!;
  const ctx = (choice: string) => ({ choice, session: { onceGrants: new Set<string>() } }) as any;
  const run = (s: ProjectSource, choice: string) => permit.execute({ sourceId: s.id, label: s.label, path: s.path, day: "2026-11-11" }, ctx(choice));
  await run(fresh, "always");
  await run(chosen, "always");
  await run(once, "once");
  const rec = await store.all();
  assert.equal(rec[fresh.id]?.granted, true, "read is granted");
  assert.equal(rec[memoryConsentId(fresh.id)]?.granted, false, "memory is written explicitly as off");
  assert.equal(memoryOn(rec, fresh.id), false, "so the nightly job does not pick it up");
  assert.equal(memoryOn(rec, chosen.id), true, "an existing memory choice is not overwritten");
  assert.equal(rec[once.id], undefined, "只这一次 writes nothing");
  assert.equal(rec[memoryConsentId(once.id)], undefined);
});

test("isGohanOwn (author 2026-11-11): every checkout of Gohan's repository counts — worktrees and subfolders — by the shared git directory, not by name", async () => {
  const d = await fs.realpath(await tmp());
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd, stdio: "pipe" });
  const gohan = path.join(d, "gohan"), other = path.join(d, "gohan-client"); // a client repo whose name starts the same
  for (const r of [gohan, other]) { await fs.mkdir(r, { recursive: true }); git(r, "init", "-q"); await fs.writeFile(path.join(r, "f"), "x"); git(r, "add", "f"); git(r, "commit", "-qm", "init"); }
  const wt = path.join(d, "gohan-fix-thing"), run = path.join(d, "gohan-run");
  git(gohan, "worktree", "add", "-q", "-b", "fix/x", wt);
  git(gohan, "worktree", "add", "-q", "--detach", run);
  await fs.mkdir(path.join(wt, "src", "web"), { recursive: true });
  const link = path.join(d, "link-to-wt");
  await fs.symlink(wt, link);
  // the deployed copy (a detached worktree) and the source checkout, as gohanOwnPaths() gives them on the author's Mac
  const paths = [gohan, run];
  assert.equal(gitCommonDir(wt), gitCommonDir(gohan), "a linked worktree shares the source's git directory");
  assert.equal(isGohanOwn(wt, paths), true, "a development worktree");
  assert.equal(isGohanOwn(path.join(wt, "src", "web"), paths), true, "a folder inside a worktree");
  assert.equal(isGohanOwn(link, paths), true, "through a symlink");
  assert.equal(isGohanOwn(other, paths), false, "another repository, even with a similar name");
  assert.equal(isGohanOwn(path.join(d, "plain"), paths), false, "a folder that is not a checkout");
  assert.equal(isGohanOwn(wt, [run]), true, "from the deployed copy alone (its .git is a file)");
  // and the 'all' policy leaves every one of them undecided
  const store = new ConsentStore(d);
  await store.setPolicy("all", true);
  const found = [src(wt), src(path.join(wt, "src", "web"), false), src(other)];
  assert.deepEqual((await store.reconcile(found, paths)).map((s) => s.path), [other]);
});

test("grantReadOnly (review of 2b010bd): read and memory-off land in ONE write; a never-decided or memory-off project stays off; forbidden refused", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const never = src(path.join(d, "never")), off = src(path.join(d, "off")), torn = src(path.join(d, "torn"));
  await store.decide([off], false, { kind: "memory" });
  await store.grantReadOnly(never);
  await store.grantReadOnly(off);
  let rec = await store.all();
  assert.equal(rec[never.id]?.granted, true);
  assert.equal(rec[memoryConsentId(never.id)]?.granted, false, "a never-decided project gets memory off");
  assert.equal(memoryOn(rec, off.id), false, "an existing memory=off stays off");
  await assert.rejects(store.grantReadOnly(src(os.homedir())), ForbiddenDirError);
  assert.equal((await store.all())[`proj:${os.homedir()}`], undefined, "a forbidden folder is never written");
  // the audit append fails AFTER the store write: the memory-off record must already be there with the read grant
  await fs.rm(path.join(d, "consent-audit.jsonl"), { force: true });
  await fs.mkdir(path.join(d, "consent-audit.jsonl"));
  await assert.rejects(store.grantReadOnly(torn));
  rec = await store.all();
  assert.equal(rec[torn.id]?.granted, true, "(the store write happened)");
  assert.equal(memoryOn(rec, torn.id), false, "never read-granted without its memory-off record");
});

test("gitCommonDir / isGohanOwn (review of 2b010bd): no borrowing a parent repository, broken or odd .git gives no answer, symlinks resolved first", async () => {
  const d = await fs.realpath(await tmp());
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd, stdio: "pipe" });
  // a dotfiles-style repository enclosing everything, with a Gohan copy that has no .git of its own (an unpacked zip)
  git(d, "init", "-q");
  const zip = path.join(d, "gohan-zip"), client = path.join(d, "client");
  await fs.mkdir(zip, { recursive: true });
  await fs.mkdir(client, { recursive: true });
  assert.equal(isGohanOwn(client, [zip]), false, "a copy without .git must not adopt the repository above it");
  // a real checkout with a worktree; a symlink pointing INSIDE the worktree
  const gohan = path.join(d, "gohan");
  await fs.mkdir(gohan);
  git(gohan, "init", "-q"); await fs.writeFile(path.join(gohan, "f"), "x"); git(gohan, "add", "f"); git(gohan, "commit", "-qm", "i");
  const wt = path.join(d, "gohan-wt");
  git(gohan, "worktree", "add", "-q", "--detach", wt);
  await fs.mkdir(path.join(wt, "src"));
  const link = path.join(d, "proj-link");
  await fs.symlink(path.join(wt, "src"), link);
  assert.equal(isGohanOwn(link, [gohan]), true, "a symlink to a folder inside a worktree");
  // a broken .git file inside the outer repository: no answer, never the outer repository
  const stale = path.join(d, "stale");
  await fs.mkdir(stale);
  await fs.writeFile(path.join(stale, ".git"), "gitdir: /nonexistent/.git/worktrees/x\n");
  assert.equal(gitCommonDir(stale), null);
  // odd .git entries: a FIFO, an oversized file — no answer, and no hang
  const fifo = path.join(d, "fifo"), big = path.join(d, "big");
  await fs.mkdir(fifo); await fs.mkdir(big);
  execFileSync("mkfifo", [path.join(fifo, ".git")]);
  // a submodule-style .git file (no commondir): its own repository, not Gohan's
  const sub = path.join(d, "sub"), subgit = path.join(d, "subgitdir");
  await fs.mkdir(sub); await fs.mkdir(subgit);
  await fs.writeFile(path.join(big, ".git"), `gitdir: ${subgit}\n` + "#".repeat(10000)); // valid first line, far too big
  assert.equal(gitCommonDir(fifo), null);
  assert.equal(gitCommonDir(big), null, "an oversized .git is not read");
  await fs.writeFile(path.join(sub, ".git"), `gitdir: ${subgit}\n`);
  assert.equal(gitCommonDir(sub), subgit);
  assert.equal(isGohanOwn(sub, [gohan]), false);
});

test("reconcile (review of 0b55ecd): with memory off, read and memory-off land in ONE write — a failed audit never leaves read alone", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  await store.setPolicy("all", false);
  const a = src(path.join(d, "a"));
  await fs.rm(path.join(d, "consent-audit.jsonl"), { force: true });
  await fs.mkdir(path.join(d, "consent-audit.jsonl")); // the audit append fails after the store write
  await assert.rejects(store.reconcile([a], []));
  const rec = await store.all();
  assert.equal(rec[a.id]?.granted, true, "(the store write happened)");
  assert.equal(memoryOn(rec, a.id), false, "memory-off is on record with the read grant");
});

test("Gohan's own repositories are cached only once every folder answered (review of 0b55ecd)", async () => {
  const d = await fs.realpath(await tmp());
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd, stdio: "pipe" });
  const gohan = path.join(d, "gohan-cache"), wt = path.join(d, "gohan-cache-wt");
  await fs.mkdir(gohan);
  git(gohan, "init", "-q"); await fs.writeFile(path.join(gohan, "f"), "x"); git(gohan, "add", "f"); git(gohan, "commit", "-qm", "i");
  git(gohan, "worktree", "add", "-q", "--detach", wt);
  await fs.rename(path.join(gohan, ".git"), path.join(gohan, ".git-away")); // briefly unreadable at the first call
  assert.equal(isGohanOwn(wt, [gohan]), false);
  await fs.rename(path.join(gohan, ".git-away"), path.join(gohan, ".git"));
  assert.equal(isGohanOwn(wt, [gohan]), true, "the failed first read was not cached");
});

test("applyDecisions (21 §17.1 S2-1): read and memory in ONE write — a failed audit never leaves read granted without its memory record; forbidden refused first", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const a = src(path.join(d, "a")), b = src(path.join(d, "b"));
  await assert.rejects(store.applyDecisions({ grant: [src(os.homedir())], memoryOff: [a] }), ForbiddenDirError);
  assert.deepEqual(await store.all(), {}, "nothing written when a forbidden folder is in the request");
  await fs.rm(path.join(d, "consent-audit.jsonl"), { force: true });
  await fs.mkdir(path.join(d, "consent-audit.jsonl")); // the audit append fails after the store write
  await assert.rejects(store.applyDecisions({ grant: [a], memoryOff: [a], deny: [b], memoryOn: [b] }));
  const rec = await store.all();
  assert.equal(rec[a.id]?.granted, true);
  assert.equal(memoryOn(rec, a.id), false, "memory-off landed with the read grant");
  assert.equal(rec[b.id]?.granted, false);
  assert.equal(memoryOn(rec, b.id), true);
});

test("reconcile (21 §17.1 S1-2): a memory choice she made under 'only these' survives switching to 'all'", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const a = src(path.join(d, "a")), c = src(path.join(d, "c"));
  await store.setPolicy("some", true);
  await store.applyDecisions({ memoryOff: [a] }); // she switched memory on and off for an undecided project
  await store.setPolicy("all", true);
  const added = await store.reconcile([a, c], []);
  assert.deepEqual(added.map((s) => s.label).sort(), ["a", "c"]);
  const rec = await store.all();
  assert.equal(rec[a.id]?.granted, true, "read follows the 'all' policy");
  assert.equal(memoryOn(rec, a.id), false, "her explicit memory-off is kept");
  assert.equal(memoryOn(rec, c.id), true, "a project with no memory choice gets the policy default");
});

test("applyDecisions (review of b3d2769): the 授权方式 lands in the same write; reading off switches 修改和 Codex off too", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const a = src(path.join(d, "a"));
  await store.applyDecisions({ grant: [a], memoryOn: [a] });
  await store.decideOne(`agents:${a.id}`, "修改和 Codex · a", true);
  await fs.rm(path.join(d, "consent-audit.jsonl"), { force: true });
  await fs.mkdir(path.join(d, "consent-audit.jsonl")); // audit fails after the store write
  await assert.rejects(store.applyDecisions({ policy: { scope: "some", memory: false }, deny: [a], memoryOff: [a] }));
  const rec = await store.all();
  assert.equal(rec[POLICY_ID]?.scope, "some", "the 授权方式 was written with the decisions");
  assert.equal(rec[a.id]?.granted, false);
  assert.equal(rec[`agents:${a.id}`]?.granted, false, "change went off with reading");
  assert.equal(memoryOn(rec, a.id), false);
});

test("applyDecisions (review of a7fb2e2, S3-2): reading back on never brings a left-over 修改和 Codex grant with it", async () => {
  const d = await tmp();
  const store = new ConsentStore(d);
  const a = src(path.join(d, "a"));
  await store.applyDecisions({ deny: [a], memoryOff: [a] });
  await store.decideOne(`agents:${a.id}`, "修改和 Codex · a", true); // left behind by a race with another tab
  await store.applyDecisions({ grant: [a], memoryOff: [a] });
  const rec = await store.all();
  assert.equal(rec[a.id]?.granted, true);
  assert.equal(rec[`agents:${a.id}`]?.granted, false, "change waits for its own confirm again");
  const lines = (await fs.readFile(path.join(d, "consent-audit.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.ids.includes(`agents:${a.id}`) && l.granted === false), "audited");
});
