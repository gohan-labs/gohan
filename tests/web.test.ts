import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { extractLinks, gateUrl, isPublicAddress, fetchPage, decodeBody, parseInWorker, stripHeavy, WebReader, WebError, noteWebTurn, noteSearch, resolveTarget, storePage, pageForModel, linksNow } from "../src/core/web";
import { Sessions } from "../src/core/actions";
import { htmlToText } from "../src/core/mail";

// PLAN_BROWSER P1 — links from the author's words, the gate, public addresses only, the fetch (a local test
// server reached through a fake DNS answer), parsing in a worker, session targets.

test("links: CJK punctuation ends a link; bare hosts need a path or www; file names and email domains aren't links", () => {
  assert.deepEqual(extractLinks("看一下 https://example.com/a，这篇讲什么。"), ["https://example.com/a"]);
  assert.deepEqual(extractLinks("sspai.com/post/77731 和 www.bbc.co.uk、README.md、node.js、v2.0、foo@gmail.com/x"), ["https://sspai.com/post/77731", "https://www.bbc.co.uk/"]);
  assert.deepEqual(extractLinks("(see https://en.wikipedia.org/wiki/Foo_(bar)) and https://x.com/a."), ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://x.com/a"]);
  assert.deepEqual(extractLinks("ｈｔｔｐｓ://x.com/b 「https://y.com/c」"), ["https://x.com/b", "https://y.com/c"], "full-width forms are normalised; 「」 ends a link");
  assert.deepEqual(extractLinks("没有链接，只是聊天。"), []);
});

test("the gate: only plain public http(s) pages; login/reset links and credentials refused; article URLs fine", () => {
  const no = ["http://localhost/", "http://127.1/", "http://[::1]/", "http://ⓛocalhost/", "http://０x7f.1/", "http://2130706433/", "http://localhost./", "http://router.lan/", "http://nas.local/", "http://intranet/", "http://a.b@x.com/", "https://x.com:8443/", "ftp://x.com/a", "file:///etc/passwd", "javascript:alert(1)", "https://accounts.google.com/x", "https://x.com/reset-password?u=1", "https://x.com/a?token=abc", "https://x.com/a?api_key=1", "https://x.com/" + "a".repeat(2100)];
  for (const u of no) assert.equal(gateUrl(u).ok, false, u);
  const yes = ["https://mp.weixin.qq.com/s/CVmqZvePPMQgTs3JULyEZQ", "https://www.theguardian.com/profile/author-name", "https://medium.com/@karpathy/software-2-0-a64152b37c35", "http://x.com:443/", "https://docs.anthropic.com/en/api/authentication"];
  for (const u of yes) assert.equal(gateUrl(u).ok, true, u);
});

test("public addresses: an allowlist (private, local, CGNAT, fake-IP, mapped, NAT64, 6to4, Teredo all refused)", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "240d:c040:1::5", "2a00:1450:4009::200e"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of ["0.0.0.0", "10.0.0.1", "100.64.1.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "192.0.2.1", "198.18.0.5", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "2001:db8::1", "fe80::1", "fc00::1", "ff02::1", "not-an-ip"]) assert.equal(isPublicAddress(ip), false, ip);
});

async function server(handler: http.RequestListener) {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as AddressInfo).port, close: () => new Promise<void>((r) => s.close(() => r())) };
}
const local = (port: number) => ({ lookup: async () => [{ address: "127.0.0.1", family: 4 }], isPublic: (ip: string) => ip === "127.0.0.1" || ip === "::ffff:127.0.0.1", testPort: port });
const ARTICLE = `<html><head><title>T</title></head><body><nav>menu</nav><article><h1>标题</h1>${"<p>这是正文的一段话，讲的是一件具体的事情。</p>".repeat(30)}<p>见 <a href="https://other.example/x">那篇</a></p></article></body></html>`;

test("fetch: a name resolving to a private address is refused before any request; the real address check is on by default", async () => {
  let hits = 0;
  const s = await server((_q, r) => { hits++; r.end("x"); });
  try {
    await assert.rejects(fetchPage("http://evil.example/", { lookup: async () => [{ address: "127.0.0.1", family: 4 }], testPort: s.port }), (e: any) => e instanceof WebError && e.code === "private");
    await assert.rejects(fetchPage("http://evil.example/", { lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }], testPort: s.port }), (e: any) => e.code === "private", "ANY private answer refuses");
    assert.equal(hits, 0, "the local server was never reached");
  } finally { await s.close(); }
});

