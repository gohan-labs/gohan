import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ClipInbox, ClipPairing, CLIP_MAX, CLIPS_PER_HOUR, PAIR_FAILS_PER_HOUR, clipSource, clipText, corsHeaders, privatePage, readCapped, validClip } from "../src/core/clips";
import { extensionId } from "../src/core/chromeClipInstall";
import { checkRequest } from "../src/server/guard";

// PLAN_BROWSER P4 — the Chrome extension's server side: pairing, the capped body, clips in memory.
const EXT = "chrome-extension://" + "a".repeat(32);
const OTHER = "chrome-extension://" + "b".repeat(32);

test("pairing: a 6-digit code, single use, 5 minutes, 5 tries per code and 20 per hour; only the token's hash is kept", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clip-"));
  let now = 1_000_000;
  const p = new ClipPairing(path.join(dir, "clip.json"), () => null, () => now);
  assert.equal(await p.originAllowed(EXT, true), false, "no code open → nobody may pair");
  const { code } = p.start();
  assert.match(code, /^\d{6}$/);
  assert.equal(await p.originAllowed(EXT, true), true);
  assert.equal(await p.originAllowed("https://evil.example", true), false, "a web page's origin is never allowed");
  assert.equal(await p.originAllowed(undefined, true), false);
  for (let i = 0; i < 4; i++) assert.equal(((await p.pair("000000" === code ? "111111" : "000000", EXT)) as any).status, 403);
  const r5 = await p.pair(code === "999999" ? "999998" : "999999", EXT);
  assert.match((r5 as any).error, /作废/, "the 5th wrong try voids the code");
  assert.equal(((await p.pair(code, EXT)) as any).status, 410, "even the right code is dead now");
  const c2 = p.start().code;
  const ok = await p.pair(c2, EXT);
  assert.ok("token" in ok && /^[a-f0-9]{64}$/.test(ok.token));
  assert.equal(((await p.pair(c2, EXT)) as any).status, 410, "single use");
  const file = await fs.readFile(path.join(dir, "clip.json"), "utf8");
  assert.ok(!file.includes((ok as any).token) && file.includes("tokenHash"), "only the hash is on disk");
  assert.equal(await p.check((ok as any).token, EXT), true);
  assert.equal(await p.check((ok as any).token, OTHER), false, "another extension with a stolen token is refused");
  assert.equal(await p.check("f".repeat(64), EXT), false);
  assert.equal(await p.originAllowed(EXT, false), true); assert.equal(await p.originAllowed(OTHER, false), false);
  const c3 = p.start().code; now += 5 * 60_000 + 1;
  assert.equal(((await p.pair(c3, EXT)) as any).status, 410, "expired after 5 minutes");
  await p.disconnect();
  assert.equal(await p.check((ok as any).token, EXT), false, "disconnect forgets the token");
});

test("pairing: 20 failures an hour across codes, then nothing until the hour passes; the installed id is pinned", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clip-"));
  let now = 5_000_000;
  const p = new ClipPairing(path.join(dir, "clip.json"), () => null, () => now);
  for (let i = 0; i < PAIR_FAILS_PER_HOUR; i++) { const c = p.start().code; await p.pair(c === "123456" ? "654321" : "123456", EXT); }
  const c = p.start().code;
  assert.equal(((await p.pair(c, EXT)) as any).status, 429);
  now += 3_600_001;
  assert.ok("token" in (await p.pair(p.start().code, EXT)));
  const pinned = new ClipPairing(path.join(dir, "c2.json"), () => EXT, () => now);
  pinned.start();
  assert.equal(await pinned.originAllowed(OTHER, true), false, "when the extension was installed by us, only its id may pair");
  assert.equal(await pinned.originAllowed(EXT, true), true);
});

test("CORS: exactly the origin, POST, two headers, never credentials or *", () => {
  const h = corsHeaders(EXT);
  assert.equal(h["access-control-allow-origin"], EXT);
  assert.equal(h["access-control-allow-credentials"], undefined);
  assert.equal(h["access-control-allow-methods"], "POST");
});

test("the guard: only the two exact clip paths skip the cookie; other /api/* still need it; cross-site fetches refused", () => {
  const cfg = { port: 4321, token: "t".repeat(48) };
  const base = { method: "POST", host: "127.0.0.1:4321", contentType: "application/json" };
  assert.equal(checkRequest({ ...base, path: "/api/clip", origin: EXT }, cfg).ok, true);
  assert.equal(checkRequest({ ...base, path: "/api/clip/pair", origin: EXT }, cfg).ok, true);
  for (const p of ["/api/clip/", "/api/clips/read", "/api/clip/pair/x", "/api/clipx", "/api/assistant/turn", "/api/clips/list"]) assert.equal(checkRequest({ ...base, path: p, origin: EXT }, cfg).ok, false, p);
  assert.equal(checkRequest({ ...base, path: "/api/clip", host: "evil.example:4321", origin: EXT }, cfg).ok, false, "Host still checked (DNS rebinding)");
  const cookie = `sp_session=${cfg.token}`;
  assert.equal(checkRequest({ method: "GET", path: "/api/docs/list", host: "localhost:4321", cookie, fetchSite: "cross-site" }, cfg).ok, false, "another site / extension riding on the cookie");
  assert.equal(checkRequest({ method: "GET", path: "/api/docs/list", host: "localhost:4321", cookie, fetchSite: "same-origin" }, cfg).ok, true);
  assert.equal(checkRequest({ method: "GET", path: "/api/docs/list", host: "localhost:4321", cookie }, cfg).ok, true, "no Sec-Fetch-Site header (non-browser) → the cookie decides");
});

