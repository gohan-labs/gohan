import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "../src/core/entry";
import { projectRoot } from "../src/core/env";

// Two command-line entry points, run from a copy of src/ in a folder whose path has a space and non-ASCII characters
// (a checkout anywhere a stranger may put it). Everything is in a temp dir: fictional .env, temp HOME, temp data; the
// checkout's own .env and data/ are never read (the copy's project root is the temp dir).

async function copyCheckout(t: any): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-cli entry 数据-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  const root = path.join(d, "my code", "gohan 副本");
  await fs.mkdir(root, { recursive: true });
  for (const dir of ["src", "tools/chrome-clip"]) await fs.cp(path.join(projectRoot(), dir), path.join(root, dir), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) await fs.copyFile(path.join(projectRoot(), f), path.join(root, f));
  await fs.symlink(path.join(projectRoot(), "node_modules"), path.join(root, "node_modules"));
  await fs.mkdir(path.join(d, "home"));
  return root;
}

function run(root: string, script: string, args: string[], env: Record<string, string>) {
  const clean = { ...process.env };
  for (const k of ["PORT", "SP_DATA_DIR", "SP_DOTENV", "JARVIS_DOCS_ROOT"]) delete clean[k];
  return spawnSync(process.execPath, ["--import", "tsx", path.join(root, "src", script), ...args],
    { cwd: root, input: "", encoding: "utf8", timeout: 60_000, env: { ...clean, HOME: path.join(root, "..", "..", "home"), ...env } });
}

test("isEntryPoint: a path with spaces and non-ASCII characters matches its own (percent-encoded) module URL", async (t) => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan entry 中文-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  const file = path.join(d, "a b", "脚本.ts");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, "");
  const url = pathToFileURL(file).href;
  assert.notEqual(url, `file://${file}`, "the URL really is encoded (else this test proves nothing)");
  assert.equal(isEntryPoint(url, file), true);
  assert.equal(isEntryPoint(url, path.relative(process.cwd(), file)), true, "a relative argv[1] too");
  assert.equal(isEntryPoint(url, path.join(d, "other.ts")), false);
  assert.equal(isEntryPoint(url, undefined), false);
});

test("npm run activity from a checkout whose path has a space and non-ASCII characters still runs the command", async (t) => {
  const root = await copyCheckout(t);
  const data = path.join(root, "..", "..", "data");
  const r = run(root, "activity.ts", ["day", "2026-01-05"], { SP_DATA_DIR: data });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^2026-01-05 · 记录 0 分/m, `the day summary is printed (stdout was ${JSON.stringify(r.stdout)})`);
});

test("npm run chrome-clip takes PORT from .env (as docs/install.md says); a PORT in the environment still wins", async (t) => {
  const root = await copyCheckout(t);
  await fs.writeFile(path.join(root, ".env"), "PORT=4399\n");
  const dest = path.join(root, "..", "..", "home", "Library", "Application Support", "Jarvis", "chrome-clip");
  const fromEnvFile = run(root, "chromeClip.ts", [], {});
  assert.equal(fromEnvFile.status, 0, fromEnvFile.stderr);
  assert.match(fromEnvFile.stdout, /连接端口 4399/, "the port from .env");
  assert.ok((await fs.readFile(path.join(dest, "popup.js"), "utf8")).includes("127.0.0.1:4399"));
  const shellWins = run(root, "chromeClip.ts", [], { PORT: "4400" });
  assert.equal(shellWins.status, 1, "a different port is refused without --force (the existing rule) — so 4400 was used, not .env's 4399");
  assert.match(shellWins.stderr, /另一个端口/);
});