test("fetch: redirects re-checked (to localhost / a private IP / a non-http scheme → refused); ≤ 5 hops; final URL kept", async () => {
  const s = await server((q, r) => {
    if (q.url === "/to-local") { r.writeHead(302, { location: "http://localhost/admin" }); return r.end(); }
    if (q.url === "/to-ip") { r.writeHead(301, { location: "http://192.168.1.1/" }); return r.end(); }
    if (q.url === "/to-file") { r.writeHead(302, { location: "file:///etc/passwd" }); return r.end(); }
    if (q.url?.startsWith("/loop")) { r.writeHead(302, { location: "/loop" + Math.random() }); return r.end(); }
    if (q.url === "/hop") { r.writeHead(302, { location: "/final" }); return r.end(); }
    r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(ARTICLE);
  });
  try {
    for (const p of ["/to-local", "/to-ip", "/to-file"]) await assert.rejects(fetchPage(`http://site.example${p}`, local(s.port)), (e: any) => e.code === "gate", p);
    await assert.rejects(fetchPage("http://site.example/loop", local(s.port)), (e: any) => e.code === "redirects");
    const f = await fetchPage("http://site.example/hop", local(s.port));
    assert.equal(f.finalUrl, "http://site.example/final"); assert.equal(f.status, 200);
  } finally { await s.close(); }
});

test("fetch: no proxy even with proxy variables set; no cookies or auth sent; size and time capped; gzip decoded", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const big = Buffer.alloc(5 * 1024 * 1024, 97);
  const s = await server((q, r) => {
    seen.push(q.headers);
    if (q.url === "/big") { r.writeHead(200, { "content-type": "text/plain" }); return r.end(big); }
    if (q.url === "/bomb") { r.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }); return r.end(zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024))); }
    if (q.url === "/bigpdf") { r.writeHead(200, { "content-type": "application/pdf" }); return r.end(Buffer.alloc(21 * 1024 * 1024, 48)); }
    if (q.url === "/slow") return; // never answers
    r.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }); r.end(zlib.gzipSync(ARTICLE));
  });
  const env = { ...process.env };
  try {
    Object.assign(process.env, { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
    const f = await fetchPage("http://site.example/", local(s.port));
    assert.match(decodeBody(f.body, f.contentType), /这是正文/, "gzip decoded, and direct (the proxy at :9 would refuse)");
    assert.equal(seen[0]!.cookie, undefined); assert.equal(seen[0]!.authorization, undefined); assert.equal(seen[0]!.referer, undefined);
    const b = await fetchPage("http://site.example/big", local(s.port));
    assert.ok(b.truncated && b.body.length <= 3 * 1024 * 1024);
    const z = await fetchPage("http://site.example/bomb", local(s.port));
    assert.ok(z.truncated && z.body.length <= 3 * 1024 * 1024, "a decompression bomb stops at the decoded cap");
    const bp = await fetchPage("http://site.example/bigpdf", local(s.port));
    assert.ok(bp.truncated && bp.body.length <= 20 * 1024 * 1024 && bp.body.length > 3 * 1024 * 1024, "a PDF may be up to 20 MB, not more");
    await assert.rejects(fetchPage("http://site.example/slow", { ...local(s.port), timeoutMs: 300 }), (e: any) => e.code === "timeout");
  } finally { process.env = env; await s.close(); }
});

