import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NO_RG_WARNING, search } from "../src/core/retriever";

// A root folder that does not exist also makes the spawn fail with ENOENT (its cwd is missing). That is not a missing
// rg: the result is empty and nothing tells the user to install ripgrep. rg itself is on PATH here (unchanged).
// Runs first: the warning is once per process, so after the no-rg test below it could not show up here at all.
test("search in a folder that does not exist: empty result, no 'install ripgrep' warning", async (t) => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-noroot-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.join(" ")); };
  try {
    assert.deepEqual(await search(path.join(d, "missing"), ["needle"]), []);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warned, [], "no warning for a missing folder");
});

// Project search runs the `rg` command. Without it there is nothing to search with: the result is still empty, but a
// warning says why (once per process) instead of looking like "no matches". Fictional temp folder; PATH points at an
// empty folder only for the duration of the call.
test("search without rg on PATH: empty result and one visible warning (not silent zero hits)", async (t) => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-norg-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  await fs.writeFile(path.join(d, "a.txt"), "needle\n");
  const warned: string[] = [];
  const warn = console.warn, savedPath = process.env.PATH;
  console.warn = (...a: unknown[]) => { warned.push(a.join(" ")); };
  process.env.PATH = path.join(d, "empty-bin");
  try {
    assert.deepEqual(await search(d, ["needle"]), []);
    assert.deepEqual(await search(d, ["needle"]), []);
  } finally {
    console.warn = warn;
    process.env.PATH = savedPath;
  }
  assert.deepEqual(warned, [NO_RG_WARNING], "warned exactly once");
});
