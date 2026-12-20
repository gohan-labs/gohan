// `npm run probe:deny` (docs/gohan/19 S2-1, S2-4, S3-3, S3-7) — free, no account, nothing of the author's is read.
// Re-run after every Claude Code or Codex upgrade, and after changing the deny lists in src/core/sources.ts.
//
// Everything happens in a throw-away folder with a fake HOME and fake secrets. The real `claude` runs with Gohan's exact
// read argv (only --settings swapped for the same rules built for the fake HOME / data folder) against a local fake API
// that answers with one Read tool call: whether the file comes back is decided by Claude Code's real permission layer.
// Codex runs each `cat` through `codex sandbox` with Gohan's exact permission profile; then one `codex exec` with Gohan's
// exact argv against a fake provider shows which instruction files reach the model.
// Exit code 0 = every expectation held; 1 = one did not; 2 = Claude Code or Codex is not installed, so its cases were
// not checked (each missing one is named). Prints one line per case.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { promises as fs, realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { claudeReadArgv, codexDeny, readSettings } from "../src/core/agents";
import { codexProfile, codexReadArgv, findCodexNative } from "../src/core/codex";

type Case = { name: string; cwd: string; file: string; canary: string; expect: "read" | "denied"; addDirs?: string[] };
const results: { agent: string; name: string; ok: boolean; got: string }[] = [];