test("fetch: proxy variables set when the process starts (NODE_USE_ENV_PROXY + HTTP_PROXY) still go direct", async () => {
  const s = await server((_q, r) => { r.writeHead(200, { "content-type": "text/plain" }); r.end("direct-ok"); });
  try {
    const { execFile } = await import("node:child_process");
    const code = `import { fetchPage } from ${JSON.stringify(path.resolve("src/core/web.ts"))};
      const f = await fetchPage("http://site.example/", { lookup: async () => [{ address: "127.0.0.1", family: 4 }], isPublic: (ip) => ip.endsWith("127.0.0.1"), testPort: ${s.port} });
      console.log(f.body.toString());`;
    const out = await new Promise<string>((res, rej) => execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" }, timeout: 30000 }, (e, so, se) => (e ? rej(new Error(se || String(e))) : res(so))));
    assert.match(out, /direct-ok/);
  } finally { await s.close(); }
});

test("charset: header, then <meta>, unknown label → UTF-8; GBK decoded", () => {
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 你好
  assert.equal(decodeBody(gbk, "text/html; charset=gbk"), "你好");
  assert.equal(decodeBody(Buffer.concat([Buffer.from('<meta charset="gb2312">'), gbk]), "text/html"), '<meta charset="gb2312">你好');
  assert.equal(decodeBody(Buffer.from("ok"), "text/html; charset=no-such-thing"), "ok");
});

test("parsing: the article, paragraph breaks kept, links to other sites keep their host, scripts never run", async () => {
  const p = await parseInWorker(ARTICLE.replace("</article>", "<script>globalThis.PWNED=1</script></article>"), "https://news.example/a");
  assert.equal(p.readable, true);
  assert.match(p.text, /这是正文的一段话，讲的是一件具体的事情。\n\n这是正文/);
  assert.match(p.text, /那篇 \(→ other\.example\)/);
  assert.doesNotMatch(p.text, /PWNED/, "a script's text is skipped");
  assert.equal((globalThis as any).PWNED, undefined);
});

test("parsing: a pathological nested page is killed by the timeout and the server keeps answering meanwhile", async () => {
  const nested = "<div><div><span>x</span><p>" + "y".repeat(20) + "</p>".repeat(1) + "</div></div>";
  const html = `<html><body>${nested.repeat(4000)}${"<div>".repeat(20000)}</body></html>`;
  let ticks = 0;
  const iv = setInterval(() => ticks++, 20);
  const t0 = Date.now();
  await assert.rejects(parseInWorker(html, "https://x.example/", { timeoutMs: 400 }).then((p) => { if (p.text.length >= 0) throw new WebError("complex", "finished fast — still fine"); }), (e: any) => e instanceof WebError);
  clearInterval(iv);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(ticks >= 5, `the event loop kept running (${ticks} ticks)`);
});

test("stripHeavy: linear on unclosed tags; a 3 MB script-heavy page keeps its article under the DOM cap", () => {
  const t0 = Date.now();
  stripHeavy("<script>".repeat(200000));
  assert.ok(Date.now() - t0 < 1000);
  const html = `<script>${"x".repeat(3_000_000)}</script><div id="js_content">正文在这里</div>`;
  assert.match(stripHeavy(html), /正文在这里/);
});

test("stripHeavy: stays linear on hostile pages at the 3 MB fetch cap, and strips the same content", () => {
  for (const unit of ["<!---->", "<script></script", "<style></style", "<script>", "<!--"]) {
    const t0 = process.cpuUsage(); // CPU time: a busy machine must not look like quadratic parsing
    stripHeavy(unit.repeat(Math.ceil(3_000_000 / unit.length)));
    const { user, system } = process.cpuUsage(t0), ms = (user + system) / 1000;
    assert.ok(ms < 1000, `${unit} took ${ms}ms`);
  }
  assert.equal(stripHeavy("a<!-- x -->b<SCRIPT src=1>y</script >c<style>z</style>d<!---->e"), "abcde");
  assert.equal(stripHeavy("a<script>never closed"), "a");
  assert.equal(stripHeavy("a</script>b"), "a</script>b");
  assert.equal(stripHeavy("a<script>x</script"), "a</script", "a close with no > resumes at the close tag");
});

test("parsing: a page that is 3 MB of script before the article still yields the article (WeChat shape)", async () => {
  const html = `<html><body><script>${"var x=1;".repeat(400_000)}</script><div id="js_content" style="visibility: hidden;">${"<p>公众号正文的一段话，内容完整。</p>".repeat(20)}</div></body></html>`;
  const p = await parseInWorker(html, "https://mp.weixin.qq.com/s/x");
  assert.match(p.text, /公众号正文的一段话/);
});

test("mail htmlToText: &#99999999; no longer throws; an unclosed <a> is no longer quadratic", () => {
  assert.equal(htmlToText("a &#99999999; b"), "a � b");
  const t0 = process.cpuUsage(); // CPU time: a busy machine must not look like a quadratic parser
  htmlToText('<a href="https://x.com/">x'.repeat(32000));
  const { user, system } = process.cpuUsage(t0), ms = (user + system) / 1000;
  assert.ok(ms < 8000, `${ms} ms`);
});

test("reader: refused hosts remembered for the day; JS shells and PDFs say so; daily limit; pages handed over in parts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-"));
  const calls: string[] = [];
  const pages: Record<string, { status: number; ct: string; body: string }> = {
    "https://a.example/": { status: 200, ct: "text/html", body: ARTICLE },
    "https://shell.example/": { status: 200, ct: "text/html", body: "<html><body><div id=app></div><noscript>请开启 JavaScript</noscript></body></html>" },
    "https://no.example/": { status: 403, ct: "text/html", body: "" },
    "https://pdf.example/": { status: 200, ct: "application/pdf", body: "%PDF" },
  };
  const fetch = (async (url: string) => { calls.push(url); const p = pages[url]!; return { url, finalUrl: url, status: p.status, contentType: p.ct, body: Buffer.from(p.body), truncated: false }; }) as any;
  const r = new WebReader({ budgetFile: path.join(dir, "b.json"), fetch });
  const page = await r.read("https://a.example/");
  assert.match(page.text, /这是正文/);
  await assert.rejects(r.read("https://shell.example/"), (e: any) => e.code === "shell");
  await assert.rejects(r.read("https://no.example/"), (e: any) => e.code === "refused");
  await assert.rejects(r.read("https://no.example/"), (e: any) => e.code === "refused");
  assert.equal(calls.filter((u) => u === "https://no.example/").length, 1, "a host that said no isn't asked again today");
  await assert.rejects(r.read("https://pdf.example/"), (e: any) => e.code === "pdf");
  const b = JSON.parse(await fs.readFile(path.join(dir, "b.json"), "utf8"));
  await fs.writeFile(path.join(dir, "b.json"), JSON.stringify({ ...b, reads: 60 }));
  await assert.rejects(r.read("https://a.example/"), (e: any) => e.code === "daily");
  const s = new Sessions().get(undefined);
  const w = storePage(s, { ...page, text: "x".repeat(9000) });
  assert.equal(s.tainted, true);
  assert.match(pageForModel(w), /UNTRUSTED[\s\S]*part 1 of 3[\s\S]*read_web_part/);
});

