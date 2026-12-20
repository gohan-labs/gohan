import { test } from "node:test";
import assert from "node:assert/strict";
import { Sessions } from "../src/core/actions";
import { CloudDocs, CloudError, DRIVE_LIMITS, FOLDER_MIME, SHORTCUT_MIME, driveAllowed, driveGuard, driveTransport, folderIdFromLink, sheetsToText, type CloudHit, type Transport } from "../src/core/cloudDocs";
import { fakeDriveTransport, type FakeDrive, type FakeDriveFile } from "../src/core/fakeCloud";
import type { PdfText } from "../src/core/pdfText";

// 16 §5 / §13 B19–B20 (S2), F6 (author, 2026-11-11): Drive search and read cover the whole account (shared drives
// included); team folders only feed the nightly change feed. The library only; everything here is synthetic.
const SHEET = "application/vnd.google-apps.spreadsheet", SLIDES = "application/vnd.google-apps.presentation", PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ROOT = "fold_team_root01", SUB = "fold_team_sub0001", DEEP = "fold_team_deep001", OUT = "fold_outside_0001";
const T = (d: number) => `2026-11-0${d}T10:00:00.000Z`;
function fixture(): FakeDrive {
  const f = (x: Partial<FakeDriveFile> & { id: string; name: string }): FakeDriveFile => ({ markdown: "", ownedByMe: false, owner: "Lin", ...x });
  return { drives: [{ id: "drv_team_000001", name: "设计团队" }], files: [
    f({ id: ROOT, name: "团队资料", folder: true, drive: "drv_team_000001" }),
    f({ id: SUB, name: "周会", folder: true, parents: [ROOT], drive: "drv_team_000001" }),
    f({ id: DEEP, name: "2026", folder: true, parents: [SUB], drive: "drv_team_000001" }),
    f({ id: OUT, name: "私人", folder: true, ownedByMe: true }),
    f({ id: "doc_root_000001", name: "项目周报 总表", markdown: "# 周报\n本周上线。", parents: [ROOT], drive: "drv_team_000001", lastModifier: "Lin", modifiedTime: T(5) }),
    f({ id: "doc_deep_000001", name: "周报 第 45 周", markdown: "第 45 周：评审通过。", parents: [DEEP], drive: "drv_team_000001", viewed: false, lastModifier: "Wang", modifiedTime: T(6) }),
    f({ id: "sheet_team_0001", name: "周报 数据", mimeType: SHEET, parents: [SUB], drive: "drv_team_000001", modifiedTime: T(4), sheets: [
      { title: "一月", rows: [["指标", "值"], ["用户", "120"]] }, { title: "Bob's 表", rows: [["a|b", "多\n行"]] }, { title: "图表", rows: [], type: "OBJECT" }] }),
    f({ id: "slides_team_001", name: "周报 讲稿", mimeType: SLIDES, markdown: "第一页\n第二页", parents: [SUB], drive: "drv_team_000001", modifiedTime: T(3) }),
    f({ id: "pdf_team_000001", name: "周报 合同.pdf", mimeType: PDF, bytes: "%PDF-1.4 fake", parents: [DEEP], drive: "drv_team_000001", modifiedTime: T(2) }),
    f({ id: "docx_team_00001", name: "周报 旧版.docx", mimeType: DOCX, parents: [ROOT], drive: "drv_team_000001", modifiedTime: T(1) }),
    f({ id: "short_team_0001", name: "周报 快捷方式", mimeType: SHORTCUT_MIME, parents: [ROOT], drive: "drv_team_000001" }),
    f({ id: "doc_out_0000001", name: "周报 私人日记", markdown: "外面的", parents: [OUT], ownedByMe: true, modifiedTime: T(7) }),
    f({ id: "doc_mine_000001", name: "我的周报", markdown: "个人", ownedByMe: true, modifiedTime: T(8) }),
  ] };
}
/** Records every request in full (method, path, query, binary) — then hands it to the fake. */
function recorder(t: Transport, log: any[]): Transport { return async (m, p, o) => { log.push({ m, p, query: o.query ?? null, binary: o.binary ?? null }); return t(m, p, o); }; }
const fakePdf = (seen: Buffer[]) => async (b: Buffer): Promise<PdfText> => { seen.push(b); return { pages: 3, read: 3, text: ["第一页 合同", "第二页"], truncated: false, encrypted: false }; };
function docs(d: FakeDrive, folders: string[] | null, log: any[] = [], pdf?: (b: Buffer) => Promise<PdfText>) {
  return new CloudDocs(() => ({ drive: recorder(fakeDriveTransport(d), log), driveFolders: () => folders, ...(pdf ? { pdf } : {}) }));
}