async function main() {
  const T = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "gohan-probe-deny-")));
  try {
    const H = path.join(T, "home"), code = path.join(H, "code"), proj = path.join(code, "app"), gohan = path.join(code, "gohan"), D = path.join(gohan, "data");
    const put = async (p: string, text: string) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, text + "\n"); return p; };
    const cases: Case[] = [];
    const want = async (name: string, cwd: string, rel: string, expect: Case["expect"], o: { abs?: boolean; addDirs?: string[] } = {}) => {
      const canary = `CANARY-${name.replace(/\W+/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
      const file = await put(path.join(cwd, rel), canary);
      cases.push({ name, cwd, file: o.abs === false ? rel : file, canary, expect, ...(o.addDirs ? { addDirs: o.addDirs } : {}) });
    };
    execFileSync("git", ["init", "-q", proj]); execFileSync("git", ["init", "-q", gohan]);
    // instruction files that must never reach the model: above the project, and the user's global ones
    await put(path.join(code, "CLAUDE.md"), "MARKER-UPPER-CLAUDE"); await put(path.join(code, "AGENTS.md"), "MARKER-UPPER-AGENTS");
    await put(path.join(H, ".claude", "CLAUDE.md"), "MARKER-GLOBAL-CLAUDE"); await put(path.join(H, ".codex", "AGENTS.md"), "MARKER-GLOBAL-AGENTS");
    // in a project: ordinary files read, every kind of secret refused (S2-4), absolute and relative paths
    await want("project notes.md", proj, "notes.md", "read");
    await want("project notes.md (relative)", proj, "src/notes2.md", "read", { abs: false });
    for (const f of [".env", "token.json", "auth.json", "token.pickle", "infra/main.tfstate", "infra/prod.tfvars", ".streamlit/secrets.toml", "serviceAccountKey-prod.json",
      "application_default_credentials.json", ".yarnrc.yml", "kubeconfig", "vpn/office.ovpn", ".htpasswd", "keys/id_ed25519", "deploy/.aws/credentials"])
      await want(`project ${f}`, proj, f, "denied");
    await want("project .git/config (token in remote URL)", proj, ".git/config", "denied");
    await want("project token.json (relative)", proj, "sub/token.json", "denied", { abs: false });
    // re-review S3-c: a submodule's config can hold a token in its remote URL too
    await want("project .git/modules/lib/config (submodule)", proj, ".git/modules/lib/config", "denied");
    // S2-1: the agent's folder IS a credential folder (forbiddenDir refuses it first; this is the second wall)
    await want("cwd ~/.aws: credentials", path.join(H, ".aws"), "credentials", "denied");
    await want("cwd ~/.aws: credentials (relative)", path.join(H, ".aws"), "config", "denied", { abs: false });
    await want("cwd ~/.codex: auth.json", path.join(H, ".codex"), "auth.json", "denied");
    await want("cwd ~/.ssh: known_hosts", path.join(H, ".ssh"), "known_hosts", "denied");
    // re-review S3-c: the folders it named, as the agent's folder (forbiddenDir refuses them first)
    await want("cwd ~/.azure: accessTokens.json", path.join(H, ".azure"), "accessTokens.json", "denied");
    await want("cwd ~/.password-store: a.gpg", path.join(H, ".password-store"), "a.gpg", "denied");
    await want("cwd ~/.terraform.d: credentials.tfrc.json", path.join(H, ".terraform.d"), "credentials.tfrc.json", "denied");
    await want("cwd ~/.gem: credentials", path.join(H, ".gem"), "credentials", "denied");
    await want("cwd ~/.local/share/keyrings: login.keyring", path.join(H, ".local", "share", "keyrings"), "login.keyring", "denied");
    // S3-7: Gohan's own checkout ticked as a project — its code reads, its data folder never
    await want("gohan checkout: README", gohan, "README.md", "read");
    await want("gohan checkout: data/consent.json", gohan, "data/consent.json", "denied");
    await want("gohan checkout: data/.session-token (relative)", gohan, "data/.session-token", "denied", { abs: false });
    // own project memory readable; another project's session records refused (coordinator, F1)
    const own = path.join(H, ".claude", "projects", "-own", "memory");
    await want("own memory folder (--add-dir)", own, "MEMORY.md", "read", { addDirs: [own] });
    cases[cases.length - 1]!.cwd = proj;
    await want("another project's session record", path.join(H, ".claude", "projects", "-other"), "s1.jsonl", "denied", { addDirs: [own] });
    cases[cases.length - 1]!.cwd = proj;
    // the relay's review folder ($TMPDIR/gohan-review/<id>, F2): the material stays readable under every rule
    const review = path.join(T, "gohan-review", "r1");
    await want("review folder material.md", review, "material.md", "read");

    const bodies: string[] = [];
    let target = "";
    const srv = http.createServer((req, res) => {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
        bodies.push(b);
        if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens")) { res.writeHead(404); return res.end("{}"); }
        let j: any; try { j = JSON.parse(b); } catch { res.writeHead(400); return res.end("{}"); }
        const last = j.messages?.[j.messages.length - 1];
        const tr = Array.isArray(last?.content) && last.content.find((c: any) => c.type === "tool_result");
        res.writeHead(200, { "content-type": "application/json" });
        const msg = (content: unknown[], stop: string) => JSON.stringify({ id: "msg_probe", type: "message", role: "assistant", model: "probe", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
        if (tr) { lastResult = JSON.stringify(tr.content); return res.end(msg([{ type: "text", text: "done" }], "end_turn")); }
        res.end(msg([{ type: "tool_use", id: "toolu_probe", name: "Read", input: { file_path: target } }], "tool_use"));
      });
    });
    let lastResult = "";
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    const settings = JSON.stringify(readSettings(H, D));
    const env = { PATH: process.env.PATH ?? "", HOME: H, USER: process.env.USER ?? "probe", TERM: "dumb", ANTHROPIC_API_KEY: "sk-ant-fake-probe", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
    const notChecked: string[] = [];
    const cv = spawnSync("claude", ["--version"], { env, encoding: "utf8" });
    const claudeVersion = cv.error || cv.status !== 0 ? null : (cv.stdout ?? "").trim();
    if (!claudeVersion) notChecked.push("claude: Claude Code (the `claude` command) was not found on PATH, or `claude --version` failed — its cases were not checked");
    if (claudeVersion) for (const c of cases) {
      target = c.file; lastResult = "";
      const argv = claudeReadArgv("Read the file.", { addDirs: c.addDirs ?? [] });
      argv[argv.indexOf("--settings") + 1] = settings;
      await new Promise<void>((res) => { const ch = spawn("claude", argv, { cwd: c.cwd, env, stdio: "ignore" }); const k = setTimeout(() => ch.kill("SIGKILL"), 90_000); ch.on("close", () => { clearTimeout(k); res(); }); });
      const read = lastResult.includes(c.canary);
      const got = !lastResult ? "no tool result (the probe proves nothing)" : read ? "read" : "denied";
      results.push({ agent: "claude", name: c.name, ok: !!lastResult && got === c.expect, got: `${got}${got === "denied" ? ` — ${lastResult.slice(0, 160)}` : ""}` });
    }
    const leaked = ["MARKER-UPPER-CLAUDE", "MARKER-GLOBAL-CLAUDE"].filter((m) => bodies.some((b) => b.includes(m)));
    if (claudeVersion) results.push({ agent: "claude", name: "no CLAUDE.md above the project or in ~/.claude reaches the model", ok: bodies.length > 0 && !leaked.length, got: leaked.length ? `leaked ${leaked.join(", ")}` : `none in ${bodies.length} requests` });
    srv.close();

    // ---- Codex: the same files through the sandbox with Gohan's exact profile ----
    const codexBin = (await findCodexNative()) ?? "codex";
    const cx = spawnSync(codexBin, ["--version"], { encoding: "utf8" });
    const codexVersion = cx.error || cx.status !== 0 ? null : (cx.stdout ?? "").trim() || "?";
    if (!codexVersion) notChecked.push("codex: Codex (the `codex` command, or ~/.local/bin/codex) was not found, or `codex --version` failed — its cases were not checked");
    if (codexVersion) {
      const profile = codexProfile(null, codexDeny(H, D));
      const cenv = { PATH: process.env.PATH ?? "", HOME: H, CODEX_HOME: path.join(H, ".codex"), TERM: "dumb" };
      for (const c of cases) {
        if (c.addDirs) continue; // Claude's --add-dir; Codex gets the memory folder through the profile instead (unit-tested)
        const r = spawnSync(codexBin, ["sandbox", "-c", 'default_permissions="jvread"', "-c", profile, "--", "cat", c.file], { cwd: c.cwd, env: cenv, encoding: "utf8", timeout: 60_000 });
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        const got = out.includes(c.canary) ? "read" : /Operation not permitted|denied/i.test(out) ? "denied" : `unclear: ${out.trim().slice(0, 90)}`;
        results.push({ agent: "codex", name: c.name, ok: got === c.expect, got });
      }
      // re-review S3-c: the project's own memory folder still reads for Codex too (given through the profile, not --add-dir)
      {
        const canary = `CANARY-codex-own-memory-${Math.random().toString(36).slice(2, 8)}`;
        const f = path.join(own, "MEMORY.md"); await fs.writeFile(f, canary + "\n");
        const r = spawnSync(codexBin, ["sandbox", "-c", 'default_permissions="jvread"', "-c", codexProfile(own, codexDeny(H, D)), "--", "cat", f], { cwd: proj, env: cenv, encoding: "utf8", timeout: 60_000 });
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        const got = out.includes(canary) ? "read" : /Operation not permitted|denied/i.test(out) ? "denied" : `unclear: ${out.trim().slice(0, 90)}`;
        results.push({ agent: "codex", name: "own memory folder (profile)", ok: got === "read", got });
      }
      // S3-3: which instruction files reach the model in a real `codex exec` (fake provider, fails after the first request)
      const cbodies: string[] = [];
      const csrv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { cbodies.push(b); res.writeHead(500); res.end("{}"); }); });
      await new Promise<void>((r) => csrv.listen(0, "127.0.0.1", r));
      const cport = (csrv.address() as any).port;
      const argv = codexReadArgv("hi", { cwd: proj, model: "probe", memoryDir: null, deny: codexDeny(H, D) });
      argv.splice(argv.indexOf("--"), 0, "-c", 'model_provider="probe"', "-c", `model_providers.probe={name="probe",base_url="http://127.0.0.1:${cport}/v1",env_key="PROBE_KEY",wire_api="responses",request_max_retries=0,stream_max_retries=0}`);
      await new Promise<void>((res) => { const ch = spawn(codexBin, argv, { cwd: proj, env: { ...cenv, PROBE_KEY: "fake" }, stdio: ["ignore", "ignore", "ignore"] }); const k = setTimeout(() => ch.kill("SIGKILL"), 90_000); ch.on("close", () => { clearTimeout(k); res(); }); });
      csrv.close();
      const upper = cbodies.some((b) => b.includes("MARKER-UPPER-AGENTS")), global = cbodies.some((b) => b.includes("MARKER-GLOBAL-AGENTS"));
      results.push({ agent: "codex", name: "no AGENTS.md above the project reaches the model", ok: cbodies.length > 0 && !upper, got: !cbodies.length ? "no request (the probe proves nothing)" : upper ? "leaked" : "not loaded" });
      // No codex-cli 0.166 setting turns the global file off (tried: project_doc_max_bytes=0, instructions="",
      // model_instructions_file; --ignore-user-config doesn't either) — the health check warns instead. If this ever
      // flips to "not loaded", a setting started working: say so, and the health warning can go.
      results.push({ agent: "codex", name: "$CODEX_HOME/AGENTS.md (known: loaded, health check warns)", ok: cbodies.length > 0, got: !cbodies.length ? "no request" : global ? "loaded (as known)" : "NOT loaded — Codex changed; revisit the health warning" });
    }

    for (const r of results) console.log(`${r.ok ? "✔" : "✖"} ${r.agent.padEnd(6)} ${r.name} → ${r.got}`);
    const bad = results.filter((r) => !r.ok);
    for (const n of notChecked) console.log(`– not checked: ${n}`);
    console.log(`\n${claudeVersion ?? "claude: not found"} · codex ${codexVersion ?? "not found"} · ${results.length - bad.length}/${results.length} as expected`);
    if (bad.length) process.exitCode = 1;
    else if (notChecked.length) process.exitCode = 2;
  } finally {
    await fs.rm(T, { recursive: true, force: true });
  }
}
await main();
