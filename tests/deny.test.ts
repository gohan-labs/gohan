import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConsentStore, ForbiddenDirError, POLICY_ID, SECRET_FILES, forbiddenDir, secretDirsAbs, secretGlobs, type ProjectSource } from "../src/core/sources";
import { AgentLimitError, AgentService, allowedProjects, claudeReadArgv, codexDeny, readSettings } from "../src/core/agents";
import { codexProfile, codexReadArgv } from "../src/core/codex";
import { buildHealth } from "../src/core/healthChecks";

// docs/gohan/19 S2-1, S2-4, S3-3, S3-7 (F1 禁读加固). Synthetic folders only. The real CLIs are checked by
// `npm run probe:deny` — these tests pin the rules the probe found to work.

const tmp = async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "deny-")));
const src = (p: string, git = true): ProjectSource => ({ id: `proj:${p}`, label: path.basename(p), path: p, claudeDir: null, sessions: 1, lastActive: null, git });

test("S2-1: credential / tool folders, everything above home, /Volumes, Gohan's data and ~/Library are never a project", async () => {
  const root = await tmp(), home = path.join(root, "Users", "someone"), data = path.join(home, "code", "gohan", "data");
  await fs.mkdir(data, { recursive: true });
  const no = (rel: string, why: RegExp | string) => {
    const r = forbiddenDir(rel.startsWith("/") ? rel : path.join(home, rel), home, data);
    if (typeof why === "string") assert.equal(r, why, rel); else assert.match(r ?? "(null)", why, rel);
  };
  for (const d of [".claude", ".claude/projects/-x", ".codex", ".ssh", ".aws", ".AWS", ".gnupg", ".config", ".config/gh", ".docker", ".kube"]) no(d, "凭据或工具设置目录");
  no(path.join(root, "Users"), "主目录的上层目录");
  no(root, "主目录的上层目录");
  no("/", "磁盘根目录");
  no("/Volumes", "磁盘根目录"); no("/Volumes/Backup", "磁盘根目录");
  no("/System/Volumes/Data" + home, "主目录"); // the firmlink is the same folder
  no("/System/Volumes/Data" + path.join(home, ".codex"), "凭据或工具设置目录");
  no(data, "Gohan 的数据目录"); no(path.join(data, "wiki"), "Gohan 的数据目录");
  for (const d of ["Library", "Library/Preferences", "Library/Application Support/Claude", "Library/Mobile Documents", "Library/Mobile Documents/iCloud~md~obsidian/Documents", "Library/CloudStorage"]) no(d, "资源库（~/Library）");
  // cloud mounts (author 2026-11-10, coordinator for non-Google mounts and iCloud): roots refused, folders inside allowed
  for (const d of ["Library/CloudStorage/GoogleDrive-a@b.com", "Library/CloudStorage/GoogleDrive-a@b.com/My Drive", "Library/CloudStorage/GoogleDrive-a@b.com/Shared drives", "Library/CloudStorage/Dropbox", "Library/Mobile Documents/com~apple~CloudDocs"]) no(d, /根目录/);
  for (const ok of ["Library/CloudStorage/GoogleDrive-a@b.com/My Drive/team", "Library/CloudStorage/GoogleDrive-a@b.com/Shared drives/Sales", "Library/CloudStorage/Dropbox/team",
    "Library/CloudStorage/OneDrive-Personal/work/x", "Library/Mobile Documents/com~apple~CloudDocs/team", "code/app", "code/gohan", "Documents/work", "code/app/.hidden-sub"]) assert.equal(forbiddenDir(path.join(home, ok), home, data), null, ok);
  // a symlink into a forbidden folder is that folder
  await fs.mkdir(path.join(home, ".codex"), { recursive: true });
  const link = path.join(root, "innocent"); await fs.symlink(path.join(home, ".codex"), link);
  no(link, "凭据或工具设置目录");
  // the real data folder is the default: Gohan's own data is never offered on this machine either
  assert.equal(forbiddenDir(path.join((await import("../src/core/ingest")).dataDir(), "agents")), "Gohan 的数据目录");
});

