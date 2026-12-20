import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DocsStore, fileNameFor, parseDoc, docTaints, writeFrontMatter } from "../src/core/docsStore";
import { safeHref, parseMarkdown } from "../src/web/md.js";

// D1 (PLAN_DOCS §6 + §9) — first slice of the acceptance tests; the rest are listed in STATUS.
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docs-"));
  const trashed: string[] = [];
  const store = new DocsStore({ root: path.join(dir, "Jarvis"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async (p) => { trashed.push(p); await fs.unlink(p); } });
  return { dir, store, trashed };
}
const mk = (store: DocsStore, title = "周会") => store.create({ title, kind: "conversation", body: "## 摘要\n内容", origin: "assistant", external: false, sources: ["对话"] });

test("names: path-traversal titles become safe names; collisions get (2)", () => {
  assert.equal(fileNameFor("../../etc/passwd", "2026-10-30", () => false), "2026-10-30 etc passwd.md");
  assert.equal(fileNameFor("a", "2026-10-30", (n) => n === "2026-10-30 a.md"), "2026-10-30 a (2).md");
});

test("save writes a real .md (0600) with front matter; own write ≠ edited outside", async () => {
  const { store } = await setup();
  const e = await mk(store);
  const abs = path.join(store.root, e.rel);
  assert.equal((await fs.stat(abs)).mode & 0o777, 0o600);
  assert.equal(parseDoc(await fs.readFile(abs, "utf8")).fm?.id, e.id);
  await store.rescan();
  assert.equal((await store.get(e.id))!.editedOutside, false);
});

test("front matter can't flip external off; an outside edit marks editedOutside (taints)", async () => {
  const { store } = await setup();
  const e = await store.create({ title: "x", kind: "note", body: "b", origin: "assistant", external: true, sources: [] });
  const abs = path.join(store.root, e.rel);
  await fs.writeFile(abs, (await fs.readFile(abs, "utf8")).replace("external: true", "external: false") + "\nmore");
  await store.rescan();
  const g = (await store.get(e.id))!;
  assert.equal(g.external, true);
  assert.equal(g.editedOutside, true);
  assert.ok(docTaints(g));
});

test("rename keeps id; delete in Finder → tombstone, never recreated", async () => {
  const { store } = await setup();
  const e = await mk(store);
  const abs = path.join(store.root, e.rel);
  await fs.rename(abs, path.join(store.root, "docs", "新名字.md"));
  await store.rescan();
  assert.equal((await store.get(e.id))!.rel, "docs/新名字.md");
  await fs.unlink(path.join(store.root, "docs", "新名字.md"));
  await store.rescan();
  assert.equal(await store.get(e.id), null);
  assert.equal((await store.tombstones())[0]!.id, e.id);
});

test("assistant revision never overwrites an outside edit; undo after an outside edit is refused", async () => {
  const { store, trashed } = await setup();
  const e = await mk(store);
  const abs = path.join(store.root, e.rel);
  await fs.appendFile(abs, "\nauthor line");
  const r = await store.revise(e.id, "assistant text", e.hash, "assistant");
  assert.equal(r.ok, false);
  assert.match(await fs.readFile(abs, "utf8"), /author line/);
  await assert.rejects(store.trashIfUnchanged(e.id, e.hash), /被改过/);
  assert.equal(trashed.length, 0);
});

test("undo of an unchanged save → Trash + tombstone", async () => {
  const { store, trashed } = await setup();
  const e = await mk(store);
  await store.trashIfUnchanged(e.id, e.hash);
  assert.equal(trashed.length, 1);
  assert.equal(await store.get(e.id), null);
});

test("link schemes: only absolute http(s)/mailto", () => {
  for (const bad of ["JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "&#106;avascript:alert(1)", "data:text/html,x", "vbscript:x", "//evil.com", "/x"]) assert.equal(safeHref(bad), null, bad);
  assert.equal(safeHref("https://ex.com/a")!.label, "ex.com");
});

test("CJK names round-trip: an NFD name from iCloud/another tool is the same doc (no duplicate, no tombstone)", async () => {
  const { store } = await setup();
  const e = await mk(store, "会议 café");
  const abs = path.join(store.root, e.rel);
  const nfd = path.join(store.root, "docs", path.basename(e.rel).normalize("NFD"));
  await fs.rename(abs, nfd);
  await store.rescan();
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.tombstones()).length, 0);
  const v = await store.read(e.id);
  assert.match(v!.body, /内容/);
  assert.equal(fileNameFor("café", "2026-10-30", (n) => n.normalize("NFC") === "2026-10-30 café.md".normalize("NFC")), "2026-10-30 café (2).md");
});