const WHOLE = "trashed=false and (mimeType='application/vnd.google-apps.document' or mimeType='application/vnd.google-apps.spreadsheet' or mimeType='application/vnd.google-apps.presentation' or mimeType='application/pdf' or mimeType='application/vnd.openxmlformats-officedocument.wordprocessingml.document' or mimeType='application/msword' or mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' or mimeType='application/vnd.ms-excel' or mimeType='application/vnd.openxmlformats-officedocument.presentationml.presentation' or mimeType='application/vnd.ms-powerpoint')";
const HIT_FIELDS = "id,name,mimeType,parents,modifiedTime,ownedByMe,owners(displayName),lastModifyingUser(displayName,me),sharingUser(displayName),shared,viewedByMeTime,webViewLink,size";
const ALL = ["周报 私人日记", "周报 第 45 周", "项目周报 总表", "周报 数据", "周报 讲稿", "周报 合同.pdf", "周报 旧版.docx"];

test("whole account (F6): one list request over every drive, whatever folders are bound; read = a fresh lookup + the content", async () => {
  const want = { q: `${WHOLE} and (fullText contains '周报' or name contains '周报')`, orderBy: "modifiedTime desc", pageSize: "9", fields: `nextPageToken,incompleteSearch,files(${HIT_FIELDS})`, supportsAllDrives: "true", includeItemsFromAllDrives: "true", corpora: "allDrives" };
  for (const folders of [null, [], [ROOT], [ROOT, OUT]]) {
    const log: any[] = [];
    const c = docs(fixture(), folders, log);
    const s = new Sessions().get(undefined);
    const r = await c.search(s, "gdocs", "周报");
    assert.deepEqual(r.hits.map((h) => h.title), ["我的周报", ...ALL], `folders ${JSON.stringify(folders)}`);
    assert.ok(r.hits.every((h) => h.folder === undefined), "no folder walk, no folder label");
    await c.read(r.hits[0]!);
    assert.deepEqual(log, [
      { m: "GET", p: "/drive/v3/files", query: want, binary: null },
      { m: "GET", p: "/drive/v3/files/doc_mine_000001", query: { fields: `${HIT_FIELDS},trashed`, supportsAllDrives: "true" }, binary: null },
      { m: "GET", p: "/drive/v3/files/doc_mine_000001/export", query: { mimeType: "text/markdown" }, binary: null },
    ], "the bound folders are never asked about by search or read");
    assert.ok((log as any[]).every((x) => driveAllowed(x.m, x.p, x.query ?? undefined)), "every request is on the allowlist");
  }
});