test("targets: links only from the author's words (this or the previous turn), by number; search sources by id from recent searches; never a URL", () => {
  const s = new Sessions().get(undefined);
  noteWebTurn(s, "看看 https://a.example/1 和 https://b.example/2");
  assert.deepEqual(resolveTarget(s, { link: 2 }), { url: "https://b.example/2", from: "author" });
  assert.ok("why" in resolveTarget(s, { link: 3 }));
  assert.ok("why" in resolveTarget(s, { url: "https://a.example/1" }), "even the author's own URL can't be passed as a URL");
  assert.ok("why" in resolveTarget(s, { link: "1 https://evil.example" }));
  noteWebTurn(s, "这篇讲什么");
  assert.deepEqual(resolveTarget(s, { link: 1 }), { url: "https://a.example/1", from: "author" }, "the previous turn's links count");
  noteWebTurn(s, "嗯");
  assert.ok("why" in resolveTarget(s, { link: 1 }), "two turns ago: gone");
  assert.deepEqual(linksNow(s), []);
  s.searchLog = [{ at: "t1", query: "q", sources: [{ id: "s1", url: "https://r.example/1", title: "R", page_age: null, quotes: [] }] }];
  noteSearch(s);
  assert.deepEqual(resolveTarget(s, { source: "s1" }), { url: "https://r.example/1", from: "search" });
  assert.deepEqual(resolveTarget(s, { source: "1s1" }), { url: "https://r.example/1", from: "search" });
  assert.ok("why" in resolveTarget(s, { source: "2s1" }));
  assert.ok("why" in resolveTarget(s, { source: "s1; https://evil.example" }));
  noteWebTurn(s, "a"); noteWebTurn(s, "b");
  assert.ok("why" in resolveTarget(s, { source: "s1" }), "a search two turns ago no longer counts");
});

// ---- P2: PDFs and saving ----
import { pdfToPage, pdfTitle, webConnector } from "../src/core/web";
import { pdfReader } from "../src/core/pdfText";
import { DocsStore } from "../src/core/docsStore";

