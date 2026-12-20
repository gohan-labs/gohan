import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Exporter, ExportStore, reconcileExports } from "../src/core/cloudExport";
import { fakeDriveTransport, fakeNotionTransport, type FakeDrive, type FakeNotion } from "../src/core/fakeCloud";
import type { Transport } from "../src/core/cloudDocs";

// PLAN_IMPROVE §12.6 (1.4, F15 / F16) — an export whose create may have happened is never created twice: Drive ids are
// generated before the create (a re-create with the id is a 409); Notion has no such key → unknown, the author looks;
// one first export per document and per parent at a time; a deleted parent is recreated; a gone page → a fresh create.
const ME = "11111111-1111-1111-1111-111111111111";
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
type Fault = "acceptThenDrop" | "drop" | "503";
/** the first request matching `match` gets `fault`, once */
function flaky(t: Transport, match: (m: string, p: string, o: any) => boolean, fault: Fault): Transport {
  let used = false;
  return async (m, p, o) => {
    if (used || !match(m, p, o)) return t(m, p, o);
    used = true;
    if (fault === "drop") throw timeout();
    if (fault === "503") return { status: 503, text: "" };
    await t(m, p, o);
    throw timeout();
  };
}
async function setup(o: { notion?: (t: Transport) => Transport; drive?: (t: Transport) => Transport } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1x-"));
  const notion: FakeNotion = { me: ME, workspace: "W", pages: [] } as any;
  const drive: FakeDrive = { files: [] };
  const nt = (o.notion ?? ((t) => t))(fakeNotionTransport(notion, []));
  const dt = (o.drive ?? ((t) => t))(fakeDriveTransport(drive, []));
  const store = new ExportStore(path.join(dir, "cloud", "exports.json"));
  const ex = new Exporter({ store, transports: () => ({ notion: nt, gdocs: dt }) });
  return { dir, notion, drive, ex, store, nt, dt };
}
const docsIn = (d: FakeDrive) => d.files.filter((f) => !f.folder && !f.trashed);
const folders = (d: FakeDrive) => d.files.filter((f) => f.folder && !f.trashed);
const pagesIn = (n: FakeNotion) => (n.pages as any[]).filter((p) => !p.in_trash);

test("Drive: accept-then-drop on the Doc create → re-created with the SAME generated id → 409 → adopted: exactly one Doc", async () => {
  const e = await setup({ drive: (t) => flaky(t, (m, p) => m === "POST" && p === "/upload/drive/v3/files", "acceptThenDrop") });
  const r = await e.ex.write("gdocs", "d1", "面试复盘", "正文", null);
  assert.equal(docsIn(e.drive).length, 1);
  assert.equal(r.rec.id, docsIn(e.drive)[0]!.id);
  assert.ok(r.created);
});

test("Drive: accept-then-drop on the folder create → one 「Jarvis」 folder", async () => {
  const e = await setup({ drive: (t) => flaky(t, (m, p) => m === "POST" && p === "/drive/v3/files", "acceptThenDrop") });
  await e.ex.write("gdocs", "d1", "面试复盘", "正文", null);
  assert.equal(folders(e.drive).length, 1);
  assert.equal(docsIn(e.drive).length, 1);
});

test("Notion: a lost create response → UNKNOWN (no second page, nothing adopted by title); the author looks → the next export creates", async () => {
  // the parent is created fine; the PAGE create's response is lost
  const e = await setup({ notion: (t) => flaky(t, (m, p, o) => m === "POST" && p === "/v1/pages" && o?.body?.parent?.type === "page_id", "drop") });
  await assert.rejects(e.ex.write("notion", "d1", "面试复盘", "正文", null), (x: any) => x.outcome === "unknown");
  await assert.rejects(e.ex.write("notion", "d1", "面试复盘", "正文", null), /先去看一下|不确定/);
  const open = await e.ex.openCreates();
  assert.equal(open.length, 1);
  await e.ex.resolveCreate(open[0]!.key);
  await e.ex.write("notion", "d1", "面试复盘", "正文", null);
  assert.ok(pagesIn(e.notion).some((p) => p.title === "面试复盘"));
});

test("two concurrent first exports of one document → one parent, one page", async () => {
  for (const svc of ["gdocs", "notion"] as const) {
    const e = await setup();
    await Promise.all([e.ex.write(svc, "d1", "面试复盘", "正文", null), e.ex.write(svc, "d1", "面试复盘", "正文", null)]);
    if (svc === "gdocs") { assert.equal(folders(e.drive).length, 1); assert.equal(docsIn(e.drive).length, 1); }
    else assert.equal(pagesIn(e.notion).length, 2, "the Jarvis page + one page");
  }
});

test("a deleted parent is recreated (it used to be a dead end)", async () => {
  const e = await setup();
  await e.ex.write("gdocs", "d1", "一", "正文", null);
  folders(e.drive)[0]!.trashed = true;
  await e.ex.write("gdocs", "d2", "二", "正文", null);
  assert.equal(folders(e.drive).length, 1);
  assert.equal(docsIn(e.drive).length, 2);
});

test("a record whose page is gone → a fresh create, never a PATCH of the missing page", async () => {
  const e = await setup();
  await e.ex.write("gdocs", "d1", "一", "第一版", null);
  docsIn(e.drive)[0]!.trashed = true;
  const r = await e.ex.write("gdocs", "d1", "一", "第二版", null);
  assert.ok(r.created);
  assert.equal(docsIn(e.drive).length, 1);
  assert.equal(docsIn(e.drive)[0]!.markdown, "第二版");
});

test("restart: a Drive create left 'creating' is found by its generated id and adopted; a Notion one becomes unknown", async () => {
  const e = await setup();
  await e.ex.write("gdocs", "d0", "先有个文件夹", "x", null);
  const [genId] = (await (await e.dt("GET", "/drive/v3/files/generateIds", {})).text.match(/gen\d+/g))!;
  await e.dt("POST", "/upload/drive/v3/files", { query: { uploadType: "multipart" }, raw: { contentType: "multipart/related; boundary=b", body: `--b\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ id: genId, name: "崩溃前", mimeType: "application/vnd.google-apps.document", parents: [folders(e.drive)[0]!.id] })}\r\n--b\r\ncontent-type: text/markdown\r\n\r\n正文\r\n--b--` } });
  await e.store.serial(async () => { const x = await e.store.load(); x.pending = { "gdocs:doc:d1": { state: "creating", at: new Date().toISOString(), genId, title: "崩溃前" }, "notion:doc:d2": { state: "creating", at: new Date().toISOString(), title: "另一篇" } }; await e.store.save(x); });
  const r = await reconcileExports(new Exporter({ store: e.store, transports: () => ({ notion: e.nt, gdocs: e.dt }) }));
  assert.deepEqual(r, { adopted: 1, unknown: 1 });
  const ix = await e.store.load();
  assert.equal(ix.docs.d1?.gdocs?.id, genId);
  assert.deepEqual(Object.keys(ix.pending ?? {}), ["notion:doc:d2"]);
});
