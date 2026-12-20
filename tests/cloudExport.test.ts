import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { effectiveTier, Sessions } from "../src/core/actions";
import { DocsStore } from "../src/core/docsStore";
import { Exporter, ExportStore, exportBody, exportConnector, writeAllowed, type ExportIndex } from "../src/core/cloudExport";
import { fakeDriveTransport, fakeNotionTransport, type FakeDrive, type FakeNotion } from "../src/core/fakeCloud";

// PLAN_CLOUD_DOCS P2 — export the assistant's docs to Notion / Google Docs: writes only to what this app made,
// R2 for a first export / a remote change / a shared or public place / taint, change detection by our own read-back.
const ME = "11111111-1111-1111-1111-111111111111";
const PID = (n: number) => `bbbbbbbb-0000-0000-0000-${String(n).padStart(12, "0")}`;
const OTHER_PAGE = "aaaaaaaa-0000-0000-0000-000000000001";

test("the write guard: only the Jarvis parent, pages / Docs this app made, replace (never deleting children), trash", () => {
  const empty: ExportIndex = { parents: {}, docs: {} };
  const ix: ExportIndex = { parents: { notion: PID(1), gdocs: "fold0000000001" }, docs: { d_1: { notion: { id: PID(2), url: "", mark: "", at: "", body: "", created: "" }, gdocs: { id: "doc_new_0000002", url: "", mark: "", at: "", body: "", created: "" } } } };
  const N = (method: string, p: string, json?: any, i = ix) => writeAllowed("notion", { method, path: p, json }, i);
  assert.equal(N("POST", "/v1/pages", { parent: { type: "workspace", workspace: true } }, empty), null, "the Jarvis page, once");
  assert.match(N("POST", "/v1/pages", { parent: { type: "workspace", workspace: true } })!, /exists/);
  assert.equal(N("POST", "/v1/pages", { parent: { type: "page_id", page_id: PID(1) } }), null);
  assert.match(N("POST", "/v1/pages", { parent: { type: "page_id", page_id: OTHER_PAGE } })!, /only under the Jarvis page/, "never into the author's own pages");
  assert.equal(N("PATCH", `/v1/pages/${PID(2)}/markdown`, { type: "replace_content", replace_content: { new_str: "x" } }), null);
  assert.match(N("PATCH", `/v1/pages/${OTHER_PAGE}/markdown`, { type: "replace_content", replace_content: { new_str: "x" } })!, /only pages this app made/);
  assert.match(N("PATCH", `/v1/pages/${PID(2)}/markdown`, { type: "replace_content", replace_content: { new_str: "x", allow_deleting_content: true } })!, /never deleting/);
  assert.match(N("PATCH", `/v1/pages/${PID(2)}/markdown`, { type: "update_content" })!, /only replace_content/);
  assert.equal(N("PATCH", `/v1/pages/${PID(2)}`, { in_trash: true }), null);
  assert.match(N("PATCH", `/v1/pages/${PID(1)}`, { in_trash: true })!, /only pages this app made/, "not even the Jarvis parent");
  assert.match(N("PATCH", `/v1/pages/${PID(2)}`, { in_trash: true, properties: {} })!, /only moving/);
  assert.match(N("DELETE", `/v1/blocks/${PID(2)}`)!, /not a write/);
  const G = (method: string, p: string, json?: any, meta?: any, i = ix) => writeAllowed("gdocs", { method, path: p, json, meta }, i);
  assert.equal(G("POST", "/drive/v3/files", { name: "Jarvis", mimeType: "application/vnd.google-apps.folder" }, undefined, empty), null);
  assert.match(G("POST", "/drive/v3/files", { name: "x", mimeType: "application/vnd.google-apps.folder" })!, /exists/);
  assert.equal(G("POST", "/upload/drive/v3/files", undefined, { parents: ["fold0000000001"], mimeType: "application/vnd.google-apps.document" }), null);
  assert.match(G("POST", "/upload/drive/v3/files", undefined, { parents: ["someoneElsesFolder"], mimeType: "application/vnd.google-apps.document" })!, /only in the Jarvis folder/);
  assert.equal(G("PATCH", "/upload/drive/v3/files/doc_new_0000002"), null);
  assert.match(G("PATCH", "/upload/drive/v3/files/doc_mine_000001")!, /only Docs this app made/);
  assert.equal(G("PATCH", "/drive/v3/files/doc_new_0000002", { trashed: true }), null);
  assert.match(G("PATCH", "/drive/v3/files/doc_new_0000002", { trashed: true, name: "x" })!, /only moving/);
  assert.match(G("POST", "/drive/v3/files/doc_new_0000002/permissions", { role: "reader" })!, /not a write/, "never share");
  assert.match(G("DELETE", "/drive/v3/files/doc_new_0000002")!, /not a write/);
});