test("re-review S3-c: every top-level dot folder of home is never a project (not a list); the absolute deny adds the named ones; submodule configs denied", async () => {
  const root = await tmp(), home = path.join(root, "Users", "someone"), data = path.join(home, "code", "gohan", "data");
  await fs.mkdir(data, { recursive: true });
  for (const d of [".azure", ".terraform.d", ".password-store", ".gem", ".local", ".local/share/keyrings", ".local/share/anything", ".claude-notes", ".dotfiles", ".some-new-tool/x/y", ".AZURE"])
    assert.equal(forbiddenDir(path.join(home, d), home, data), "凭据或工具设置目录", d);
  assert.equal(forbiddenDir(path.join(home, "code", ".hidden", "x"), home, data), null, "a dot folder deeper down is an ordinary folder");
  for (const sys of ["/etc", "/etc/ssh", "/private/etc"]) assert.equal(forbiddenDir(sys, home, data), "系统设置目录", sys);
  // the absolute deny: the named folders in every spelling — and still never ~/.claude (a read task's own memory)
  const abs = secretDirsAbs(home, data);
  for (const d of [".azure", ".terraform.d", ".password-store", ".gem", ".local/share/keyrings"]) {
    assert.ok(abs.includes(path.join(home, d)), d);
    assert.ok(abs.includes("/System/Volumes/Data" + path.join(home, d)), `${d} through the firmlink`);
  }
  const memory = path.join(home, ".claude", "projects", "-p", "memory", "MEMORY.md");
  assert.ok(!abs.some((d) => memory === d || memory.startsWith(d + "/")), "the project's own memory folder stays readable");
  assert.ok(!abs.some((d) => d === home || d === path.join(home, ".local")), "explicit, never all of ~/.* or ~/.local");
  // relative globs (Claude and Codex): a submodule's config, the new credential folders inside a project
  const g = secretGlobs();
  for (const [file, hit] of [[".git/modules/lib/config", true], ["sub/.git/modules/a/b/config", true], [".git/config", true], [".git/modules/lib/HEAD", false],
    [".azure/accessTokens.json", true], ["x/.password-store/a.gpg", true], [".local/share/keyrings/login.keyring", true], ["config/app.json", false]] as const)
    assert.equal(g.some((x) => path.matchesGlob(file, x)), hit, file);
  const deny = readSettings(home, data).permissions.deny;
  assert.ok(deny.includes("Read(**/.git/modules/**/config)") && deny.includes(`Read(/${path.join(home, ".azure")}/**)`));
  const prof = codexProfile(null, codexDeny(home, data));
  assert.ok(prof.includes(`"**/.git/modules/**/config"="deny"`) && prof.includes(`"**/.local/share/keyrings/**"="deny"`) && prof.includes(`${JSON.stringify(path.join(home, ".password-store"))}="deny"`), prof);
});

test("S2-1: refused at all three places — consent (decide / reconcile with 'all' / granted), listing, launch", async () => {
  const home = os.homedir(), dir = await tmp();
  const store = new ConsentStore(dir);
  const bad = [src(path.join(home, ".claude"), false), src(path.join(home, ".codex"), false), src(path.join(home, "Library", "Application Support"), false), src(path.dirname(home), false)];
  const good = src(path.join(dir, "app"));
  await fs.mkdir(good.path);
  for (const b of bad) await assert.rejects(store.decide([b], true), ForbiddenDirError, b.path);
  await store.setPolicy("all", true);
  assert.deepEqual((await store.reconcile([...bad, good], [])).map((s) => s.path), [good.path], "'all' never grants them");
  // a record written by an older version still reads as nothing
  await fs.writeFile(path.join(dir, "consent.json"), JSON.stringify(Object.fromEntries([...bad, good].map((s) => [s.id, { granted: true, at: "x", label: s.label, path: s.path }]))));
  assert.deepEqual((await store.granted([...bad, good])).map((s) => s.path), [good.path]);
  const records = JSON.parse(await fs.readFile(path.join(dir, "consent.json"), "utf8"));
  assert.deepEqual(allowedProjects([...bad, good], records).map((p) => p.path), [good.path], "the agents' list");
  // launch: refused before anything is spawned, whatever list the project came from
  const svc = new AgentService({ dataDir: path.join(dir, "data"), bin: "/nonexistent-claude", worktreesDir: path.join(dir, "wt"), codex: async () => { throw new Error("THE GATE RAN"); } });
  for (const b of bad) await assert.rejects(svc.start({ id: b.id, label: b.label, path: b.path, git: true, change: true, codex: true }, "看看"), (e: any) => e instanceof AgentLimitError && /永远不读/.test(e.message), b.path);
  assert.equal(svc.list().length, 0);
});

test("S2-4: every file the review listed is denied, .git/config too — relative globs reach Claude and Codex", () => {
  for (const f of ["token.json", "auth.json", "token.pickle", "*.tfstate", "*.tfvars", "secrets.toml", "serviceAccountKey*.json", "application_default_credentials.json", ".yarnrc.yml", "kubeconfig", "*.ovpn", ".htpasswd"])
    assert.ok(SECRET_FILES.includes(f), f);
  const g = secretGlobs();
  assert.ok(g.includes("**/.git/config"));
  const deny = readSettings("/Users/someone", "/Users/someone/code/gohan/data").permissions.deny;
  for (const x of g) assert.ok(deny.includes(`Read(${x})`), x);
  const prof = codexProfile(null, codexDeny("/Users/someone", "/Users/someone/code/gohan/data"));
  for (const x of g) assert.ok(prof.includes(`"${x}"="deny"`), x);
  // the glob semantics the probe relies on: at the folder's top and nested, never an ordinary file
  for (const [file, hit] of [["token.json", true], ["a/b/token.json", true], [".git/config", true], ["sub/.git/config", true], ["infra/x.tfstate", true], ["notes.md", false], ["material.md", false], ["src/auth.ts", false], ["config", false]] as const)
    assert.equal(g.some((x) => path.matchesGlob(file, x)), hit, file);
});

