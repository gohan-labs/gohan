import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StoreBroken } from "../src/core/jsonFile";
import { SearchBudget } from "../src/core/search";
import { ClipPairing } from "../src/core/clips";
import { readClipExt, installChromeClip } from "../src/core/chromeClipInstall";
import { CalendarRecords } from "../src/core/gcalActions";
import { readProjectConfigs } from "../src/core/agents";
import { DocsStore } from "../src/core/docsStore";
import { WebReader } from "../src/core/web";
import { TermService } from "../src/core/term";
import { readAccount } from "../src/core/google";
import { repairRemaining, repairCalendarIntents, revalidateManual } from "../src/core/repair";

async function temp(t: any) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-wp1b2-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  return d;
}
async function corrupt(d: string, rel: string, raw = "{broken") {
  const f = path.join(d, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, raw); return f;
}

test("search budget corruption blocks reservations across instances without resetting spending", async (t) => {
  const d = await temp(t), day = "2026-11-04";
  const f = await corrupt(d, `${day}.json`);
  for (let i = 0; i < 2; i++) await assert.rejects(new SearchBudget(d).reserve(day), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), "{broken");
});
test("clip pairing corruption blocks both auth and re-pairing, keeping the old bytes", async (t) => {
  const d = await temp(t), f = await corrupt(d, "pair.json");
  const p = new ClipPairing(f);
  await assert.rejects(p.check("x", "chrome-extension://" + "a".repeat(32)), StoreBroken);
  await assert.rejects(p.pair(p.start().code, "chrome-extension://" + "a".repeat(32)), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), "{broken");
});
test("corrupt extension identity refuses install instead of issuing a new identity", async (t) => {
  const d = await temp(t), f = await corrupt(d, "web/clip-ext-key.json");
  await assert.rejects(installChromeClip({ dataDir: d, dest: path.join(d, "extension") }), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), "{broken");
  await corrupt(d, "web/clip-ext.json", '{"id":3}');
  await assert.rejects(readClipExt(d), StoreBroken);
});
test("known invitees and project build config have strict schema guards", async (t) => {
  const d = await temp(t);
  await corrupt(d, "google/known-invitees.json", '{"a@example.com":false}');
  const records = new CalendarRecords(path.join(d, "google"));
  await assert.rejects(records.addKnown(["b@example.com"]), StoreBroken);
  await corrupt(d, "agents/projects.json", '{"proj:/x":{"build":{"command":"sh"}}}');
  await assert.rejects(readProjectConfigs(d), StoreBroken);
});
test("calendar intents: a broken middle line blocks reads and appends; a torn tail is tolerated", async (t) => {
  const d = await temp(t);
  const open = JSON.stringify({ op: "open", id: "event1", title: "Meeting", start: "2026-11-05T10:00:00Z", at: "2026-11-04T10:00:00Z" });
  const f = await corrupt(d, "intents.jsonl", open + '\n{broken\n' + open + '\n');
  const r = new CalendarRecords(d);
  await assert.rejects(r.intents(), StoreBroken);
  await assert.rejects(r.resolveIntent("event1", "checked"), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), open + '\n{broken\n' + open + '\n');
  await fs.rm(f + ".broken");
  await fs.writeFile(f, open + '\n{torn');
  assert.equal((await r.intents()).get("event1")?.state, "open");
  await r.resolveIntent("event1", "checked");
  assert.equal((await r.intents()).get("event1")?.state, "checked", "append after a torn tail must preserve a valid ledger");
  await fs.writeFile(f, open);
  await r.resolveIntent("event1", "checked");
  assert.equal((await r.intents()).get("event1")?.state, "checked", "a complete final record without a newline remains appendable");
});
test("docs index corruption: documents remain readable, writes refuse, old snapshots stay intact", async (t) => {
  const d = await temp(t), root = path.join(d, "Documents"), indexDir = path.join(d, "index");
  const s = new DocsStore({ root, indexDir });
  const doc = await s.create({ title: "Keep me", kind: "note", body: "Original", origin: "assistant", external: false, sources: [] });
  const file = await corrupt(indexDir, "index.json");
  await assert.rejects(s.create({ title: "Refuse", kind: "note", body: "X", origin: "assistant", external: false, sources: [] }), StoreBroken);
  assert.equal((await s.list()).length, 1);
  assert.equal((await s.read(doc.id))?.body.trim(), "Original");
  await assert.rejects(s.trashIfUnchanged(doc.id, doc.hash), StoreBroken);
  assert.equal(await fs.readFile(file, "utf8"), "{broken");
});
test("docs repair preserves snapshots and allocates above every version on disk", async (t) => {
  const d = await temp(t), indexDir = path.join(d, "index"), s = new DocsStore({ root: path.join(d, "Documents"), indexDir });
  const doc = await s.create({ title: "History", kind: "note", body: "v1", origin: "assistant", external: false, sources: [] });
  await s.revise(doc.id, "v2", doc.hash, "author");
  const versions = path.join(indexDir, "versions", doc.id);
  await fs.writeFile(path.join(versions, "99.md"), "Do not overwrite");
  await corrupt(indexDir, "index.json"); await assert.rejects(s.rescan(), StoreBroken);
  await s.repair();
  const repaired = (await s.get(doc.id))!;
  await s.revise(doc.id, "v3", repaired.hash, "author");
  assert.equal(await fs.readFile(path.join(versions, "99.md"), "utf8"), "Do not overwrite");
  assert.equal(await fs.readFile(path.join(versions, "1.md"), "utf8").then((x) => x.includes("v1")), true);
  assert.ok((await fs.readdir(versions)).some((x) => Number.parseInt(x) > 99));
  assert.ok((await fs.readdir(indexDir)).some((x) => x.startsWith("index.json.corrupt-")));
});
test("Google account corruption refuses relink identity reads, manual recovery requires valid data", async (t) => {
  const d = await temp(t), f = await corrupt(d, "google/account.json", '{"email":3}');
  await assert.rejects(readAccount(d), StoreBroken);
  await assert.rejects(revalidateManual(d, "google:account"), StoreBroken);
  await fs.writeFile(f, '{"email":"me@example.com"}');
  await revalidateManual(d, "google:account");
  assert.equal((await readAccount(d))?.email, "me@example.com");
});
test("terminal record corruption refuses a new session instead of resetting the sequence", async (t) => {
  const d = await temp(t), f = await corrupt(d, "tmux/sessions.json");
  const service = new TermService({ dataDir: d, projects: async () => [], tmux: "/usr/bin/true" });
  await assert.rejects(service.create(null), StoreBroken);
  assert.equal(await fs.readFile(f, "utf8"), "{broken");
});
test("web budget corruption refuses before fetching; explicit repair closes today's allowance", async (t) => {
  const d = await temp(t), file = await corrupt(d, "web/budget.json"); let calls = 0;
  const reader = new WebReader({ budgetFile: file, fetch: async () => { calls++; throw new Error("unexpected request"); } });
  await assert.rejects(reader.read("https://example.com"), StoreBroken);
  assert.equal(calls, 0); await repairRemaining(d, "web:budget");
  await assert.rejects(reader.read("https://example.com"), /今天已经读了/); assert.equal(calls, 0);
});
test("calendar repair salvages opens and keeps missing outcomes unknown without creating events", async (t) => {
  const d = await temp(t);
  const open = { op: "open", id: "event1", title: "Meeting", start: "2026-11-05T10:00:00Z", at: "2026-11-04T10:00:00Z" };
  const f = await corrupt(d, "google/intents.jsonl", JSON.stringify(open) + '\n{broken\n');
  const r = new CalendarRecords(path.join(d, "google")); await assert.rejects(r.intents(), StoreBroken);
  await repairCalendarIntents(d);
  assert.equal((await r.intents()).get("event1")?.state, "unknown");
  assert.ok((await fs.readdir(path.dirname(f))).some((x) => x.startsWith("intents.jsonl.corrupt-")));
});