test("the body that leaves the Mac: no front matter, one 「来自 Gohan」 line, the source for web docs", () => {
  assert.equal(exportBody({ title: "T", body: "正文", kind: "conversation", sources: [], updated: "2026-11-02T10:00:00Z" }), "来自 Gohan · 文档 · 2026-11-02\n\n正文\n");
  assert.equal(exportBody({ title: "T", body: "---\ntags: [a]\n---\n正文", kind: "web", sources: ["https://sspai.com/post/1"], updated: "2026-11-02T10:00:00Z" }), "来自 Gohan · 文档 · 2026-11-02\n来源：https://sspai.com/post/1\n\n正文\n");
});

async function setup(o: { notion?: Partial<FakeNotion>; drive?: FakeDrive } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cx-"));
  const docs = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async () => {} });
  const mine = await docs.create({ title: "面试复盘", kind: "conversation", body: "第一版内容。", origin: "assistant", external: false, sources: [] });
  const web = await docs.create({ title: "一篇网页", kind: "web", body: "网页正文。", origin: "assistant", external: true, sources: ["https://sspai.com/post/1"] });
  const notion: FakeNotion = { me: ME, workspace: "W", pages: [{ id: OTHER_PAGE, title: "我自己的页", markdown: "别碰", created_by: ME }], ...o.notion };
  const drive: FakeDrive = o.drive ?? { files: [] };
  const nCalls: string[] = [], dCalls: string[] = [];
  const nt = fakeNotionTransport(notion, nCalls), dt = fakeDriveTransport(drive, dCalls);
  const exporter = new Exporter({ store: new ExportStore(path.join(dir, "cloud", "exports.json")), transports: () => ({ notion: nt, gdocs: dt }) });
  const spec = exportConnector({ docs: () => docs, exporter, available: () => ["notion", "gdocs"] }).actions[0]!;
  const session = new Sessions().get(undefined);
  const ctx = { session, signal: new AbortController().signal };
  return { docs, mine, web, notion, drive, nCalls, dCalls, exporter, spec, session, ctx };
}

test("Notion: first export (R2) creates the private Jarvis page + the page; again (R1) replaces; undo puts our previous text back", async () => {
  const e = await setup();
  const p1 = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.equal(p1.payload.first, true);
  assert.equal(effectiveTier(e.spec, p1.payload), "R2", "a first export is never covered by 「以后这类不用问」");
  assert.match(p1.preview.warning!, /内容会发给 Notion/);
  const r1 = await e.spec.execute(p1.payload, e.ctx);
  assert.equal(r1.created, true);
  const jarvis = e.notion.pages.find((x) => x.title === "Jarvis")!;
  assert.deepEqual(jarvis.parent, { type: "workspace", workspace: true });
  const page = e.notion.pages.find((x) => x.title === "面试复盘")!;
  assert.deepEqual(page.parent, { type: "page_id", page_id: jarvis.id });
  assert.match(page.markdown, /^来自 Gohan · 文档 · \d{4}-\d\d-\d\d\n第一版内容。/);
  assert.equal(e.notion.pages.find((x) => x.id === OTHER_PAGE)!.markdown, "别碰");
  assert.deepEqual(await e.exporter.exportsOf(e.mine.id), { notion: page.id ? `https://www.notion.so/${page.id.replace(/-/g, "")}` : "" });

  await e.docs.revise(e.mine.id, "第二版内容。", (await e.docs.read(e.mine.id))!.entry.hash, "assistant");
  const p2 = await e.spec.prepare({ doc: e.mine.id, to: "notion" }, { session: e.session });
  assert.equal(p2.payload.mode, "update"); assert.equal(p2.payload.changed, false);
  assert.equal(effectiveTier(e.spec, p2.payload), "R1");
  const r2 = await e.spec.execute(p2.payload, e.ctx);
  assert.match(page.markdown, /第二版内容/);
  await e.spec.undo!(r2, { session: e.session });
  assert.match(page.markdown, /第一版内容/, "undo puts our previous export back");
  assert.equal(e.notion.pages.filter((x) => x.title === "Jarvis").length, 1, "one Jarvis page");
});

test("Notion: the author edited the page → R2 with a warning and no in-app undo; edited after our write → undo refused", async () => {
  const e = await setup();
  const r1 = await e.spec.execute((await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session })).payload, e.ctx);
  const page = e.notion.pages.find((x) => x.title === "面试复盘")!;
  page.markdown += "\n我在 Notion 里加的一句";
  await assert.rejects(e.spec.undo!(r1, { session: e.session }), /又被改过，没有撤销/, "the author's edit wins over undo");
  const p = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.equal(p.payload.changed, true);
  assert.equal(effectiveTier(e.spec, p.payload), "R2");
  assert.match(p.preview.warning!, /会盖掉那些改动/);
  const r = await e.spec.execute(p.payload, e.ctx);
  await assert.rejects(e.spec.undo!(r, { session: e.session }), /只能在那边的页面历史里找回/);
});

test("a change between the card and the click aborts the write (re-checked in execute)", async () => {
  const e = await setup();
  await e.spec.execute((await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session })).payload, e.ctx);
  const p = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  const page = e.notion.pages.find((x) => x.title === "面试复盘")!;
  page.markdown = "card 等着的时候我在 Notion 里改了";
  await assert.rejects(e.spec.execute(p.payload, e.ctx), /刚才又被改过了，这次没有更新/);
  assert.equal(page.markdown, "card 等着的时候我在 Notion 里改了");
});

