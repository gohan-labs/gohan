import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { doctorClient, NOT_GOHAN } from "../src/core/doctor";
import { checkRequest, NO_SESSION } from "../src/server/guard";

test("doctor uses only the loopback guarded server; repair never writes records directly", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-doctor-")); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const token = "a".repeat(48); await fs.writeFile(path.join(dir, ".session-token"), token);
  const calls: { url: string; init: RequestInit }[] = [];
  const client = await doctorClient({ dataDir: dir, port: 4321, fetch: (async (url: string, init: RequestInit) => {
    if (!(init.headers as any)?.cookie) return new Response(JSON.stringify({ error: NO_SESSION }), { status: 401 }); // 70 A7: the probe
    calls.push({ url, init }); return new Response(JSON.stringify(url.endsWith("/api/health") ? { ok: true, checks: [] } : init.method === "GET" ? { items: [{ key: "docs" }] } : { ok: true }), { status: 200 });
  }) as typeof fetch });
  assert.equal((await client.health()).ok, true); assert.equal((await client.repairs())[0]!.key, "docs"); await client.repair("docs");
  assert.deepEqual(calls.map((c) => c.init.method), ["GET", "GET", "POST"]);
  for (const call of calls) { assert.ok(call.url.startsWith("http://127.0.0.1:4321/api/")); assert.equal((call.init.headers as any).cookie, `sp_session=${token}`); assert.equal(call.init.redirect, "error"); }
  assert.equal(calls[2]!.init.body, '{"key":"docs"}');
  assert.deepEqual(await fs.readdir(dir), [".session-token"]);
});
test("doctor refuses invalid configuration or missing session without any network calls", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-doctor-")); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(doctorClient({ dataDir: dir, port: Number.NaN }), /PORT/);
  await assert.rejects(doctorClient({ dataDir: dir, port: 4321 }), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(dir), []);
});

// docs/gohan/70 A7: the doctor sends the session token only to Gohan. Proves: with Node's real fetch, against a server that
// answers like Gohan's guard (checkRequest, as index.ts uses it) the token goes out after one cookie-less probe; another
// program on the port never receives a cookie. Does not prove: anything about a program that imitates Gohan on purpose
// (same-user programs are out of scope, guard.ts).
async function serve(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { port: (srv.address() as AddressInfo).port, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
test("70 A7: the doctor checks that the port answers like Gohan before it sends the token", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-doctor-")); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const token = "b".repeat(48); await fs.writeFile(path.join(dir, ".session-token"), token);

  // another program on the port: answers everything with 200 — and records whatever cookie it gets
  for (const other of [
    (_q: http.IncomingMessage, res: http.ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true,"checks":[]}'); },
    (_q: http.IncomingMessage, res: http.ServerResponse) => { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"login required"}'); },
    (_q: http.IncomingMessage, res: http.ServerResponse) => { res.writeHead(401, { "content-type": "text/html" }); res.end("<h1>401</h1>"); },
  ]) {
    const cookies: (string | undefined)[] = [];
    const s = await serve((q, res) => { cookies.push(q.headers.cookie); other(q, res); });
    try {
      await assert.rejects(doctorClient({ dataDir: dir, port: s.port }), (e: Error) => e.message === NOT_GOHAN(s.port), "refused with the PORT hint");
      assert.ok(cookies.length >= 1, "it was asked once");
      assert.ok(cookies.every((c) => !c || !c.includes(token)), "the other program never received the token");
    } finally { await s.close(); }
  }

  // Gohan's guard, as index.ts uses it: the token goes out after the probe
  const seen: { path: string; cookie?: string }[] = [];
  const g = await serve((q, res) => {
    const url = new URL(q.url ?? "/", "http://x"), h = (k: string) => q.headers[k] as string | undefined;
    seen.push({ path: url.pathname, cookie: h("cookie") });
    const r = checkRequest({ method: q.method ?? "GET", path: url.pathname, host: h("host"), origin: h("origin"), contentType: h("content-type"), cookie: h("cookie"), fetchSite: h("sec-fetch-site") }, { port: g.port, token });
    res.writeHead(r.ok ? 200 : r.status, { "content-type": "application/json" });
    res.end(JSON.stringify(r.ok ? { ok: true, checks: [] } : { error: r.reason }));
  });
  try {
    const client = await doctorClient({ dataDir: dir, port: g.port });
    assert.equal((await client.health()).ok, true);
    assert.deepEqual(seen.map((x) => [x.path, !!x.cookie]), [["/api/health", false], ["/api/health", true]], "one probe without the cookie, then the real call");
  } finally { await g.close(); }
});
