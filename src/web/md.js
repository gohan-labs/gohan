// A small, SAFE Markdown renderer for 「文档」 (PLAN_DOCS §2 + review M2). Two halves:
//   parseMarkdown(text) → a plain AST (pure; unit-tested in Node);
//   renderMarkdown(text, document) → DOM built with createElement/textContent ONLY.
// Raw HTML is never interpreted — `<script>` shows as text. Links only http(s)/mailto, with the
// real host shown next to them; images are never loaded (tracking pixels) — shown as a text label.

const WS_CTRL = /[\u0000- \u007f-\u009f\u00ad\u200b-‏\u2028\u2029\u2060\ufeff]/g;

/** Only absolute http:, https:, mailto: — after removing whitespace/control characters (so
 * "java\tscript:" can't sneak through). No base URL: "//evil", "/x" and relative links are refused. */
export function safeHref(raw) {
  const s = String(raw ?? "").replace(WS_CTRL, "");
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol === "http:" || u.protocol === "https:") return u.hostname ? { href: u.href, label: u.hostname } : null;
  if (u.protocol === "mailto:") { let label = u.pathname; try { label = decodeURIComponent(label); } catch {} return { href: u.href, label }; }
  return null;
}

// ---- inline ----
function parseInline(s) {
  const out = [];
  let text = "";
  const flush = () => { if (text) { out.push({ t: "text", v: text }); text = ""; } };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const rest = s.slice(i);
    let m;
    if (c === "\\" && i + 1 < s.length && /[\\`*_{}\[\]()#+\-.!~<>|]/.test(s[i + 1])) { text += s[i + 1]; i += 2; continue; }
    if (c === "`" && (m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest))) { flush(); out.push({ t: "code", v: m[2].trim() || m[2] }); i += m[0].length; continue; }
    if (c === "!" && (m = /^!\[([^\]]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/.exec(rest))) { flush(); out.push({ t: "img", alt: m[1], src: m[2] }); i += m[0].length; continue; }
    if (c === "[" && (m = /^\[((?:[^\[\]\\]|\\.|\[[^\]]*\])*)\]\(\s*<?((?:[^()\s>]|\([^()\s]*\))*)>?(?:\s+"[^"]*")?\s*\)/.exec(rest))) { flush(); out.push({ t: "link", href: m[2], kids: parseInline(m[1]) }); i += m[0].length; continue; }
    if (c === "<" && (m = /^<([A-Za-z][A-Za-z0-9+.\-]{1,31}:[^\s<>]*)>/.exec(rest))) { flush(); out.push({ t: "link", href: m[1], kids: [{ t: "text", v: m[1] }] }); i += m[0].length; continue; }
    if ((c === "h" || c === "H") && (m = /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"，。；：！？）」』]/i.exec(rest)) && !/[A-Za-z0-9]$/.test(text)) { flush(); out.push({ t: "link", href: m[0], kids: [{ t: "text", v: m[0] }] }); i += m[0].length; continue; }
    if ((c === "*" || c === "_") && (m = (c === "*" ? /^\*\*(?=\S)([\s\S]*?\S)\*\*/ : /^__(?=\S)([\s\S]*?\S)__/).exec(rest))) { flush(); out.push({ t: "strong", kids: parseInline(m[1]) }); i += m[0].length; continue; }
    if ((c === "*" || c === "_") && (m = (c === "*" ? /^\*(?=\S)([^*]*?\S)\*/ : /^_(?=\S)([^_]*?\S)_(?![A-Za-z0-9])/).exec(rest)) && !(c === "_" && /[A-Za-z0-9]$/.test(text))) { flush(); out.push({ t: "em", kids: parseInline(m[1]) }); i += m[0].length; continue; }
    if (c === "~" && (m = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest))) { flush(); out.push({ t: "del", kids: parseInline(m[1]) }); i += m[0].length; continue; }
    text += c;
    i++;
  }
  flush();
  return out;
}

// ---- blocks ----
const RE = {
  fence: /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)/,
  heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^\s{0,3}([-*_])(\s*\1){2,}\s*$/,
  quote: /^\s{0,3}>\s?(.*)$/,
  item: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

export function parseMarkdown(src) {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  return parseBlocks(lines);
}
function parseBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = RE.fence.exec(line))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
      i++;
      blocks.push({ t: "pre", lang: m[2] || "", v: body.join("\n") });
      continue;
    }
    if ((m = RE.heading.exec(line))) { blocks.push({ t: "h", level: m[1].length, kids: parseInline(m[2]) }); i++; continue; }
    if (RE.hr.test(line)) { blocks.push({ t: "hr" }); i++; continue; }
    if (RE.quote.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() && (m = RE.quote.exec(lines[i]))) { inner.push(m[1]); i++; }
      blocks.push({ t: "quote", kids: parseBlocks(inner) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(cells(lines[i++]));
      blocks.push({ t: "table", head: head.map(parseInline), rows: rows.map((r) => head.map((_, k) => parseInline(r[k] ?? ""))) });
      continue;
    }
    if ((m = RE.item.exec(line))) {
      const indent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const im = RE.item.exec(lines[i]);
        if (im && im[1].length <= indent + 1 && /\d/.test(im[2]) === ordered) {
          const body = [im[3]];
          i++;
          // continuation lines and nested lists (indented further)
          while (i < lines.length && lines[i].trim() && !(RE.item.exec(lines[i]) && RE.item.exec(lines[i])[1].length <= indent + 1) && (/^\s{2,}/.test(lines[i]) || !RE.heading.test(lines[i]) && !RE.fence.test(lines[i]) && !RE.quote.test(lines[i]))) body.push(lines[i++].replace(/^\s{2,4}/, ""));
          let task = null;
          const tm = /^\[([ xX])\]\s+/.exec(body[0]);
          if (tm) { task = tm[1] !== " "; body[0] = body[0].slice(tm[0].length); }
          const nestedAt = body.findIndex((b, k) => k > 0 && RE.item.test(b));
          const head = nestedAt > 0 ? body.slice(0, nestedAt) : body;
          const kids = [{ t: "p", kids: inlineLines(head) }];
          if (nestedAt > 0) kids.push(...parseBlocks(body.slice(nestedAt)));
          items.push({ task, kids });
          continue;
        }
        if (!lines[i].trim() && i + 1 < lines.length && RE.item.exec(lines[i + 1]) && RE.item.exec(lines[i + 1])[1].length <= indent + 1) { i++; continue; }
        break;
      }
      blocks.push({ t: ordered ? "ol" : "ul", items });
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !RE.fence.test(lines[i]) && !RE.heading.test(lines[i]) && !RE.hr.test(lines[i]) && !RE.quote.test(lines[i]) && !RE.item.test(lines[i]) && !(lines[i].includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]))) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    blocks.push({ t: "p", kids: inlineLines(para) });
  }
  return blocks;
}
/** Soft line breaks are kept as line breaks (CJK text must not gain spaces). */
function inlineLines(ls) {
  const out = [];
  ls.forEach((l, k) => { if (k) out.push({ t: "br" }); out.push(...parseInline(l.replace(/\s+$/, ""))); });
  return out;
}