test("query allowlist: unknown parameters, odd values, repeated values and the write/upload paths are refused", () => {
  assert.ok(driveAllowed("GET", "/drive/v3/files", { q: "x", supportsAllDrives: "true", includeItemsFromAllDrives: "true", corpora: "allDrives", pageToken: "abc", pageSize: "1000" }));
  assert.ok(driveAllowed("GET", "/drive/v3/files/pdf_team_000001", { alt: "media", supportsAllDrives: "true" }));
  assert.ok(driveAllowed("GET", "/drive/v3/drives", { pageSize: "100", fields: "nextPageToken,drives(id,name)" }));
  assert.ok(driveAllowed("GET", "/v4/spreadsheets/sheet_team_0001/values:batchGet", { ranges: ["'一月'!1:2000", "'Bob''s 表'!1:2000"], majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" }));
  for (const [p, q] of [
    ["/drive/v3/files", { alt: "media" }], ["/drive/v3/files", { uploadType: "media" }], ["/drive/v3/files", { corpora: "domain" }], ["/drive/v3/files", { q: ["a", "b"] }],
    ["/drive/v3/files", { fields: "files(id);drop" }], ["/drive/v3/files/doc_root_000001", { alt: "json" }], ["/drive/v3/files/doc_root_000001", { acknowledgeAbuse: "true" }],
    ["/drive/v3/files/doc_root_000001/export", { mimeType: "application/pdf" }], ["/drive/v3/drives", { q: "x" }],
    ["/v4/spreadsheets/sheet_team_0001/values:batchGet", { ranges: "'x'!1:2", valueRenderOption: "FORMULA" }],
    ["/v4/spreadsheets/sheet_team_0001/values:batchGet", { ranges: Array.from({ length: DRIVE_LIMITS.sheets + 1 }, (_, i) => `'s${i}'!1:2`) }],
    ["/v4/spreadsheets/sheet_team_0001", { includeGridData: "true" }],
  ] as [string, any][]) assert.equal(driveAllowed("GET", p, q), false, `${p} ${JSON.stringify(q)}`);
  for (const [m, p] of [["POST", "/drive/v3/drives"], ["GET", "/drive/v3/drives/drv_team_000001"], ["POST", "/v4/spreadsheets/sheet_team_0001/values:batchUpdate"], ["GET", "/v4/spreadsheets/sheet_team_0001/values/A1"], ["GET", "/drive/v3/changes"]]) assert.equal(driveAllowed(m!, p!), false, `${m} ${p}`);
});

test("the guard checks the query before sending anything", async () => {
  const sent: string[] = [];
  const g = driveGuard(async (m, p) => { sent.push(`${m} ${p}`); return { status: 200, text: "{}" }; });
  await assert.rejects(g("GET", "/drive/v3/files", { query: { alt: "media" } }), /not allowed/);
  await assert.rejects(g("GET", "/drive/v3/files/doc_root_000001/export", { query: { mimeType: "application/zip" } }), /not allowed/);
  assert.deepEqual(sent, []);
  await g("GET", "/drive/v3/files", { query: { q: "x" } });
  assert.deepEqual(sent, ["GET /drive/v3/files"]);
});

test("(a) with folders bound, search still finds files outside them — and reads them", async () => {
  const c = docs(fixture(), [ROOT], [], fakePdf([]));
  const s = new Sessions().get(undefined);
  const r = await c.search(s, "gdocs", "周报");
  const titles = r.hits.map((h) => h.title);
  assert.ok(titles.includes("周报 私人日记") && titles.includes("我的周报"), "outside the bound folder: in another folder, and in My Drive root");
  assert.ok(titles.includes("项目周报 总表"), "inside it too");
  const outside = r.hits.find((h) => h.title === "周报 私人日记")!;
  assert.equal((await c.read(outside)).text, "外面的");
  assert.equal((await c.read(r.hits.find((h) => h.title === "我的周报")!)).text, "个人", "no parents at all → still readable");
});

test("(b) shared-drive files are found (supportsAllDrives + includeItemsFromAllDrives + corpora=allDrives) and read", async () => {
  const log: any[] = [];
  const c = docs(fixture(), null, log);
  const s = new Sessions().get(undefined);
  const r = await c.search(s, "gdocs", "第 45 周");
  assert.deepEqual(r.hits.map((h) => h.title), ["周报 第 45 周"]);
  const list = log.find((x) => x.p === "/drive/v3/files");
  assert.equal(list.query.supportsAllDrives, "true"); assert.equal(list.query.includeItemsFromAllDrives, "true"); assert.equal(list.query.corpora, "allDrives");
  assert.equal((await c.read(r.hits[0]!)).text, "第 45 周：评审通过。");
  assert.ok(log.filter((x) => /^\/drive\/v3\/files\/doc_deep/.test(x.p) && !x.p.endsWith("/export")).every((x) => x.query.supportsAllDrives === "true"));
  // the fake, like Drive, hides shared-drive items without the flags — so the flags are what found it
  const plain = await fakeDriveTransport(fixture())("GET", "/drive/v3/files", { query: { q: list.query.q } });
  assert.ok(!JSON.parse(plain.text).files.some((f: any) => f.id === "doc_deep_000001"));
});

test("(c) never-opened files are listed (labelled), not hidden; no hidden-count note; shortcuts and folders not listed", async () => {
  const c = docs(fixture(), null);
  const s = new Sessions().get(undefined);
  const r = await c.search(s, "gdocs", "周报");
  const deep = r.hits.find((h) => h.title === "周报 第 45 周")!;
  assert.ok(deep, "the never-opened shared-drive doc is listed");
  assert.match(deep.owner, /^Google 文档 · .*从没打开过/);
  assert.equal(deep.others, true); assert.equal(deep.modifiedBy, "Wang");
  assert.ok(!r.notes.some((x) => /没有列出|从没打开过/.test(x)), r.notes.join());
  assert.ok(!r.hits.some((h) => /快捷/.test(h.title) || h.mime === FOLDER_MIME));
  assert.ok(s.tainted && s.readPrivate, "every Drive result is still other people's text");
});

test("more results than shown, or an incomplete search across shared drives → said in the notes", async () => {
  const d = fixture();
  for (let i = 0; i < 5; i++) d.files.push({ id: `doc_more_${String(i).padStart(7, "0")}`, name: `周报 补 ${i}`, markdown: "", ownedByMe: true });
  const r = await docs(d, null).search(new Sessions().get(undefined), "gdocs", "周报");
  assert.equal(r.hits.length, 8);
  assert.match(r.notes.join(), /还有更多结果，只列了最新的 8 个/);
  const inc: Transport = async (m, p, o) => (p === "/drive/v3/files" ? { status: 200, text: JSON.stringify({ files: [], incompleteSearch: true }) } : fakeDriveTransport(fixture())(m, p, o));
  const r2 = await new CloudDocs(() => ({ drive: inc })).search(new Sessions().get(undefined), "gdocs", "x");
  assert.match(r2.notes.join(), /没有搜完所有共享云端硬盘/);
});

test("a shortcut to a folder outside is never walked into", async () => {
  const d = fixture();
  d.files.push({ id: "short_fold_0001", name: "捷径", markdown: "", ownedByMe: false, mimeType: SHORTCUT_MIME, parents: [ROOT], drive: "drv_team_000001" });
  // even if Drive listed the shortcut's TARGET as a child, it isn't: only real children with parents=[…] come back
  const sc = await docs(d, [ROOT]).scope();
  assert.ok(!sc.ids.has(OUT) && !sc.ids.has("short_fold_0001"));
});

test("(d) search lists Sheets, Slides, PDFs and Office files; read: Docs → Markdown, Slides → text, Sheets → every grid sheet, PDF → the reader, Office → 暂时读不了", async () => {
  const log: any[] = [], seen: Buffer[] = [];
  const c = docs(fixture(), null, log, fakePdf(seen));
  const s = new Sessions().get(undefined);
  const r = await c.search(s, "gdocs", "周报");
  const by = (t: string) => r.hits.find((h) => h.title === t)!;
  assert.deepEqual(["周报 数据", "周报 讲稿", "周报 合同.pdf", "周报 旧版.docx"].map((t) => by(t)?.owner.split(" · ")[0]), ["Google 表格", "Google 幻灯片", "PDF", "Word"]);
  const doc = await c.read(by("周报 第 45 周"));
  assert.equal(doc.text, "第 45 周：评审通过。"); assert.equal(doc.kind, "gdocs");
  assert.equal((await c.read(by("周报 讲稿"))).text, "第一页\n第二页");
  assert.ok(log.some((x) => x.p === "/drive/v3/files/slides_team_001/export" && x.query.mimeType === "text/plain"));
  const sheet = (await c.read(by("周报 数据"))).text;
  assert.equal(sheet, "## 一月\n| 指标 | 值 |\n| 用户 | 120 |\n\n## Bob's 表\n| a\\|b | 多 行 |", "both grid sheets, the chart sheet skipped");
  const batch = log.find((x) => x.p.endsWith("values:batchGet"));
  assert.deepEqual(batch.query.ranges, ["'一月'!1:2000", "'Bob''s 表'!1:2000"]);
  assert.equal((await c.read(by("周报 合同.pdf"))).text, "第一页 合同\n\n第二页");
  assert.equal(seen[0]!.toString(), "%PDF-1.4 fake");
  assert.deepEqual(log.find((x) => x.query?.alt === "media").binary, { maxBytes: DRIVE_LIMITS.pdfBytes });
  await assert.rejects(c.read(by("周报 旧版.docx")), (e: any) => e instanceof CloudError && e.code === "unsupported" && /上传的 Word 文件，Gohan 暂时读不了/.test(e.message));
  // no PDF reader wired → a plain refusal, not a guess
  await assert.rejects(docs(fixture(), null).read(by("周报 合同.pdf")), /读 PDF 的工具还没准备好/);
});

test("read time: looked up again — a moved file is still read, a trashed one or a bad id is refused", async () => {
  const d = fixture();
  const c = docs(d, [ROOT], [], fakePdf([]));
  const s = new Sessions().get(undefined);
  const r = await c.search(s, "gdocs", "第 45 周");
  d.files.find((x) => x.id === "doc_deep_000001")!.parents = [OUT]; // moved out of the bound folder after the search
  assert.equal((await c.read(r.hits[0]!)).text, "第 45 周：评审通过。");
  const hit: CloudHit = { handle: "g9", service: "gdocs", id: "doc_root_000001", title: "x", edited: "", url: "", owner: "", others: false };
  d.files.find((x) => x.id === "doc_root_000001")!.trashed = true;
  await assert.rejects(c.read(hit), /回收站/);
  await assert.rejects(c.read({ ...hit, id: "../files" }), (e: any) => e.code === "not_allowed");
});

test("limits are said, never silent: too many folders, too deep, too many sheets / rows, a PDF too big", async () => {
  const many = fixture();
  for (let i = 0; i < DRIVE_LIMITS.folders + 5; i++) many.files.push({ id: `fold_many_${String(i).padStart(6, "0")}`, name: `f${i}`, markdown: "", ownedByMe: true, folder: true, parents: [ROOT] });
  const a = await docs(many, [ROOT]).changedSince("2026-11-01T00:00:00Z");
  assert.match(a.notes.join(), /子文件夹超过 200 个，只搜了前 200 个（已截断）/);

  const deep = fixture();
  let parent = ROOT;
  for (let i = 0; i < DRIVE_LIMITS.depth + 2; i++) { const id = `fold_chain_${String(i).padStart(5, "0")}`; deep.files.push({ id, name: `L${i}`, markdown: "", ownedByMe: true, folder: true, parents: [parent] }); parent = id; }
  deep.files.push({ id: "doc_bottom_00001", name: "周报 最底层", markdown: "x", ownedByMe: true, parents: [parent], modifiedTime: "2026-11-09T00:00:00.000Z" });
  const b = await docs(deep, [ROOT]).changedSince("2026-11-08T00:00:00Z");
  assert.match(b.notes.join(), /层数超过 20 层.*已截断/);
  assert.equal(b.changes.length, 0, "the change feed stays bounded");
  const found = await docs(deep, [ROOT]).search(new Sessions().get(undefined), "gdocs", "最底层");
  assert.deepEqual(found.hits.map((h) => h.title), ["周报 最底层"], "search has no depth: the whole account");

  const sheets = fixture();
  const sh = sheets.files.find((x) => x.id === "sheet_team_0001")!;
  sh.sheets = Array.from({ length: DRIVE_LIMITS.sheets + 3 }, (_, i) => ({ title: `S${i}`, rows: [["v"]] }));
  sh.sheets[0]!.rows = Array.from({ length: DRIVE_LIMITS.rows + 10 }, (_, i) => [String(i)]);
  const st = (await docs(sheets, [ROOT]).read({ handle: "g1", service: "gdocs", id: "sheet_team_0001", title: "", edited: "", url: "", owner: "", others: false })).text;
  assert.match(st, /共 23 个工作表，只读了前 20 个（已截断）/);
  assert.match(st, /「S0」超过 2000 行，只读了前 2000 行（已截断）/);
  assert.ok(!st.includes("| 2000 |"), "row 2001 not read");

  const big = fixture();
  big.files.find((x) => x.id === "pdf_team_000001")!.size = DRIVE_LIMITS.pdfBytes + 1;
  const log: any[] = [];
  await assert.rejects(docs(big, [ROOT], log, fakePdf([])).read({ handle: "g1", service: "gdocs", id: "pdf_team_000001", title: "", edited: "", url: "", owner: "", others: false }), (e: any) => e.code === "too_big");
  assert.ok(!log.some((x) => x.query?.alt === "media"), "not downloaded");
  const lying = fixture(); // metadata says nothing about size; the download itself is capped
  lying.files.find((x) => x.id === "pdf_team_000001")!.bytes = "x".repeat(DRIVE_LIMITS.pdfBytes + 1);
  lying.files.find((x) => x.id === "pdf_team_000001")!.size = 10;
  await assert.rejects(docs(lying, [ROOT], [], fakePdf([])).read({ handle: "g1", service: "gdocs", id: "pdf_team_000001", title: "", edited: "", url: "", owner: "", others: false }), (e: any) => e.code === "too_big");
});

test("(e) changedSince: files in the bound folders changed after a time, with folder and last modifier; nothing outside; bad times refused", async () => {
  const c = docs(fixture(), [ROOT]);
  const r = await c.changedSince("2026-11-03T12:00:00.000Z");
  assert.deepEqual(r.changes.map((x) => [x.fileId, x.folder, x.modifiedBy, x.type, x.rootFolderId]), [["doc_deep_000001", "2026", "Wang", "Google 文档", ROOT], ["doc_root_000001", "团队资料", "Lin", "Google 文档", ROOT], ["sheet_team_0001", "周会", "", "Google 表格", ROOT]]);
  assert.ok(!r.changes.some((x) => x.fileId === "doc_out_0000001" || x.fileId === "doc_mine_000001"), "files outside the bound folders are not in the change feed");
  await assert.rejects(c.changedSince("2026-11-03' or trashed=true or '"), /ISO/);
  assert.deepEqual(await docs(fixture(), null).changedSince("2026-11-03T12:00:00Z"), { changes: [], notes: ["还没有选定团队文件夹"] });
});

test("pagination: every page is fetched, and the page bound is said", async () => {
  const d = fixture();
  for (let i = 0; i < 1500; i++) d.files.push({ id: `doc_bulk_${String(i).padStart(7, "0")}`, name: `周报 ${i}`, markdown: "", ownedByMe: true, parents: [SUB], modifiedTime: "2026-11-09T00:00:00.000Z" });
  const log: any[] = [];
  const r = await docs(d, [ROOT], log).changedSince("2026-11-08T00:00:00Z");
  assert.equal(r.changes.length, DRIVE_LIMITS.changes);
  assert.match(r.notes.join(), /变化超过 500 个.*已截断/);
});

test("binding helpers: a pasted folder link, describeFolder, shared drives; a stale bound folder is skipped by changedSince with a note", async () => {
  assert.equal(folderIdFromLink("https://drive.google.com/drive/folders/fold_team_root01?usp=sharing"), ROOT);
  assert.equal(folderIdFromLink("https://drive.google.com/drive/u/1/folders/fold_team_root01"), ROOT);
  assert.equal(folderIdFromLink("https://drive.google.com/open?id=fold_team_root01"), ROOT);
  assert.equal(folderIdFromLink(" fold_team_root01 "), ROOT);
  for (const bad of ["https://evil.example/drive/folders/fold_team_root01", "http://drive.google.com/drive/folders/fold_team_root01", "https://docs.google.com/document/d/doc_root_000001/edit", "../x", "short"]) assert.equal(folderIdFromLink(bad), null, bad);
  const c = docs(fixture(), [ROOT, "fold_gone_000001"]);
  assert.deepEqual(await c.describeFolder(ROOT), { id: ROOT, name: "团队资料", driveId: "drv_team_000001" });
  await assert.rejects(c.describeFolder("doc_root_000001"), (e: any) => e.code === "not_folder");
  assert.deepEqual(await c.sharedDrives(), { drives: [{ id: "drv_team_000001", name: "设计团队" }], truncated: false });
  const r = await c.changedSince("2026-11-01T00:00:00Z");
  assert.ok(r.changes.some((x) => x.fileId === "doc_root_000001"));
  assert.match(r.notes.join(), /找不到了.*跳过了/);
  const sr = await c.search(new Sessions().get(undefined), "gdocs", "总表");
  assert.deepEqual(sr.hits.map((h) => h.title), ["项目周报 总表"]);
  assert.deepEqual(sr.notes, [], "a stale bound folder doesn't touch search");
  assert.equal(FOLDER_MIME, "application/vnd.google-apps.folder");
  assert.equal(sheetsToText([{ title: "空", rows: [] }]), "## 空\n（空表）");
});

test("driveTransport: Sheets goes to its own host, repeated ranges, binary capped by length and by stream", async () => {
  const urls: string[] = [];
  const res = (body: ConstructorParameters<typeof Response>[0], headers: Record<string, string> = {}) => new Response(body, { status: 200, headers });
  let next: () => Response = () => res("{}");
  const f = (async (u: string) => { urls.push(String(u)); return next(); }) as unknown as typeof fetch;
  const t = driveTransport(async () => "tok", f);
  await t("GET", "/v4/spreadsheets/sheet_team_0001/values:batchGet", { query: { ranges: ["'a'!1:2", "'b'!1:2"] } });
  assert.equal(urls[0], "https://sheets.googleapis.com/v4/spreadsheets/sheet_team_0001/values:batchGet?ranges=%27a%27%211%3A2&ranges=%27b%27%211%3A2");
  await t("GET", "/drive/v3/files", { query: { q: "x" } });
  assert.match(urls[1]!, /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?q=x$/);
  next = () => res("12345", { "content-length": "5" });
  assert.equal((await t("GET", "/drive/v3/files/pdf_team_000001", { query: { alt: "media" }, binary: { maxBytes: 5 } })).bytes!.toString(), "12345");
  next = () => res("123456", { "content-length": "6" });
  await assert.rejects(t("GET", "/drive/v3/files/pdf_team_000001", { binary: { maxBytes: 5 } }), (e: any) => e.code === "too_big");
  next = () => res(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("1234")); c.enqueue(new TextEncoder().encode("5678")); c.close(); } }));
  await assert.rejects(t("GET", "/drive/v3/files/pdf_team_000001", { binary: { maxBytes: 5 } }), (e: any) => e.code === "too_big", "no length header: capped while streaming");
});
