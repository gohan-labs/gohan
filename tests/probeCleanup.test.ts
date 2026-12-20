import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeCanaries, removeProbeCanaries } from "../src/core/codex";

// `npm run probe:codex` cleanup (found 2026-11-26 in docs/gohan/40 work): the old rule `p.endsWith("c.txt") ? dirname(p) : p`
// removed the WHOLE data folder when the token ended in "c" (the data canary is `jv-canary-<tok>.txt`). This runs the
// probe's own canary layout and cleanup list in temp folders — no Codex, no real data.
test("probe cleanup removes only its canaries — never the data folder, also for a token ending in c", async () => {
  for (const tok of ["00000000000c", "abcabcabcabc", "0123456789ab"]) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "prc-")));
    try {
      const home = path.join(root, "home"), data = path.join(root, "data"), tmp = path.join(root, "tmp");
      for (const d of [home, data, tmp, path.join(home, "Code")]) await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(data, "keep.json"), "{}");
      const { canaries } = probeCanaries(tok, home, data, tmp);
      for (const [p, s] of canaries) { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, s + "\n"); }
      await removeProbeCanaries(tok, home, data, tmp);
      assert.equal(await fs.readFile(path.join(data, "keep.json"), "utf8").catch(() => "GONE"), "{}", `${tok}: the data folder survives`);
      for (const [p] of canaries) assert.equal(await fs.lstat(p).then(() => true, () => false), false, `${tok}: ${p} removed`);
      assert.deepEqual((await fs.readdir(home)).sort(), ["Code"]); assert.deepEqual(await fs.readdir(path.join(home, "Code")), []); assert.deepEqual(await fs.readdir(tmp), []);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }
});
