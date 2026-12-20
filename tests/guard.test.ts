import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkRequest, cookieValue, loadOrCreateToken, PendingPermits, SESSION_COOKIE } from "../src/server/guard";

const cfg = { port: 4321, token: "t".repeat(48) };
const good = { host: "localhost:4321", cookie: `${SESSION_COOKIE}=${cfg.token}` };

test("pages load on this machine; a foreign Host (DNS rebinding) is refused", () => {
  assert.deepEqual(checkRequest({ method: "GET", path: "/", host: "localhost:4321" }, cfg), { ok: true });
  assert.equal(checkRequest({ method: "GET", path: "/", host: "127.0.0.1:4321" }, cfg).ok, true);
  for (const host of ["evil.com", "evil.com:4321", "192.168.1.102:4321", "localhost:9999", undefined]) {
    const r = checkRequest({ method: "GET", path: "/api/wiki", host, cookie: good.cookie }, cfg);
    assert.equal(r.ok, false, String(host));
  }
});

test("the API needs the session cookie (other sites can't send a SameSite=Strict cookie)", () => {
  assert.equal(checkRequest({ method: "GET", path: "/api/wiki", host: good.host }, cfg).ok, false);
  assert.equal(checkRequest({ method: "GET", path: "/api/wiki", host: good.host, cookie: `${SESSION_COOKIE}=wrong` }, cfg).ok, false);
  assert.equal(checkRequest({ method: "GET", path: "/api/wiki", ...good }, cfg).ok, true);
});

test("writes: a cross-site Origin is refused even with the cookie", () => {
  const w = { method: "POST", path: "/api/assistant/permit", ...good, contentType: "application/json" };
  assert.equal(checkRequest({ ...w, origin: "http://localhost:4321" }, cfg).ok, true);
  assert.equal(checkRequest({ ...w, origin: "https://evil.com" }, cfg).ok, false);
  assert.equal(checkRequest({ ...w, origin: "http://localhost:9999" }, cfg).ok, false);
  assert.equal(checkRequest({ ...w, fetchSite: "cross-site" }, cfg).ok, false);
});

test("writes: text/plain 'simple' POSTs are refused (they skip the CORS preflight)", () => {
  const w = { method: "POST", path: "/api/sources/consent", ...good, origin: "http://localhost:4321" };
  assert.equal(checkRequest({ ...w, contentType: "text/plain" }, cfg).ok, false);
  assert.equal(checkRequest({ ...w }, cfg).ok, false);
  assert.equal(checkRequest({ ...w, contentType: "application/json; charset=utf-8" }, cfg).ok, true);
  // audio upload is the one non-JSON write
  assert.equal(checkRequest({ ...w, path: "/api/stt", contentType: "audio/webm;codecs=opus" }, cfg).ok, true);
  assert.equal(checkRequest({ ...w, path: "/api/stt", contentType: "application/json" }, cfg).ok, false);
});

test("cookieValue parses a real Cookie header", () => {
  assert.equal(cookieValue(`a=1; ${SESSION_COOKIE}=abc; b=2`, SESSION_COOKIE), "abc");
  assert.equal(cookieValue(undefined, SESSION_COOKIE), null);
});

test("the session token is random, persisted with 0600, and reused across restarts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "guard-"));
  const t1 = await loadOrCreateToken(dir);
  assert.match(t1, /^[a-f0-9]{48}$/);
  assert.equal(await loadOrCreateToken(dir), t1);
  assert.equal((await fs.stat(path.join(dir, ".session-token"))).mode & 0o777, 0o600);
});

test("a permission grant is accepted only for an id the server issued — once, before it expires", () => {
  const p = new PendingPermits<string>(1000);
  const id = p.issue("proj:/x", 0);
  assert.equal(p.redeem("forged", 0), null);
  assert.equal(p.redeem(id, 10), "proj:/x");
  assert.equal(p.redeem(id, 10), null, "replay refused");
  const late = p.issue("proj:/y", 0);
  assert.equal(p.redeem(late, 5000), null, "expired");
});

test("one app-wide policy on every HTML page: own scripts only, no framing by others, no remote images, nosniff", async () => {
  const { FRAME_HEADERS, CSP } = await import("../src/server/guard");
  assert.equal(FRAME_HEADERS["content-security-policy"], CSP);
  for (const d of ["default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "img-src 'self' data:", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) assert.ok(CSP.includes(d), d);
  assert.ok(!/cdn|jsdelivr|unpkg|\*/.test(CSP.split(";").find((x) => x.includes("script-src"))!), "no CDN or wildcard for scripts");
  assert.equal(FRAME_HEADERS["x-frame-options"], "SAMEORIGIN");
  assert.equal(FRAME_HEADERS["x-content-type-options"], "nosniff");
});

test("vendor route: a fixed allow-list of pinned files, nothing else", async () => {
  const { VENDOR, readVendor } = await import("../src/server/guard");
  const missingRoot = path.join(os.tmpdir(), "gohan-no-such-root-" + process.pid);
  assert.equal(await readVendor(Object.keys(VENDOR)[0]!, missingRoot), null, "a missing vendor file must not reject");
  assert.equal(await readVendor("/vendor/nope.js", missingRoot), null);
  assert.equal(await readVendor("__proto__", missingRoot), null);
  const { existsSync } = await import("node:fs");
  assert.equal(Object.keys(VENDOR).length, 6);
  for (const [route, v] of Object.entries(VENDOR)) {
    assert.match(route, /^\/vendor\/(ort|vad)\/[\w.-]+$/);
    assert.ok(!v.file.includes(".."));
    assert.ok(existsSync("node_modules/" + v.file), v.file);
  }
  assert.equal(VENDOR["/vendor/../package.json"], undefined);
});

test("direct reads honour the repo denylist; ordinary files still read", async () => {
  const { LocalPathSource } = await import("../src/core/localPathSource");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "excerpt-"));
  await fs.writeFile(path.join(dir, ".env"), "SECRET=1\n");
  await fs.writeFile(path.join(dir, "notes.md"), "ok\n");
  const source = new LocalPathSource(dir);
  assert.equal(await source.exists(".env"), false);
  await assert.rejects(source.readLines(".env", 1, 2), /refused/);
  assert.equal(await source.exists("notes.md"), true);
  assert.match(await source.readLines("notes.md", 1, 1), /ok/);
});
