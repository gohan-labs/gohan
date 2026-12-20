import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Sessions, taint } from "../src/core/actions";
import { CloudDocs, searchAllowed } from "../src/core/cloudDocs";
import { fakeDriveTransport, type FakeDrive, type FakeDriveFile } from "../src/core/fakeCloud";
import { TeamFolders, boundProject, validTeamFolders } from "../src/core/teamFolders";

// docs/gohan/16 §5, §13 B20 (S9), F6: the optional team folders, their project-card binding, and what CloudDocs does with
// them (only the nightly change feed — search and read ignore them). Synthetic data only.
const ROOT = "fold_team_root01", SUB = "fold_team_sub0001", DEEP = "fold_team_deep001", OTHER = "fold_other_root1";
function fixture(): FakeDrive {
  const f = (x: Partial<FakeDriveFile> & { id: string; name: string }): FakeDriveFile => ({ markdown: "", ownedByMe: false, owner: "Lin", ...x });
  return { files: [
    f({ id: ROOT, name: "团队资料", folder: true, drive: "drv_team_000001" }),
    f({ id: SUB, name: "周会", folder: true, parents: [ROOT], drive: "drv_team_000001" }),
    f({ id: DEEP, name: "2026", folder: true, parents: [SUB], drive: "drv_team_000001" }),
    f({ id: OTHER, name: "市场部", folder: true }),
    f({ id: "doc_root_000001", name: "周报 总表", markdown: "本周上线。", parents: [ROOT], drive: "drv_team_000001", lastModifier: "Lin", modifiedTime: "2026-11-05T10:00:00.000Z" }),
    f({ id: "doc_deep_000001", name: "周报 第 45 周", markdown: "评审通过。", parents: [DEEP], drive: "drv_team_000001", lastModifier: "Wang", modifiedTime: "2026-11-06T10:00:00.000Z" }),
    f({ id: "doc_other_00001", name: "周报 市场", markdown: "市场部的", parents: [OTHER], modifiedTime: "2026-11-07T10:00:00.000Z" }),
  ] };
}
async function tmpStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-s9-"));
  return { dir, store: new TeamFolders(path.join(dir, "cloud", "team-folders.json")) };
}

test("the record: add (once), bind, unbind, remove — written to team-folders.json as a top-level array", async () => {
  const { dir, store } = await tmpStore();
  assert.deepEqual(await store.load(), []);
  await store.add({ id: ROOT, name: "团队资料", driveId: "drv_team_000001" }, new Date("2026-11-10T09:00:00Z"));
  await store.add({ id: ROOT, name: "团队资料", driveId: "drv_team_000001" });
  await store.add({ id: OTHER, name: "市场部", driveId: null });
  assert.deepEqual(store.ids(), [ROOT, OTHER]);
  await store.bind(ROOT, "gohan");
  const disk = JSON.parse(await fs.readFile(path.join(dir, "cloud", "team-folders.json"), "utf8"));
  assert.ok(validTeamFolders(disk));
  assert.deepEqual(disk[0], { id: ROOT, name: "团队资料", driveId: "drv_team_000001", project: "gohan", addedAt: "2026-11-10T09:00:00.000Z" });
  assert.equal((await fs.stat(path.join(dir, "cloud", "team-folders.json"))).mode & 0o777, 0o600);
  await store.bind(ROOT, null);
  assert.equal(store.all()[0]!.project, null);
  await assert.rejects(store.bind("fold_nothere_0001", "gohan"));
  await store.remove(ROOT);
  assert.deepEqual(store.ids(), [OTHER]);
  // a second reader (the nightly job) sees the same thing
  const again = new TeamFolders(store.file);
  assert.deepEqual((await again.load()).map((f) => f.id), [OTHER]);
});

test("a bound card that no longer exists counts as not bound (never an error, never re-bound)", () => {
  const slugs = new Set(["gohan", "website"]);
  assert.equal(boundProject({ project: "gohan" }, slugs), "gohan");
  assert.equal(boundProject({ project: "renamed-away" }, slugs), null);
  assert.equal(boundProject({ project: null }, slugs), null);
});

test("a broken record: the store refuses writes and says why (the nightly job's file is never overwritten)", async () => {
  const { dir, store } = await tmpStore();
  await fs.mkdir(path.join(dir, "cloud"), { recursive: true });
  await fs.writeFile(store.file, "{not json");
  await store.load();
  assert.deepEqual(store.ids(), []);
  assert.match(store.error() ?? "", /团队文件夹/);
  await assert.rejects(store.add({ id: ROOT, name: "x", driveId: null }));
  assert.equal(await fs.readFile(store.file, "utf8"), "{not json"); // left untouched
});

test("binding or removing folders never changes search or read (F6): the whole account either way", async () => {
  const { store } = await tmpStore();
  await store.load();
  const cloud = new CloudDocs(() => ({ drive: fakeDriveTransport(fixture()), driveFolders: () => store.ids() }));
  const s = new Sessions().get("t");
  const titles = async () => (await cloud.search(s, "gdocs", "周报")).hits.map((h) => h.title).sort();
  const none = await titles();
  assert.deepEqual(none, ["周报 市场", "周报 总表", "周报 第 45 周"]);
  await store.add({ id: ROOT, name: "团队资料", driveId: "drv_team_000001" });
  assert.deepEqual(await titles(), none, "bound to ROOT: 周报 市场 (outside it) is still found");
  const market = (await cloud.search(s, "gdocs", "市场")).hits[0]!;
  assert.equal((await cloud.read(market)).text, "市场部的");
  await store.remove(ROOT);
  assert.deepEqual(await titles(), none);
});

test("a broken record doesn't block Drive search (it only blocks editing the bindings)", async () => {
  const { dir, store } = await tmpStore();
  await fs.mkdir(path.join(dir, "cloud"), { recursive: true });
  await fs.writeFile(store.file, "{not json");
  await store.load();
  const cloud = new CloudDocs(() => ({ drive: fakeDriveTransport(fixture()), driveFolders: () => store.ids() }));
  assert.equal((await cloud.search(new Sessions().get("t"), "gdocs", "周报")).hits.length, 3);
});

test("(e) changedSince: a change deep in a sub-folder carries the BOUND top-level folder as rootFolderId", async () => {
  const cloud = new CloudDocs(() => ({ drive: fakeDriveTransport(fixture()), driveFolders: () => [ROOT, OTHER] }));
  const r = await cloud.changedSince("2026-11-01T00:00:00.000Z");
  const by = Object.fromEntries(r.changes.map((c) => [c.fileId, c]));
  assert.equal(by["doc_deep_000001"]!.folderId, DEEP);
  assert.equal(by["doc_deep_000001"]!.rootFolderId, ROOT);
  assert.equal(by["doc_root_000001"]!.rootFolderId, ROOT);
  assert.equal(by["doc_other_00001"]!.rootFolderId, OTHER);
});

test("a tainted session may search team documents when the author names them (团队资料), not otherwise", () => {
  const s = new Sessions().get("t");
  taint(s, "test: read someone's page");
  assert.equal(searchAllowed("", "gdocs", s, "看看团队资料里最新的"), true);
  assert.equal(searchAllowed("", "gdocs", s, "看看团队的文件夹"), true);
  assert.equal(searchAllowed("", "gdocs", s, "随便看看"), false);
});