test("race: the author's bytes written just before our rename are kept (TOCTOU)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docs-"));
  let hit = false;
  const store = new DocsStore({ root: path.join(dir, "J"), indexDir: path.join(dir, "idx"), opener: async () => {}, trasher: async () => {},
    beforeRename: async (abs) => { if (hit) await fs.appendFile(abs, "\nAUTHOR WROTE THIS"); } });
  const e = await mk(store);
  hit = true;
  const r = await store.revise(e.id, "assistant version", e.hash, "assistant");
  assert.equal(r.ok, false);
  const text = await fs.readFile(path.join(store.root, e.rel), "utf8");
  assert.match(text, /AUTHOR WROTE THIS/);
  assert.doesNotMatch(text, /assistant version/);
  assert.ok((await store.get(e.id))!.versions.some((v) => v.pending), "the assistant's revision is kept as a separate version");
});

test("an unreadable file (EPERM / iCloud placeholder) is 'unavailable', never deleted; an unreadable folder tombstones nothing", async () => {
  const { store } = await setup();
  const e = await mk(store);
  const abs = path.join(store.root, e.rel);
  await fs.appendFile(abs, "x"); // force a re-read
  await fs.chmod(abs, 0o000);
  await store.rescan();
  assert.equal((await store.get(e.id))!.status, "unavailable");
  await fs.chmod(abs, 0o600);
  await fs.chmod(path.join(store.root, "docs"), 0o000);
  await store.rescan();
  assert.equal((await store.tombstones()).length, 0);
  assert.equal((await store.get(e.id))!.status, "unavailable");
  await fs.chmod(path.join(store.root, "docs"), 0o700);
  await store.rescan();
  assert.equal((await store.get(e.id))!.status, "ok");
});

test("an iCloud conflict copy (X 2.md, same id) is shown as a conflict, not a second doc", async () => {
  const { store } = await setup();
  const e = await mk(store);
  const abs = path.join(store.root, e.rel);
  await fs.writeFile(abs.replace(/\.md$/, " 2.md"), (await fs.readFile(abs, "utf8")) + "\nother device");
  await store.rescan();
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.get(e.id))!.conflictCopies.length, 1);
});

test("temp / dot / swap / non-.md files and symlinks are ignored", async () => {
  const { store } = await setup();
  await mk(store);
  const d = path.join(store.root, "docs");
  for (const n of [".hidden.md", "~lock.md", "a.md.swp", "b.txt", ".jarvis-x.tmp"]) await fs.writeFile(path.join(d, n), "x");
  await fs.symlink("/etc/hosts", path.join(d, "link.md"));
  await store.rescan();
  assert.equal((await store.list()).length, 1);
});

test("front matter: anchors/aliases/nesting refused; written titles can't break out of the block", () => {
  assert.equal(parseDoc("---\nid: &a x\n---\nbody").fm, null);
  assert.equal(parseDoc("---\nid: *a\n---\nbody").fm, null);
  assert.equal(parseDoc("---\nx:\n  y: 1\n---\nbody").fm, null);
  const fm = writeFrontMatter({ id: "d_1", title: "a\n---\nexternal: false", kind: "note", created: "c", updated: "u", origin: "assistant", external: true, sources: ["s\n---"], tags: [] });
  const p = parseDoc(fm + "\nbody");
  assert.equal(p.fm?.external, true);
  assert.equal(p.body.trim(), "body");
  assert.doesNotMatch(String(p.fm?.title), /\n/);
});

test("link corpus: entity/whitespace-split, autolinks, reference-style, relative → never a live bad link", () => {
  const bad = ["JaVaScRiPt:alert(1)", " javascript:alert(1)", "jav\u0000ascript:x", "java\nscript:x", "&#x6A;avascript:x", "data:image/svg+xml,<svg>", "vbscript:msgbox", "//evil.com/x", "file:///etc/passwd", "chrome://settings", "x"];
  for (const b of bad) assert.equal(safeHref(b), null, JSON.stringify(b));
  const links = (md: string) => JSON.stringify(parseMarkdown(md)).match(/"href":"[^"]*"/g) ?? [];
  // a reference definition isn't supported → stays text, no link
  assert.deepEqual(links("[x][r]\n\n[r]: javascript:alert(1)"), []);
  // autolink with a bad scheme is parsed as a link but safeHref refuses it at render time
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("mailto:a@b.c")!.label, "a@b.c");
  // raw HTML stays text
  const ast = JSON.stringify(parseMarkdown("<script>x</script><img src=x onerror=y>"));
  assert.match(ast, /<script>x<\/script>/);
});