test("S2-1 + S3-7: absolute rules — credential folders and the data folder in every spelling, never ~/.claude (own memory) or the review folder", async () => {
  const root = await tmp(), home = path.join(root, "home"), real = path.join(root, "real-data"), data = path.join(home, "code", "gohan", "data");
  await fs.mkdir(real, { recursive: true }); await fs.mkdir(path.dirname(data), { recursive: true }); await fs.symlink(real, data);
  const abs = secretDirsAbs(home, data);
  for (const d of [".codex", ".ssh", ".aws", ".gnupg", ".config", ".docker", ".kube"]) {
    assert.ok(abs.includes(path.join(home, d)), d);
    assert.ok(abs.includes("/System/Volumes/Data" + path.join(home, d)), `${d} through the firmlink`);
  }
  assert.ok(abs.includes(data) && abs.includes(real), "the data folder as written and after realpath");
  assert.ok(!abs.some((d) => d.endsWith("/.claude")), "~/.claude stays out: the read task's own memory folder is in it");
  const deny = readSettings(home, data).permissions.deny;
  assert.ok(deny.includes(`Read(/${path.join(home, ".aws")}/**)`), "Claude: `//` = absolute");
  assert.ok(deny.includes(`Read(/${real}/**)`));
  const prof = codexProfile(null, codexDeny(home, data));
  assert.ok(prof.includes(`, ${JSON.stringify(data)}="deny"`) && !prof.includes(`":workspace_roots"={"."="read", "${data}`), "Codex: at the top of the profile, not under the workspace");
  // nothing denies the review folder ($TMPDIR/gohan-review, F2) or a project's own memory
  const review = path.join(os.tmpdir(), "gohan-review", "r1", "material.md"), memory = path.join(home, ".claude", "projects", "-p", "memory", "MEMORY.md");
  for (const f of [review, memory, path.join(home, "code", "gohan", "src", "x.ts")]) assert.ok(!abs.some((d) => f === d || f.startsWith(d + "/")), f);
  // the defaults: this machine's home and data folder
  assert.ok(readSettings().permissions.deny.includes(`Read(/${path.join(os.homedir(), ".codex")}/**)`));
  const argv = claudeReadArgv("q", { addDirs: ["/m"] });
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--settings") + 1]!), readSettings(), "the launch uses these rules");
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--add-dir"), ["/m"], "only the project's own memory folder is added");
});

test("Codex profile: an absolute deny is quoted, spaces and quotes survive, a control character refuses", () => {
  const p = codexProfile(null, ['/Users/someone/Library/My "odd" dir', "/Users/张三/.aws"]);
  assert.ok(p.includes(`"/Users/someone/Library/My \\"odd\\" dir"="deny"`));
  assert.ok(p.includes(`"/Users/张三/.aws"="deny"`));
  assert.throws(() => codexProfile(null, ["/x\ny"]), /控制字符/);
  assert.match(codexReadArgv("q", { cwd: "/x", model: "m", deny: codexDeny("/Users/someone", "/d") }).join(" "), /"\/d"="deny"/);
});

test("S3-3: a global Codex instruction file is a health warning; an empty or missing one is not", async () => {
  const dir = await tmp(), codexHome = path.join(dir, "codex");
  await fs.mkdir(codexHome);
  const line = async (agentsEnabled = true) => {
    const h = buildHealth({ dataDir: dir, grant: () => null, notion: () => null, agentSaveError: () => null, recoveries: async () => [], codexBinary: async () => null, agentsEnabled, codexHome });
    await h.refresh(); return h.snapshot().checks.find((c) => c.id === "codex-instructions")!;
  };
  assert.equal((await line()).ok, true, "none");
  await fs.writeFile(path.join(codexHome, "AGENTS.md"), "");
  assert.equal((await line()).ok, true, "empty");
  await fs.writeFile(path.join(codexHome, "AGENTS.md"), "Always answer in French.\n");
  const w = await line();
  assert.equal(w.ok, false); assert.match(w.line, /AGENTS\.md/); assert.match(w.line, /关不掉/);
  await fs.writeFile(path.join(codexHome, "AGENTS.md"), "");
  await fs.writeFile(path.join(codexHome, "AGENTS.override.md"), "x");
  assert.match((await line()).line, /AGENTS\.override\.md/);
  assert.equal((await line(false)).ok, true, "a data copy that runs no agents");
});
