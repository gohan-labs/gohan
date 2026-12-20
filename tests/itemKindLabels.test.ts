import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ITEM_KINDS } from "../src/core/dailyReview";

// 30 §2.1: every daily item kind the review can write has a Chinese label on the wiki page (src/web/wiki.js ITEM_ZH) —
// otherwise the page shows the raw English kind (as `outcome` would have). Reads the browser file's source; does not
// render a page.

test("wiki.js labels every daily item kind", () => {
  const src = readFileSync(path.join(import.meta.dirname, "..", "src", "web", "wiki.js"), "utf8");
  const m = /const ITEM_ZH = (\{[^}]*\});/.exec(src);
  assert.ok(m, "ITEM_ZH found");
  const labels = Function(`return ${m![1]}`)() as Record<string, string>;
  for (const k of ITEM_KINDS) assert.ok(labels[k]?.trim(), `no label for ${k}`);
  assert.equal(labels.outcome, "结果");
});
