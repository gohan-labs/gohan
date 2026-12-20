import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dotenvAllowed, mergeEnv } from "../src/core/env";

// Regression: an empty exported shell var must NOT shadow the real value in .env.
// (Observed live: `export ANTHROPIC_API_KEY=""` left the manual parser refusing to
// fill the key, breaking the run.)

test("empty shell var does NOT shadow .env", () => {
  const env: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "" };
  mergeEnv("ANTHROPIC_API_KEY=sk-from-dotenv", env);
  assert.equal(env.ANTHROPIC_API_KEY, "sk-from-dotenv");
});

test("undefined var is filled from .env", () => {
  const env: Record<string, string | undefined> = {};
  mergeEnv("REPO_PATH=/a/b", env);
  assert.equal(env.REPO_PATH, "/a/b");
});

test("a non-empty real env var wins over .env", () => {
  const env: Record<string, string | undefined> = { MODEL_M0: "claude-opus-4-8" };
  mergeEnv("MODEL_M0=claude-haiku-4-5", env);
  assert.equal(env.MODEL_M0, "claude-opus-4-8");
});

test("quoted values are unwrapped", () => {
  const env: Record<string, string | undefined> = {};
  mergeEnv('TOKEN="abc123"', env);
  assert.equal(env.TOKEN, "abc123");
});

// A data copy (SP_DATA_DIR) never reads the checkout's .env unless the run opts in — removing a key from the
// environment of an isolated UI test is otherwise undone by mergeEnv (empty counts as unset).
test("the normal run reads .env; a data copy does not, unless SP_DOTENV=1", () => {
  assert.equal(dotenvAllowed({}), true);
  assert.equal(dotenvAllowed({ SP_DATA_DIR: "" }), true);
  assert.equal(dotenvAllowed({ SP_DATA_DIR: "/tmp/copy" }), false);
  assert.equal(dotenvAllowed({ SP_DATA_DIR: "/tmp/copy", SP_DOTENV: "0" }), false);
  assert.equal(dotenvAllowed({ SP_DATA_DIR: "/tmp/copy", SP_DOTENV: "1" }), true);
});

test("loadEnv in a data copy leaves a removed key empty even when the checkout has a .env", () => {
  // a throwaway project root with its own .env and a copy of env.ts — the real checkout's .env is never read
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = mkdtempSync(path.join(os.tmpdir(), "gohan-env-"));
  try {
    const src = path.join(root, "src", "core");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "env.ts"), readFileSync(path.join(repo, "src", "core", "env.ts"), "utf8"));
    writeFileSync(path.join(root, ".env"), "ANTHROPIC_API_KEY=sk-from-dotenv-canary\n");
    const probe = `import { loadEnv } from ${JSON.stringify(pathToFileURL(path.join(src, "env.ts")).href)}; loadEnv(); console.log(JSON.stringify(process.env.ANTHROPIC_API_KEY ?? null));`;
    const run = (extra: Record<string, string>) => {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: root, ANTHROPIC_API_KEY: "", ...extra };
      const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe], { env, encoding: "utf8", cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim());
    };
    assert.equal(run({}), "sk-from-dotenv-canary", "the normal run still reads .env");
    assert.equal(run({ SP_DATA_DIR: path.join(root, "data") }), "", "a data copy must not read .env");
    assert.equal(run({ SP_DATA_DIR: path.join(root, "data"), SP_DOTENV: "1" }), "sk-from-dotenv-canary", "opt-in reads it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
