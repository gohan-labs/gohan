// PLAN_BROWSER §4 — HTML → readable text, in a worker_thread the server kills after a few seconds
// (Readability on linkedom is synchronous and overflows the stack on deeply nested pages — review 2 #1).
// Plain JS on purpose: the worker needs no TypeScript loader. linkedom has no JS engine: page scripts never run.
import { parentPort, workerData } from "node:worker_threads";
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";

const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "aside", "blockquote", "pre", "ul", "ol", "li", "table", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "figcaption", "dl", "dt", "dd", "hr", "br", "address", "details", "summary"]);
const SKIP = new Set(["script", "style", "noscript", "template", "svg", "img", "picture", "video", "audio", "iframe", "object", "embed", "canvas", "form", "input", "button", "select", "textarea", "head", "title", "meta", "link"]);

function hostOf(href, base) {
  try { const u = new URL(href, base); return /^https?:$/.test(u.protocol) ? u.hostname : null; } catch { return null; }
}

/** A linear walk (an explicit stack — no recursion) → plain text with paragraph breaks; a link to ANOTHER site
 * keeps its real host: `text (→ host)` (links within the page's own site and empty links add nothing). */
export function toText(root, base, cap) {
  let own = "";
  try { own = new URL(base).hostname.replace(/^www\./, ""); } catch { /* no base */ }
  const out = [];
  let len = 0;
  const push = (s) => { if (len < cap) { out.push(s); len += s.length; } };
  const stack = [{ node: root, exit: false }];
  while (stack.length && len < cap) {
    const { node, exit, at } = stack.pop();
    if (node.nodeType === 3) { push(node.textContent.replace(/\s+/g, " ")); continue; }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) continue;
    const tag = (node.localName || "").toLowerCase();
    if (SKIP.has(tag)) continue;
    if (exit) {
      if (tag === "a") {
        const h = hostOf(node.getAttribute("href") || "", base);
        const said = out.slice(at).join("").trim();
        if (h && said && h.replace(/^www\./, "") !== own && !h.endsWith("." + own)) push(` (→ ${h})`);
      }
      if (BLOCK.has(tag)) push("\n\n");
      continue;
    }
    if (tag === "br") { push("\n"); continue; }
    if (tag === "li") push("\n• ");
    else if (/^h[1-6]$/.test(tag)) push("\n\n");
    else if (BLOCK.has(tag)) push("\n\n");
    stack.push({ node, exit: true, at: out.length });
    const kids = node.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], exit: false });
  }
  const text = out.join("").replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/•\s*\n+/g, "• ").replace(/\n{3,}/g, "\n\n").trim();
  return { text: text.slice(0, cap), truncated: len >= cap };
}

function run({ html, url, cap }) {
  const { document } = parseHTML(html);
  const pageTitle = (document.querySelector("title")?.textContent || "").replace(/\s+/g, " ").trim();
  const lang = document.documentElement?.getAttribute("lang") || "";
  // WeChat articles keep the body `visibility:hidden` until their own script runs (found in P1) — un-hide only that container
  for (const el of document.querySelectorAll("#js_content, .rich_media_content")) el.removeAttribute("style");
  let article = null;
  try { article = new Readability(document, { maxElemsToParse: 20000, charThreshold: 200 }).parse(); } catch { article = null; }
  let body;
  if (article?.content) body = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`).document.body;
  else body = parseHTML(html).document.body;
  const { text, truncated } = body ? toText(body, url, cap) : { text: "", truncated: false };
  return { title: (article?.title || pageTitle || "").slice(0, 300), byline: (article?.byline || "").replace(/\s+/g, " ").trim().slice(0, 60), site: (article?.siteName || "").slice(0, 120), lang, text, truncated, readable: !!article };
}

if (parentPort && workerData) {
  try { parentPort.postMessage({ ok: true, page: run(workerData) }); }
  catch (e) { parentPort.postMessage({ ok: false, error: String(e?.message ?? e).slice(0, 200) }); }
}
