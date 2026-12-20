import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalPathSource } from "../src/core/localPathSource";
import { verifyStructural } from "../src/core/citation";

// SAFETY-CRITICAL TEST: structural citation verification must catch a citation
// that does not resolve (missing file, out-of-range line) and pass a real one.
// It must NOT claim semantic truth — only that file:line exists.

let dir: string;
let source: LocalPathSource;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-cite-"));
  await fs.mkdir(path.join(dir, "app"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "app", "main.py"),
    ["from fastapi import FastAPI", "", "app = FastAPI(title='Tidewell')", "", "@app.get('/health')", "def health():", "    return {'ok': True}"].join("\n"),
  );
  source = new LocalPathSource(dir);
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

test("resolves a valid file:line and returns the excerpt", async () => {
  const r = await verifyStructural(source, "app/main.py", 3, null);
  assert.equal(r.resolves, true);
  assert.ok(r.excerpt && r.excerpt.includes("FastAPI(title='Tidewell')"));
});

test("resolves a valid line range", async () => {
  const r = await verifyStructural(source, "app/main.py", 5, [5, 7]);
  assert.equal(r.resolves, true);
  assert.ok(r.excerpt && r.excerpt.includes("def health()"));
});

test("does NOT resolve a citation to a missing file (wrong-file)", async () => {
  const r = await verifyStructural(source, "app/does_not_exist.py", 1, null);
  assert.equal(r.resolves, false);
  assert.match(r.resolveNote, /file not found/);
  assert.equal(r.excerpt, null);
});

test("does NOT resolve a line beyond the end of the file", async () => {
  const r = await verifyStructural(source, "app/main.py", 9001, null);
  assert.equal(r.resolves, false);
  assert.match(r.resolveNote, /out of range/);
});

test("does NOT resolve an empty file path", async () => {
  const r = await verifyStructural(source, "", 1, null);
  assert.equal(r.resolves, false);
});

test("file-only citation (no line) resolves with a weak head excerpt", async () => {
  const r = await verifyStructural(source, "app/main.py", null, null);
  assert.equal(r.resolves, true);
  assert.match(r.resolveNote, /no specific line/);
});

test("a citation pointing at the WRONG file still fails structurally", async () => {
  // The claim might be 'about' main.py, but cites a path that doesn't exist:
  const r = await verifyStructural(source, "app/auth/jwt.py", 42, [42, 50]);
  assert.equal(r.resolves, false);
  assert.match(r.resolveNote, /file not found/);
});
