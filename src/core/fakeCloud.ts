import { promises as fs } from "node:fs";
import { CloudError, type Transport } from "./cloudDocs";

// PLAN_CLOUD_DOCS §7: a fake Notion / Drive for unit tests, the UI self-test and the simulated author
// (SP_FAKE_NOTION / SP_FAKE_GDRIVE on a data copy, like SP_FAKE_GMAIL). Only the read endpoints P1 uses.
export interface FakeNotionPage { id: string; title: string; markdown: string; created_by: string; last_edited_by?: string; last_edited_time?: string; public_url?: string | null; in_trash?: boolean; parent?: { type: string; page_id?: string } }
export interface FakeNotion { me: string; workspace: string; users?: Record<string, string>; pages: FakeNotionPage[] }
export interface FakeDriveFile { id: string; name: string; markdown: string; ownedByMe: boolean; owner?: string; sharingUser?: string; lastModifyingMe?: boolean; lastModifier?: string; shared?: boolean; viewed?: boolean; modifiedTime?: string; version?: number; trashed?: boolean; folder?: boolean; parents?: string[];
  /** 16 §5 team folders: a type other than a Google Doc (folders: FOLDER), a shared drive, a PDF's bytes, a spreadsheet's sheets */
  mimeType?: string; drive?: string; bytes?: string; size?: number; sheets?: { title: string; rows: string[][]; type?: string }[] }
export interface FakeDrive { files: FakeDriveFile[]; drives?: { id: string; name: string }[] }
const FOLDER = "application/vnd.google-apps.folder", DOC = "application/vnd.google-apps.document";
const mimeOf = (x: FakeDriveFile) => x.mimeType ?? (x.folder ? FOLDER : DOC);
const unq = (s: string) => s.replace(/\\(.)/g, "$1");
/** Only the clause shapes cloudDocs builds: in parents (or-ed), mimeType = / != (or-ed), trashed, modifiedTime >, fullText/name contains. */
function matches(x: FakeDriveFile, q: string): boolean {
  const parents = [...q.matchAll(/'((?:\\.|[^'\\])*)' in parents/g)].map((m) => unq(m[1]!));
  if (parents.length && !(x.parents ?? []).some((p) => parents.includes(p))) return false;
  const want = [...q.matchAll(/mimeType\s*=\s*'([^']+)'/g)].map((m) => m[1]!);
  if (want.length ? !want.includes(mimeOf(x)) : mimeOf(x) === FOLDER) return false;
  if (/trashed\s*=\s*false/.test(q) && x.trashed) return false;
  const since = q.match(/modifiedTime > '([^']+)'/);
  if (since && !((x.modifiedTime ?? "2026-11-01T10:00:00.000Z") > since[1]!)) return false;
  const m = q.match(/fullText contains '((?:\\.|[^'\\])*)'/);
  const word = m ? unq(m[1]!).toLowerCase() : "";
  return !word || x.name.toLowerCase().includes(word) || x.markdown.toLowerCase().includes(word);
}
const allDrives = (o: { query?: Record<string, string | string[]> }) => o.query?.supportsAllDrives === "true";

const ok = (v: unknown) => ({ status: 200, text: typeof v === "string" ? v : JSON.stringify(v) });
const missing = { status: 404, text: "{}" };