test("the body cap: a declared length over the cap is refused before reading; a streamed body past the cap destroys the request", async () => {
  const big = new PassThrough() as any; big.headers = { "content-length": String(10 * 1024 * 1024) };
  await assert.rejects(readCapped(big, 1024), (e: any) => e.status === 413);
  const s = new PassThrough() as any; s.headers = {};
  const p = readCapped(s, 1000);
  s.write(Buffer.alloc(600)); s.write(Buffer.alloc(600));
  await assert.rejects(p, (e: any) => e.status === 413);
  assert.equal(s.destroyed, true);
  const ok = new PassThrough() as any; ok.headers = {};
  const q = readCapped(ok, 1000); ok.end(Buffer.from('{"a":1}'));
  assert.equal((await q).toString(), '{"a":1}');
});

test("clips: valid input only (http(s), not the assistant itself); private pages spotted; logs keep origin + path only", () => {
  assert.ok("error" in validClip({ action: "read", url: "http://127.0.0.1:4321/" }));
  assert.ok("error" in validClip({ action: "read", url: "file:///etc/passwd" }));
  assert.ok("error" in validClip({ action: "delete", url: "https://x.example/" }));
  const v = validClip({ action: "save", url: "https://www.zhihu.com/question/1", title: "  A \n title ", html: "<p>x</p>", text: "x", selection: "" });
  assert.ok(!("error" in v) && v.title === "A title");
  for (const u of ["https://mail.google.com/mail/u/0/#inbox/abc", "https://www.linkedin.com/messaging/thread/1", "https://accounts.example.com/x", "https://www.xiaohongshu.com/user/profile/settings"]) assert.equal(privatePage(u), true, u);
  for (const u of ["https://www.zhihu.com/question/1", "https://www.xiaohongshu.com/explore/abc"]) assert.equal(privatePage(u), false, u);
  assert.equal(clipSource("https://mail.google.com/mail/u/0/?code=SECRET#inbox/abc"), "https://mail.google.com/mail/u/0/");
});

test("clip text: the article when Readability finds one, else what the author saw; a short caption is fine (no 'shell' refusal); selection on request", async () => {
  const article = `<html><body><article>${"<p>这是一篇完整的文章，有很多段落，讲的是同一件事情的不同方面。</p>".repeat(20)}</article></body></html>`;
  const a = await clipText({ action: "read", url: "https://zhuanlan.zhihu.com/p/1", title: "知乎文章", html: article, text: "导航 登录 这是一篇完整的文章…", selection: "", onlySelection: false });
  assert.match(a.text, /^这是一篇完整的文章/);
  const note = await clipText({ action: "read", url: "https://www.xiaohongshu.com/explore/1", title: "周末去哪", html: "<div id=app><img src=a.jpg><span>周末去了趟海边</span></div>", text: "周末去了趟海边 🌊\n#旅行", selection: "", onlySelection: false });
  assert.equal(note.text, "周末去了趟海边 🌊\n#旅行", "a short note is what the author saw — kept");
  const sel = await clipText({ action: "read", url: "https://x.example/", title: "T", html: article, text: "all", selection: "只要这一句", onlySelection: true });
  assert.equal(sel.text, "只要这一句");
});

test("the clip inbox: in memory, ≤ 10, an hour, claimed once (other pages drop the card), discard, ⌘. clears; 30 an hour", () => {
  let now = 0;
  const box = new ClipInbox(() => now);
  const events: any[] = []; box.on("event", (e) => events.push(e));
  const mk = (n: number) => box.add({ action: "read", url: `https://x.example/${n}`, title: `t${n}`, site: "x", text: "secret page text", private: false, truncated: false });
  const first = mk(0);
  assert.equal(events.at(-1).type, "clip"); assert.equal(events.at(-1).text, undefined, "the event carries no page text");
  for (let i = 1; i <= CLIP_MAX; i++) mk(i);
  assert.equal(box.list().length, CLIP_MAX); assert.ok(!box.list().some((c) => c.id === first.id), "the oldest dropped");
  const id = box.list()[0]!.id;
  assert.ok(box.claim(id)); assert.equal(box.claim(id), null, "a second page can't claim it");
  assert.ok(events.some((e) => e.type === "gone" && e.id === id));
  assert.equal(box.discard(box.list()[0]!.id), true);
  now += 60 * 60_000 + 1;
  assert.equal(box.list().length, 0, "forgotten after an hour");
  mk(99); box.clear(); assert.equal(box.list().length, 0);
  const r = new ClipInbox(() => 0);
  for (let i = 0; i < CLIPS_PER_HOUR; i++) assert.equal(r.rateOk(), true);
  assert.equal(r.rateOk(), false);
});

test("extension id: 32 letters a–p from the public key (what Chrome derives from the manifest key)", () => {
  const id = extensionId(Buffer.from("any public key bytes"));
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(extensionId(Buffer.from("any public key bytes")), id, "stable");
});