// ---- DOM (createElement/textContent only) ----
export function renderMarkdown(src, doc = document) {
  const frag = doc.createDocumentFragment();
  for (const b of parseMarkdown(src)) frag.append(block(b, doc));
  return frag;
}
function el(doc, tag, cls, text) { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function block(b, doc) {
  switch (b.t) {
    case "h": { const n = el(doc, "h" + Math.min(6, b.level + 1)); inline(n, b.kids, doc); return n; } // the doc title is the page's h1
    case "p": { const n = el(doc, "p"); inline(n, b.kids, doc); return n; }
    case "pre": { const n = el(doc, "pre"); n.append(el(doc, "code", "", b.v)); return n; }
    case "hr": return el(doc, "hr");
    case "quote": { const n = el(doc, "blockquote"); b.kids.forEach((k) => n.append(block(k, doc))); return n; }
    case "ul": case "ol": {
      const n = el(doc, b.t);
      for (const it of b.items) {
        const li = el(doc, "li", it.task === null ? "" : "task");
        if (it.task !== null) li.append(el(doc, "span", "box", it.task ? "☑ " : "☐ "));
        it.kids.forEach((k) => { if (k.t === "p" && it.kids.length >= 1) inline(li, k.kids, doc); else li.append(block(k, doc)); });
        n.append(li);
      }
      return n;
    }
    case "table": {
      const wrap = el(doc, "div", "tablewrap");
      const t = el(doc, "table");
      const tr = el(doc, "tr");
      b.head.forEach((c) => { const th = el(doc, "th"); inline(th, c, doc); tr.append(th); });
      const thead = el(doc, "thead"); thead.append(tr); t.append(thead);
      const tb = el(doc, "tbody");
      for (const r of b.rows) { const row = el(doc, "tr"); r.forEach((c) => { const td = el(doc, "td"); inline(td, c, doc); row.append(td); }); tb.append(row); }
      t.append(tb); wrap.append(t);
      return wrap;
    }
  }
  return el(doc, "p", "", "");
}
function inline(parent, kids, doc) {
  for (const k of kids) {
    if (k.t === "text") parent.append(doc.createTextNode(k.v));
    else if (k.t === "br") parent.append(el(doc, "br"));
    else if (k.t === "code") parent.append(el(doc, "code", "", k.v));
    else if (k.t === "strong" || k.t === "em" || k.t === "del") { const n = el(doc, k.t === "del" ? "s" : k.t); inline(n, k.kids, doc); parent.append(n); }
    else if (k.t === "img") parent.append(el(doc, "span", "img-off", `［图片未加载${k.alt ? "：" + k.alt : ""}］`));
    else if (k.t === "link") {
      const ok = safeHref(k.href);
      if (!ok) { const n = el(doc, "span", "link-off"); inline(n, k.kids, doc); n.title = "这个链接不安全，已停用"; parent.append(n); continue; }
      const a = el(doc, "a");
      a.href = ok.href; a.target = "_blank"; a.rel = "noopener noreferrer";
      inline(a, k.kids, doc);
      parent.append(a, el(doc, "span", "host", ` (${ok.label})`));
    }
  }
}