export function fakeNotionTransport(f: FakeNotion, calls: string[] = []): Transport {
  let seq = 0;
  return async (method, p, o) => {
    calls.push(`${method} ${p}`);
    if (method === "GET" && p === "/v1/users/me") return ok({ object: "user", type: "bot", name: "Jarvis", bot: { owner: { type: "user", user: { id: f.me } }, workspace_name: f.workspace } });
    let m = p.match(/^\/v1\/users\/(.+)$/);
    if (method === "GET" && m) return f.users?.[m[1]!] ? ok({ id: m[1], name: f.users[m[1]!] }) : missing;
    if (method === "POST" && p === "/v1/search") {
      const q = String((o.body as any)?.query ?? "").toLowerCase();
      const res = f.pages.filter((x) => !q || x.title.toLowerCase().includes(q)).sort((a, b) => (b.last_edited_time ?? "2026-11-01T10:00:00.000Z").localeCompare(a.last_edited_time ?? "2026-11-01T10:00:00.000Z"));
      return ok({ results: res.map(page), has_more: false });
    }
    m = p.match(/^\/v1\/pages\/([^/]+)(\/markdown)?$/);
    if (method === "GET" && m) {
      const pg = f.pages.find((x) => x.id === m![1]);
      if (!pg) return missing;
      return ok(m[2] ? { object: "page_markdown", id: pg.id, markdown: pg.markdown, truncated: false, unknown_block_ids: [] } : page(pg));
    }
    // P2 writes (what the exporter does; the guard decides whether it may)
    if (method === "POST" && p === "/v1/pages") {
      const b = o.body as any;
      const id = `bbbbbbbb-0000-0000-0000-${String(++seq).padStart(12, "0")}`;
      const title = String(b?.properties?.title?.title?.[0]?.text?.content ?? "");
      f.pages.push({ id, title, markdown: String(b?.markdown ?? "").replace(/\n{2,}/g, "\n"), created_by: f.me, last_edited_time: new Date().toISOString(), parent: b?.parent });
      return ok(page(f.pages[f.pages.length - 1]!));
    }
    if (method === "PATCH" && m && m[2]) {
      const pg = f.pages.find((x) => x.id === m![1]);
      if (!pg) return missing;
      pg.markdown = String((o.body as any)?.replace_content?.new_str ?? "").replace(/\n{2,}/g, "\n"); // Notion drops blank lines (P0)
      return ok({ object: "page_markdown", id: pg.id });
    }
    if (method === "PATCH" && m) {
      const pg = f.pages.find((x) => x.id === m![1]);
      if (!pg) return missing;
      if ((o.body as any)?.in_trash) pg.in_trash = true;
      return ok(page(pg));
    }
    return { status: 400, text: JSON.stringify({ message: `fake: ${method} ${p}` }) };
  };
  function page(x: FakeNotionPage) {
    return { object: "page", id: x.id, url: `https://www.notion.so/${x.id.replace(/-/g, "")}`, public_url: x.public_url ?? null, in_trash: !!x.in_trash, created_by: { id: x.created_by }, last_edited_by: { id: x.last_edited_by ?? x.created_by }, last_edited_time: x.last_edited_time ?? "2026-11-01T10:00:00.000Z", parent: x.parent ?? { type: "workspace", workspace: true }, properties: { title: { type: "title", title: [{ plain_text: x.title }] } } };
  }
}

