import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { doctorClient } from "../src/core/doctor";

test("doctor uses only the loopback guarded server; repair never writes records directly", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-doctor-")); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const token = "a".repeat(48); await fs.writeFile(path.join(dir, ".session-token"), token);
  const calls: { url: string; init: RequestInit }[] = [];
  const client = await doctorClient({ dataDir: dir, port: 4321, fetch: (async (url: string, init: RequestInit) => {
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