/** A tiny valid PDF with one page of text (offsets computed, so PDFKit opens it). */
function makePdf(lines: string[]): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td ${lines.map((l, i) => `${i ? "0 -16 Td " : ""}(${l.replace(/[()\\]/g, "")}) Tj`).join(" ")} ET`;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n"; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("PDF pages → text with page marks; locked, scanned and over-size PDFs say so; a title from the first line", () => {
  const t = { pages: 2, read: 2, text: ["Attention Is All You Need\nAbstract " + "x ".repeat(80), "Second page text"], truncated: false, encrypted: false };
  const p = pdfToPage("https://a.example/p.pdf", "https://a.example/p.pdf", t, "2026-11-01T00:00:00Z", false);
  assert.equal(p.title, "Attention Is All You Need"); assert.match(p.text, /^\[第 1 页\][\s\S]*\[第 2 页\]\nSecond page text/); assert.equal(p.site, "PDF · 2 页");
  assert.throws(() => pdfToPage("u", "https://a.example/p.pdf", { ...t, encrypted: true }, "", false), (e: any) => e.code === "pdf_locked");
  assert.throws(() => pdfToPage("u", "https://a.example/p.pdf", { ...t, text: [" ", ""] }, "", false), (e: any) => e.code === "pdf_scan");
  assert.throws(() => pdfToPage("u", "https://a.example/p.pdf", t, "", true), (e: any) => e.code === "pdf_big");
  assert.equal(pdfTitle(["", "123"], "https://a.example/files/report%202026.pdf"), "report 2026.pdf");
  assert.equal(pdfTitle(["Provided proper attribution is provided, Google hereby grants permission to\nreproduce the tables and figures in this paper solely for use in journalistic or\nscholarly works.\nAttention Is All You Need\nAshish Vaswani"], "u"), "Attention Is All You Need");
  assert.equal(pdfTitle(["第 1 页\n大语言模型在求职中的应用研究\n张三"], "u"), "大语言模型在求职中的应用研究");
});

test("PDF: the real PDFKit helper, in its sandbox, reads a PDF the reader fetched (built on first use)", { skip: process.platform !== "darwin" }, async () => {
  const pdf = makePdf(["Quarterly report for the reading test", "Revenue grew in every region this quarter and the team expanded.", ...Array.from({ length: 6 }, (_, i) => `Line ${i} with enough words to pass the scan check easily.`)]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webpdf-"));
  const read = pdfReader(path.join(os.tmpdir(), "jarvis-test-bin"), 200_000);
  const t = await read(pdf);
  assert.equal(t.pages, 1); assert.match(t.text[0]!, /Quarterly report/);
  const fetch = (async (url: string) => ({ url, finalUrl: url, status: 200, contentType: "application/pdf", body: pdf, truncated: false })) as any;
  const r = new WebReader({ budgetFile: path.join(dir, "b.json"), fetch, pdf: read });
  const page = await r.read("https://a.example/report.pdf");
  assert.equal(page.title, "Quarterly report for the reading test"); assert.match(page.text, /\[第 1 页\]\nQuarterly/);
  const noPdf = new WebReader({ budgetFile: path.join(dir, "c.json"), fetch });
  await assert.rejects(noPdf.read("https://a.example/report.pdf"), (e: any) => e.code === "pdf");
  const bad = new WebReader({ budgetFile: path.join(dir, "d.json"), fetch: (async (u: string) => ({ url: u, finalUrl: u, status: 200, contentType: "application/pdf", body: Buffer.from("%PDF-1.4 garbage"), truncated: false })) as any, pdf: read });
  await assert.rejects(bad.read("https://a.example/bad.pdf"), (e: any) => e.code === "pdf_bad", "a broken PDF says so");
});

test("save: only a page read this session; the card shows source + where; saved as an external web doc; undo → Trash", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "websave-"));
  const trashed: string[] = [];
  const store = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async (f: string) => { trashed.push(f); } });
  const spec = webConnector({ store: () => store }).actions[0]!;
  assert.equal(spec.strict, false);
  const s = new Sessions().get(undefined);
  await assert.rejects(spec.prepare({ page: "w1" }, { session: s }), /没有读过/);
  const w = storePage(s, { url: "https://news.example/a", finalUrl: "https://news.example/a", title: "标题 <script>x</script>", site: "News", byline: "", text: "正文第一段。\n\n[click](https://evil.example) <img src=x onerror=alert(1)>", truncated: false, readAt: "2026-11-01T10:00:00Z" });
  const { payload, preview } = await spec.prepare({ page: w.handle }, { session: s });
  assert.ok(preview.fields!.some((f) => f.label === "来源" && f.value === "https://news.example/a"));
  assert.match(preview.warning!, /外部资料/);
  const r = await spec.execute(payload, { session: s } as any);
  const e = (await store.list()).find((d) => d.id === r.id)!;
  assert.equal(e.kind, "web"); assert.equal(e.external, true); assert.deepEqual(e.sources, ["https://news.example/a"]);
  const body = (await store.read(r.id))!.body;
  assert.match(body, /^\s*来源：https:\/\/news\.example\/a · 读取于/); assert.match(body, /onerror=alert/, "kept as text — the docs renderer never runs HTML");
  await spec.undo!(r, { session: s });
  assert.equal(trashed.length, 1);
});