/** Parses only the query shapes cloudDocs builds: `fullText contains '…' or name contains '…'`. */
export function fakeDriveTransport(f: FakeDrive, calls: string[] = []): Transport {
  let seq = 0;
  return async (method, p, o) => {
    calls.push(`${method} ${p}${o.query?.q ? " q=" + o.query.q : ""}`);
    if (method === "GET" && p === "/drive/v3/files") {
      const q = String(o.query?.q ?? "");
      // like Drive: shared-drive items only with supportsAllDrives + includeItemsFromAllDrives
      const files = f.files.filter((x) => (!x.drive || (allDrives(o) && o.query?.includeItemsFromAllDrives === "true")) && !x.trashed && matches(x, q))
        .sort((a, b) => (b.modifiedTime ?? "2026-11-01T10:00:00.000Z").localeCompare(a.modifiedTime ?? "2026-11-01T10:00:00.000Z"))
        .map((x) => ({ id: x.id, name: x.name, ...(o.query?.fields?.includes("mimeType") ? { mimeType: mimeOf(x), parents: x.parents ?? [] } : {}), modifiedTime: x.modifiedTime ?? "2026-11-01T10:00:00.000Z", ownedByMe: x.ownedByMe, owners: [{ displayName: x.ownedByMe ? "我" : x.owner ?? "别人" }], lastModifyingUser: { me: x.lastModifyingMe ?? x.ownedByMe, displayName: x.lastModifier ?? "" }, ...(x.sharingUser ? { sharingUser: { displayName: x.sharingUser } } : {}), shared: !!x.shared, ...(x.viewed === false ? {} : { viewedByMeTime: "2026-10-30T10:00:00.000Z" }), webViewLink: `https://docs.google.com/document/d/${x.id}/edit` }));
      const size = Number(o.query?.pageSize) || 100, from = Number(o.query?.pageToken ?? 0);
      return ok({ files: files.slice(from, from + size), ...(from + size < files.length ? { nextPageToken: String(from + size) } : {}) });
    }
    if (method === "GET" && p === "/drive/v3/drives") return ok({ drives: f.drives ?? [] });
    const sh = p.match(/^\/v4\/spreadsheets\/([^/]+?)(\/values:batchGet)?$/);
    if (method === "GET" && sh) {
      const x = f.files.find((y) => y.id === sh[1] && y.sheets);
      if (!x) return missing;
      if (!sh[2]) return ok({ sheets: x.sheets!.map((t) => ({ properties: { title: t.title, sheetType: t.type ?? "GRID", gridProperties: { rowCount: Math.max(1000, t.rows.length) } } })) });
      const ranges = ([] as string[]).concat(o.query?.ranges ?? []);
      return ok({ valueRanges: ranges.map((r) => {
        const m = r.match(/^'((?:''|[^'])*)'!(\d+):(\d+)$/)!;
        const t = x.sheets!.find((y) => y.title === m[1]!.replace(/''/g, "'"))!;
        return { range: r, values: t.rows.slice(Number(m[2]) - 1, Number(m[3])) };
      }) });
    }
    const m = p.match(/^\/drive\/v3\/files\/([^/]+)\/export$/);
    if (method === "GET" && m) { const x = f.files.find((y) => y.id === m[1]); return x ? ok(x.markdown) : missing; }
    // PLAN_IMPROVE 1.4: ids chosen before the create (Drive's generateIds) — a re-create with the same id is a 409
    if (method === "GET" && p === "/drive/v3/files/generateIds") return ok({ ids: [`gen${String(++seq).padStart(11, "0")}`] });
    const g = p.match(/^\/(upload\/)?drive\/v3\/files(?:\/([^/]+))?$/);
    if (g) {
      const x = g[2] ? f.files.find((y) => y.id === g[2]) : undefined;
      if (method === "GET" && x && x.drive && !allDrives(o)) return missing; // a shared-drive file without supportsAllDrives
      if (method === "GET" && x && o.query?.alt === "media") {
        const bytes = Buffer.from(x.bytes ?? x.markdown);
        const max = (o as any).binary?.maxBytes;
        if (max && bytes.length > max) throw new CloudError("too_big", "fake: too big");
        return { status: 200, text: "", bytes };
      }
      if (method === "GET" && x && String(o.query?.fields ?? "").includes("mimeType")) return ok({ id: x.id, name: x.name, mimeType: mimeOf(x), parents: x.parents ?? [], trashed: !!x.trashed, modifiedTime: x.modifiedTime ?? "2026-11-01T10:00:00.000Z", ownedByMe: x.ownedByMe, lastModifyingUser: { me: x.lastModifyingMe ?? x.ownedByMe, displayName: x.lastModifier ?? "" }, webViewLink: `https://docs.google.com/document/d/${x.id}/edit`, ...(x.drive ? { driveId: x.drive } : {}), ...(x.size !== undefined ? { size: String(x.size) } : x.bytes ? { size: String(Buffer.byteLength(x.bytes)) } : {}) });
      if (method === "GET" && x) { x.version = (x.version ?? 1) + 1; return ok({ id: x.id, version: String(x.version), modifiedTime: x.modifiedTime ?? "2026-11-01T10:00:00.000Z", trashed: !!x.trashed, shared: !!x.shared, webViewLink: `https://docs.google.com/document/d/${x.id}/edit` }); } // Drive's version rises without edits
      if (method === "POST" && !g[1]) { const want = (o.body as any)?.id; if (want && f.files.some((y) => y.id === want)) return { status: 409, text: JSON.stringify({ error: { message: "A file already exists with the provided ID." } }) }; const id = want || `fold${String(++seq).padStart(10, "0")}`; f.files.push({ id, name: String((o.body as any)?.name), markdown: "", ownedByMe: true, folder: true, version: 1 }); return ok({ id }); }
      if (method === "POST" && g[1]) {
        const raw = String(o.raw?.body ?? "");
        const meta = JSON.parse(raw.split("\r\n\r\n")[1]!.split("\r\n--")[0]!);
        const md = raw.split("\r\n\r\n")[2]!.replace(/\r\n--[^\r\n]*--$/, "");
        if (meta.id && f.files.some((y) => y.id === meta.id)) return { status: 409, text: JSON.stringify({ error: { message: "A file already exists with the provided ID." } }) };
        const id = meta.id || `doc_new_${String(++seq).padStart(8, "0")}`;
        f.files.push({ id, name: meta.name, markdown: md, ownedByMe: true, version: 4, parents: meta.parents, modifiedTime: new Date(Date.now() + seq).toISOString() });
        return ok({ id, version: "4", webViewLink: `https://docs.google.com/document/d/${id}/edit` });
      }
      if (method === "PATCH" && g[1] && x) { x.markdown = String(o.raw?.body ?? ""); x.version = (x.version ?? 1) + 2; x.modifiedTime = new Date(Date.now() + ++seq * 1000).toISOString(); return ok({ version: String(x.version) }); }
      if (method === "PATCH" && x) { if ((o.body as any)?.trashed) x.trashed = true; return ok({ trashed: !!x.trashed }); }
      if (g[2] && !x) return missing;
    }
    return { status: 400, text: JSON.stringify({ error: { message: `fake: ${method} ${p}` } }) };
  };
}

export async function fakeCloudFrom(file: string): Promise<{ notion?: FakeNotion; drive?: FakeDrive }> {
  return JSON.parse(await fs.readFile(file, "utf8"));
}
