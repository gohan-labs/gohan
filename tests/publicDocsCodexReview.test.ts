import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// docs/gohan/70 A11 — the public docs say what the code does (agents.ts: a review step skips the project's Git and Codex
// grant; relay.test.ts "a plain folder can still be REVIEWED by Codex" proves the code side). Proves only the wording.
// In this repository the public files live under oss/public/; in the exported public repository they are at the root.
const read = (p: string) => {
  const dev = new URL(`../oss/public/${p}`, import.meta.url);
  return readFileSync(existsSync(dev) ? dev : new URL(`../${p}`, import.meta.url), "utf8");
};

test("70 A11: README, README.zh-CN, install.md and layers-and-language say Codex review alone does not need 允许修改", () => {
  assert.match(read("README.md"), /Using Codex only to review Claude Code's work does not need 允许修改/);
  assert.doesNotMatch(read("README.md"), /or to use Codex, also turn on/);
  assert.match(read("README.zh-CN.md"), /只让 Codex 审查 Claude Code 做的结果，不需要打开“允许修改”/);
  assert.match(read("docs/install.md"), /Using Codex only to review what Claude Code did does not need step 3 \(允许修改\)/);
  assert.doesNotMatch(read("docs/install.md"), /only for Codex tasks and reviews\): needs all three steps above/);
  assert.match(read("docs/product/layers-and-language.md"), /只让 Codex 审查不需要/);
});