test("a published / moved Jarvis page → R2 naming why; a trashed one → said, and a new one is made", async () => {
  const e = await setup();
  await e.spec.execute((await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session })).payload, e.ctx);
  const jarvis = e.notion.pages.find((x) => x.title === "Jarvis")!;
  jarvis.public_url = "https://x.notion.site/Jarvis";
  let p = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.equal(p.payload.open, true); assert.equal(effectiveTier(e.spec, p.payload), "R2");
  assert.match(p.preview.warning!, /已经公开发布到网上/);
  jarvis.public_url = null; jarvis.parent = { type: "page_id", page_id: OTHER_PAGE };
  p = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.match(p.preview.warning!, /被移到了别的地方/);
  const page = e.notion.pages.find((x) => x.title === "面试复盘")!;
  page.public_url = "https://x.notion.site/p";
  jarvis.parent = { type: "workspace" };
  p = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.equal(effectiveTier(e.spec, p.payload), "R2", "our page itself published");
});

test("a web / external doc is R2 (「这篇含网页内容」) and its source line goes along", async () => {
  const e = await setup();
  const p = await e.spec.prepare({ doc: "一篇网页", to: "notion" }, { session: e.session });
  await e.spec.execute(p.payload, e.ctx);
  const p2 = await e.spec.prepare({ doc: "一篇网页", to: "notion" }, { session: e.session });
  assert.equal(p2.payload.tainted, true); assert.equal(effectiveTier(e.spec, p2.payload), "R2");
  assert.match(p2.preview.warning!, /含网页或外来内容/);
  assert.match(e.notion.pages.find((x) => x.title === "一篇网页")!.markdown, /来源：https:\/\/sspai\.com\/post\/1/);
});

test("Google Docs: the Jarvis folder + a Doc in it; update by version; a shared Doc → R2; undo of a new Doc → trashed", async () => {
  const e = await setup({ drive: { files: [{ id: "doc_mine_000001", name: "我的文档", markdown: "别碰", ownedByMe: true }] } });
  const p1 = await e.spec.prepare({ doc: "面试复盘", to: "gdocs" }, { session: e.session });
  const r1 = await e.spec.execute(p1.payload, e.ctx);
  const folder = e.drive.files.find((x) => x.folder)!;
  const doc = e.drive.files.find((x) => x.name === "面试复盘")!;
  assert.deepEqual(doc.parents, [folder.id]);
  assert.doesNotMatch(doc.markdown, /^---/m, "no front matter");
  assert.equal(r1.mark, doc.modifiedTime, "the mark is modifiedTime — Drive's version rises without edits");
  const p2 = await e.spec.prepare({ doc: "面试复盘", to: "gdocs" }, { session: e.session });
  assert.equal(p2.payload.changed, false); assert.equal(effectiveTier(e.spec, p2.payload), "R1");
  doc.modifiedTime = "2026-12-01T00:00:00.000Z"; // the author edited it in Google Docs
  assert.equal((await e.spec.prepare({ doc: "面试复盘", to: "gdocs" }, { session: e.session })).payload.changed, true);
  doc.modifiedTime = r1.mark;
  doc.shared = true;
  const p3 = await e.spec.prepare({ doc: "面试复盘", to: "gdocs" }, { session: e.session });
  assert.equal(effectiveTier(e.spec, p3.payload), "R2"); assert.match(p3.preview.warning!, /共享给别人/);
  doc.shared = false;
  await e.spec.undo!(r1, { session: e.session });
  assert.equal(doc.trashed, true);
  assert.equal(e.drive.files.find((x) => x.id === "doc_mine_000001")!.markdown, "别碰");
  assert.ok(!e.dCalls.some((c) => /doc_mine_000001/.test(c) && !c.startsWith("GET")), "the author's own Doc was never written");
});

test("too big for the service → refused with the reason; not connected → said", async () => {
  const e = await setup();
  const big = await e.docs.create({ title: "很长", kind: "conversation", body: "字".repeat(200_000), origin: "assistant", external: false, sources: [] });
  await assert.rejects(e.spec.prepare({ doc: big.id, to: "notion" }, { session: e.session }), /Notion 一次最多 500 KB/);
  const none = exportConnector({ docs: () => e.docs, exporter: e.exporter, available: () => [] }).actions[0]!;
  await assert.rejects(none.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session }), /Notion 还没连接/);
  await assert.rejects(e.spec.prepare({ doc: "面试复盘", to: "dropbox" }, { session: e.session }), /to 只能是/);
});

test("the card's corner says what undo really does (an R2 export is still undoable unless it overwrote the author's edits)", async () => {
  const e = await setup();
  const p1 = await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session });
  assert.equal(p1.preview.badge, "对外 · 可撤销（移到回收站）");
  await e.spec.execute(p1.payload, e.ctx);
  e.notion.pages.find((x) => x.title === "面试复盘")!.markdown += "\n改了";
  assert.equal((await e.spec.prepare({ doc: "面试复盘", to: "notion" }, { session: e.session })).preview.badge, "对外 · 会盖掉那边的改动");
});
