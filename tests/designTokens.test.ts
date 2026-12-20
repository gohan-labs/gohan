import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Design V1 lint (PLAN_DESIGN_v2 §3.1, DESIGN_SPEC "Tokens"): every page uses the motion tokens
// (no literal durations / cubic-beziers outside :root), declares color-scheme: dark, has a
// :focus-visible ring, never goes below the 13px text floor, and has a reduced-motion block.

// A page's styles = its inline <style> blocks plus its own linked sheets (49: wiki.html's block moved, unchanged, to
// wiki.css so 工具 can share it; 工具 and 任务 use layer.css). brand.css is checked on its own below.
const styles = (html: string) => [
  ...[...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]),
  ...[...html.matchAll(/<link rel="stylesheet" href="\/([a-z]+\.css)" \/>/g)].map((m) => m[1]!).filter((f) => f !== "brand.css").map((f) => readFileSync(`src/web/${f}`, "utf8")),
].join("\n");
const PAGES = ["assistant", "wiki", "session", "tools", "tasks"].map((n) => ({ name: n, html: readFileSync(`src/web/${n}.html`, "utf8") }));
const withoutRoot = (css: string) => css.replace(/:root\s*\{[^}]*\}/g, "");

for (const { name, html } of PAGES) {
  const css = styles(html);
  test(`${name}: transitions/animations use tokens only`, () => {
    const decls = [...withoutRoot(css).matchAll(/(?:transition(?:-delay|-duration)?|animation(?:-delay|-duration)?)\s*:\s*([^;}]*)/g)].map((m) => m[1]!.trim());
    const bad = decls.filter((v) => v !== "none" && v !== "none !important" && (/(^|[\s,(])\d*\.?\d+m?s\b/.test(v) || /cubic-bezier\(/.test(v)));
    assert.deepEqual(bad, []);
  });
  test(`${name}: color-scheme dark, focus ring, reduced motion`, () => {
    assert.match(css, /color-scheme:\s*dark/);
    assert.match(css, /:focus-visible/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
  });
  test(`${name}: no text below 13px`, () => {
    assert.deepEqual(tooSmall(css), []);
  });
}

// Scheme C (DESIGN_SPEC 「跨端品牌」): fonts are self-hosted, amber is gone, and the two colour meanings live in brand.css.
const tooSmall = (css: string) => [...css.matchAll(/font(?:-size)?\s*:\s*[^;}]*?\b(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1])).filter((n) => n < 13);
const web = (f: string) => readFileSync(`src/web/${f}`, "utf8");
test("nav and /brief keep the 13px floor", () => {
  assert.deepEqual(tooSmall(web("nav.js")), []);
  assert.deepEqual(tooSmall(styles(web("index.html"))), []);
});
for (const n of ["assistant.html", "wiki.html", "wiki.css", "layer.css", "tools.html", "tasks.html", "tools.js", "tasks.js", "agentViews.js", "session.html", "index.html", "nav.js", "voice.js", "assistant.js"]) {
  test(`${n}: no Google Fonts, no old colour tokens`, () => {
    const text = web(n);
    assert.doesNotMatch(text, /fonts\.(googleapis|gstatic)\.com/);
    assert.doesNotMatch(text, /#f0cf8f|#8fe3f0|var\(--(amber|ice)\b/i);
  });
}
for (const n of ["assistant.html", "wiki.html", "tools.html", "tasks.html", "session.html", "index.html"]) {
  test(`${n}: links the shared brand sheet`, () => assert.match(web(n), /<link rel="stylesheet" href="\/brand\.css" \/>/));
}
test("brand sheet: scheme C values and self-hosted fonts that exist", () => {
  const css = web("brand.css");
  assert.match(css, /--work:\s*#e8734a/);
  assert.match(css, /--need:\s*#8fe3f0/);
  const fonts = [...css.matchAll(/url\("\/fonts\/([^"]+\.woff2)"\)/g)].map((m) => m[1]!);
  assert.equal(fonts.length, 3);
  for (const f of fonts) assert.ok(readFileSync(`src/web/fonts/${f}`).length > 1000, f);
  assert.deepEqual(tooSmall(css), []);
});

// The `hidden` attribute must always win over a component's own display (a ghost 撤销 bar was
// visible on every load because `#undoBar { display: flex }` beat `hidden` — found by simulate_author.py).
for (const n of ["assistant", "wiki", "session", "index", "tools", "tasks"]) {
  test(`${n}: [hidden] always wins`, () => {
    const html = readFileSync(`src/web/${n}.html`, "utf8");
    assert.match(html + styles(html), /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  });
}
