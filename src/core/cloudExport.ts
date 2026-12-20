import { createHash } from "node:crypto";
import { NotLinked, type ActionSpec, type Connector } from "./actions";
import { readStore, updateStore, withFileLock, type StoreOpts } from "./jsonFile";
import { docTaints, type DocsStore } from "./docsStore";
import { CloudError, SERVICE_LABEL, type Service, type Transport } from "./cloudDocs";

// PLAN_CLOUD_DOCS P2 (§3, §4.3–§4.4, §5, §11) — export one of the assistant's docs to the author's Notion / Google
// Docs. The local file stays the source of truth. Writes go only to things this app made, recorded in
// data/cloud/exports.json: a private 「Jarvis」 page / folder and one page / Doc per local doc. The model names a LOCAL
// doc; the target comes from the index — an id seen while reading can never become a write target.

export const NOTION_MAX = 500 * 1024;
export const DRIVE_MAX = 5 * 1024 * 1024;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NID = "[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}";
const GID = "[A-Za-z0-9_-]{10,200}";

export interface ExportRec { id: string; url: string; /** Notion: sha of the Markdown read back right after our write; Drive: `modifiedTime` (Drive's `version` can rise with no edit) */ mark: string; at: string; body: string; prev?: string; created: string }
export interface ExportIndex { parents: Partial<Record<Service, string>>; docs: Record<string, Partial<Record<Service, ExportRec>>>;
  /** PLAN_IMPROVE 1.4: creates in flight / of unknown outcome — key `<svc>:parent` or `<svc>:doc:<docId>`; consulted before every create */
  pending?: Record<string, PendingCreate>;
  /** PLAN_IMPROVE 13.4 (B3): after a repair — a document without a record needs the author's tick on its first export */
  repairedAt?: string;
  /** after a repair: services whose 「Jarvis」 parent record was lost — never re-created automatically */
  needParent?: Service[] }
export interface PendingCreate { state: "creating" | "unknown"; at: string; /** Drive: the id chosen before the create */ genId?: string; title?: string }

// PLAN_IMPROVE 1.1 (F19): the index is the write guard's memory ("only pages this app made", the one Jarvis parent) — a
// file that can't be parsed is never read as empty (that meant a second top-level page and pages we can't update / undo)
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
export const EXPORTS: StoreOpts<ExportIndex> = { name: "导出记录", mode: 0o600, fallback: () => ({ parents: {}, docs: {} }),
  guard: (x): x is ExportIndex => isObj(x) && (x.parents === undefined || isObj(x.parents)) && (x.pending === undefined || isObj(x.pending)) && (x.docs === undefined || (isObj(x.docs) && Object.values(x.docs).every((d) => isObj(d) && Object.values(d).every((r: any) => isObj(r) && typeof r.id === "string")))) };
export class ExportStore {
  constructor(private readonly file: string) {}
  async load(): Promise<ExportIndex> {
    const j = await readStore(this.file, EXPORTS);
    return { parents: j.parents ?? {}, docs: j.docs ?? {}, ...(j.pending && Object.keys(j.pending).length ? { pending: j.pending } : {}),
      ...(j.repairedAt ? { repairedAt: j.repairedAt } : {}), ...(j.needParent?.length ? { needParent: j.needParent } : {}) };
  }
  fileName() { return this.file; }
  async save(ix: ExportIndex) { await updateStore(this.file, EXPORTS, () => ix); }
  /** load → change → save as one transaction (the store's lock — cross-process, re-entrant for its own chain) */
  serial<T>(fn: () => Promise<T>): Promise<T> { return withFileLock(`${this.file}.lock`, fn); }
}

// ---- the write guard (§4.3): which writes exist at all, and only on what we made ----
export type WriteReq = { method: string; path: string; json?: any; meta?: any };
export function writeAllowed(svc: Service, r: WriteReq, ix: ExportIndex): string | null {
  const ours = new Set(Object.values(ix.docs).map((d) => d[svc]?.id).filter(Boolean) as string[]);
  if (svc === "notion") {
    if (r.method === "POST" && r.path === "/v1/pages") {
      const parent = r.json?.parent;
      if (parent?.type === "workspace") return ix.parents.notion ? "the Jarvis page exists — no second top-level page" : null;
      if (parent?.type === "page_id" && parent.page_id === ix.parents.notion) return null;
      return "a new page only under the Jarvis page";
    }
    let m = r.path.match(new RegExp(`^/v1/pages/(${NID})/markdown$`));
    if (r.method === "PATCH" && m) {
      if (!ours.has(m[1]!)) return "only pages this app made";
      if (r.json?.type !== "replace_content" || r.json?.replace_content?.allow_deleting_content) return "only replace_content, never deleting child pages";
      return null;
    }
    m = r.path.match(new RegExp(`^/v1/pages/(${NID})$`));
    if (r.method === "PATCH" && m) {
      if (!ours.has(m[1]!)) return "only pages this app made";
      return Object.keys(r.json ?? {}).join() === "in_trash" ? null : "only moving our page to the trash";
    }
    return `${r.method} ${r.path} is not a write this app does`;
  }
  if (r.method === "POST" && r.path === "/drive/v3/files") {
    if (ix.parents.gdocs) return "the Jarvis folder exists";
    return r.json?.mimeType === "application/vnd.google-apps.folder" && !r.json?.parents ? null : "only the Jarvis folder";
  }
  if (r.method === "POST" && r.path === "/upload/drive/v3/files") {
    const p = r.meta?.parents;
    return Array.isArray(p) && p.length === 1 && p[0] === ix.parents.gdocs && r.meta?.mimeType === "application/vnd.google-apps.document" ? null : "a new Doc only in the Jarvis folder";
  }
  let m = r.path.match(new RegExp(`^/upload/drive/v3/files/(${GID})$`));
  if (r.method === "PATCH" && m) return ours.has(m[1]!) ? null : "only Docs this app made";
  m = r.path.match(new RegExp(`^/drive/v3/files/(${GID})$`));
  if (r.method === "PATCH" && m) {
    if (!ours.has(m[1]!)) return "only Docs this app made";
    return Object.keys(r.json ?? {}).join() === "trashed" && r.json.trashed === true ? null : "only moving our Doc to the trash";
  }
  return `${r.method} ${r.path} is not a write this app does`;
}

// ---- the body that leaves the Mac (§4.4): no front matter; one 「来自 Gohan」 line (+ the source for web docs) ----
export function exportBody(o: { title: string; body: string; kind: string; sources: string[]; updated: string }): string {
  const day = (o.updated || new Date().toISOString()).slice(0, 10);
  const src = o.kind === "web" && o.sources[0] ? `\n来源：${o.sources[0]}` : "";
  return `来自 Gohan · 文档 · ${day}${src}\n\n${o.body.replace(/^\s*---\n[\s\S]*?\n---\n?/, "").trim()}\n`;
}

// ---- the two services ----
type Remote = { exists: boolean; mark: string; open: boolean; why: string[] };
async function req(t: Transport, method: string, p: string, o: { query?: Record<string, string>; body?: unknown; raw?: { body: string; contentType: string }; signal?: AbortSignal } = {}): Promise<{ status: number; text: string; json: any }> {
  const r = await t(method, p, o as any);
  let json: any = null;
  try { json = r.text ? JSON.parse(r.text) : null; } catch { json = null; }
  if (r.status === 401) throw new CloudError("auth", "连接失效了，要重新连接");
  if (r.status === 429) throw new CloudError("rate", "请求太快了，过一会儿再试");
  return { ...r, json };
}
const must = (r: { status: number; text: string }, what: string) => { if (r.status >= 400) throw new CloudError("http", `${what}没成功（${r.status}）`); };

/** PLAN_IMPROVE 1.4: after a restart — a Drive create left "creating" is looked up by its pre-chosen id (adopted if it
 * exists, cleared if not); a Notion one can't be looked up → unknown (the author looks). */
export async function reconcileExports(ex: Exporter): Promise<{ adopted: number; unknown: number }> {
  return ex.reconcile();
}

export class Exporter {
  constructor(private readonly o: { store: ExportStore; transports: () => Partial<Record<Service, Transport | null>> }) {}
  private t(svc: Service): Transport {
    const raw = this.o.transports()[svc];
    if (!raw) throw new CloudError("auth", svc === "notion" ? "Notion 还没连接（在设置里连接）" : "导出到 Google 文档还没授权（重新连接 Google 时勾上）");
    // every write passes the guard against the CURRENT index; reads are the fixed set below
    return async (method, p, op: any) => {
      if (method !== "GET") {
        const ix = await this.o.store.load();
        const meta = op?.raw ? (() => { try { return JSON.parse(String(op.raw.body).split("\r\n\r\n")[1]!.split("\r\n--")[0]!); } catch { return null; } })() : undefined;
        const why = writeAllowed(svc, { method, path: p, json: op?.body, meta }, ix);
        if (why) throw new CloudError("not_allowed", why);
      } else if (!(svc === "notion" ? new RegExp(`^/v1/pages/${NID}(/markdown)?$`) : new RegExp(`^/drive/v3/files/${GID}$`)).test(p)) throw new CloudError("not_allowed", `GET ${p}`);
      return raw(method, p, op);
    };
  }

  /** The state of one of OUR pages / Docs right now (exists, our mark, shared / public). */
  async remote(svc: Service, id: string, signal?: AbortSignal): Promise<Remote> {
    const t = this.t(svc);
    if (svc === "notion") {
      const m = await req(t, "GET", `/v1/pages/${id}`, { signal });
      if (m.status === 404 || m.json?.in_trash) return { exists: false, mark: "", open: false, why: [] };
      must(m, "读 Notion 页面");
      const md = await req(t, "GET", `/v1/pages/${id}/markdown`, { signal });
      must(md, "读 Notion 页面");
      const why = m.json?.public_url ? ["这一页已经公开发布到网上"] : [];
      return { exists: true, mark: sha(String(md.json?.markdown ?? "")), open: why.length > 0, why };
    }
    const f = await req(t, "GET", `/drive/v3/files/${id}`, { query: { fields: "modifiedTime,trashed,shared,webViewLink" }, signal });
    if (f.status === 404 || f.json?.trashed) return { exists: false, mark: "", open: false, why: [] };
    must(f, "读 Google 文档");
    const why = f.json?.shared ? ["这篇 Google 文档已经共享给别人"] : [];
    return { exists: true, mark: String(f.json?.modifiedTime ?? ""), open: why.length > 0, why };
  }
  /** Our 「Jarvis」 parent: missing / still private / now shared or moved (review #4, #10). */
  async parent(svc: Service, signal?: AbortSignal): Promise<{ id: string | null; gone: boolean; why: string[] }> {
    const ix = await this.o.store.load();
    const id = ix.parents[svc];
    if (!id) return { id: null, gone: false, why: [] };
    const t = this.t(svc);
    if (svc === "notion") {
      const m = await req(t, "GET", `/v1/pages/${id}`, { signal });
      if (m.status === 404 || m.json?.in_trash) return { id, gone: true, why: [] };
      must(m, "读 Notion 的 Jarvis 页");
      const why: string[] = [];
      if (m.json?.public_url) why.push("Notion 里的「Jarvis」页已经公开发布到网上");
      if (m.json?.parent && m.json.parent.type !== "workspace") why.push("Notion 里的「Jarvis」页被移到了别的地方（可能是团队空间）");
      return { id, gone: false, why };
    }
    const f = await req(t, "GET", `/drive/v3/files/${id}`, { query: { fields: "trashed,shared" }, signal });
    if (f.status === 404 || f.json?.trashed) return { id, gone: true, why: [] };
    must(f, "读 Google 的 Jarvis 文件夹");
    return { id, gone: false, why: f.json?.shared ? ["Google 云端硬盘里的「Jarvis」文件夹已经共享给别人"] : [] };
  }

  // ---- PLAN_IMPROVE 1.4 (F15, F16): creates that can't happen twice ----
  private queues = new Map<string, Promise<unknown>>();
  /** one first export per document and per parent at a time (parent creation included) */
  private one<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.queues.set(key, tail);
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return run;
  }
  private async setPending(key: string, v: PendingCreate | null) {
    await this.o.store.serial(async () => {
      const x = await this.o.store.load();
      const p = { ...(x.pending ?? {}) };
      if (v) p[key] = v; else delete p[key];
      if (Object.keys(p).length) x.pending = p; else delete x.pending;
      await this.o.store.save(x);
    });
  }
  /** an outcome we can't know: kept until the author looks (「我看过了」) */
  private async unknown(key: string, cur: PendingCreate, what: string): Promise<never> {
    await this.setPending(key, { ...cur, state: "unknown" });
    throw Object.assign(new CloudError("unknown", `不确定${what}有没有建成——先去看一下，看过了点「我看过了」，免得建两个`), { outcome: "unknown" });
  }
  private async refuseIfUnknown(key: string, what: string) {
    if ((await this.o.store.load()).pending?.[key]?.state === "unknown") throw new CloudError("unknown", `上次${what}时不确定建没建成——先去看一下，看过了点「我看过了」`);
  }
  /** Drive: an id chosen BEFORE the create, so a re-create can't make a second file (409 = it was made) */
  private async generateId(svc: "gdocs", signal?: AbortSignal): Promise<string> {
    const r = await req(this.t(svc), "GET", "/drive/v3/files/generateIds", { query: { count: "1", space: "drive", type: "files" }, signal });
    must(r, "向 Google 云端硬盘要一个编号");
    const id = String(r.json?.ids?.[0] ?? "");
    if (!new RegExp(`^${GID}$`).test(id)) throw new CloudError("http", "没拿到 Google 云端硬盘的编号");
    return id;
  }
  /** A create that may be retried: nothing left (definite) → failed; 4xx → failed; timeout / drop / 5xx → once more (Drive,
   * same id) or unknown (Notion). Returns the created json (Drive: read back when the re-create says it exists). */
  private async create(svc: Service, key: string, cur: PendingCreate, what: string, send: () => Promise<{ status: number; text: string; json: any }>, signal?: AbortSignal): Promise<any> {
    const definite = (e: any) => e instanceof CloudError || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(e?.cause?.code);
    for (let attempt = 0; attempt < (svc === "gdocs" ? 2 : 1); attempt++) {
      let r: { status: number; text: string; json: any };
      try { r = await send(); }
      catch (e: any) {
        if (definite(e)) { await this.setPending(key, null); throw e; }
        continue; // ambiguous
      }
      if (svc === "gdocs" && r.status === 409 && cur.genId) { // "a file already exists with the provided ID": our earlier try made it
        const g = await req(this.t(svc), "GET", `/drive/v3/files/${cur.genId}`, { query: { fields: "id,webViewLink,trashed" }, signal });
        if (g.status === 200 && !g.json?.trashed) return { id: cur.genId, webViewLink: g.json?.webViewLink };
      }
      if (r.status >= 500) continue; // may have been accepted
      if (r.status >= 400) { await this.setPending(key, null); must(r, what); }
      return r.json;
    }
    return this.unknown(key, cur, what);
  }

  private async ensureParent(svc: Service, signal?: AbortSignal): Promise<string> {
    return this.one(`${svc}:parent`, async () => {
      const ix = await this.o.store.load();
      // 13.4 (B3): a parent record lost in a repair is never re-created on its own — the author pastes it (or says none)
      if (ix.needParent?.includes(svc)) throw new CloudError("parent_lost", `${SERVICE_LABEL[svc]}里「Jarvis」${svc === "notion" ? "页" : "文件夹"}的记录丢了——先在设置里贴一下它的链接（或说那边没有），不会自动再建一个`);
      const have = ix.parents[svc];
      if (have) {
        // a deleted / trashed parent used to be a dead end: clear it and make a new one
        const alive = await this.parent(svc, signal).then((p) => !p.gone, () => true);
        if (alive) return have;
        await this.o.store.serial(async () => { const x = await this.o.store.load(); if (x.parents[svc] === have) delete x.parents[svc]; await this.o.store.save(x); });
      }
      const key = `${svc}:parent`;
      await this.refuseIfUnknown(key, "建「Jarvis」页");
      const t = this.t(svc);
      const cur: PendingCreate = { state: "creating", at: new Date().toISOString(), title: "Jarvis", ...(svc === "gdocs" ? { genId: await this.generateId("gdocs", signal) } : {}) };
      await this.setPending(key, cur); // BEFORE the request
      const json = svc === "notion"
        ? await this.create(svc, key, cur, "「Jarvis」页", () => req(t, "POST", "/v1/pages", { body: { parent: { type: "workspace", workspace: true }, properties: { title: { title: [{ text: { content: "Jarvis" } }] } }, markdown: "助理导出的文档放在这里。这一页只有你能看到。" }, signal }), signal)
        : await this.create(svc, key, cur, "「Jarvis」文件夹", () => req(t, "POST", "/drive/v3/files", { body: { id: cur.genId, name: "Jarvis", mimeType: "application/vnd.google-apps.folder" }, signal }), signal);
      const id = String(json?.id ?? "");
      if (!id) throw new CloudError("http", "建父页面没成功");
      await this.o.store.serial(async () => { const x = await this.o.store.load(); x.parents[svc] = id; if (x.pending) { delete x.pending[key]; if (!Object.keys(x.pending).length) delete x.pending; } await this.o.store.save(x); });
      return id;
    });
  }
  private async readBack(svc: Service, id: string, signal?: AbortSignal): Promise<string> {
    return (await this.remote(svc, id, signal)).mark;
  }

  /** Create (new) or replace (ours) and record the mark read back right after. One at a time per document (1.4). */
  write(svc: Service, docId: string, title: string, body: string, expect: string | null, signal?: AbortSignal): Promise<{ rec: ExportRec; created: boolean; prev?: ExportRec }> {
    return this.one(`${svc}:doc:${docId}`, () => this.writeNow(svc, docId, title, body, expect, signal));
  }
  private async writeNow(svc: Service, docId: string, title: string, body: string, expect: string | null, signal?: AbortSignal): Promise<{ rec: ExportRec; created: boolean; prev?: ExportRec }> {
    const ix = await this.o.store.load();
    const old = ix.docs[docId]?.[svc];
    const t = this.t(svc);
    let created = false;
    let id = old?.id ?? "", url = old?.url ?? "";
    if (old) {
      const now = await this.remote(svc, old.id, signal);
      if (expect !== null && now.exists && now.mark !== expect) throw new CloudError("changed", `${SERVICE_LABEL[svc]}里那一页刚才又被改过了，这次没有更新——再说一次，我重新给你看卡片`);
      if (!now.exists) id = ""; // gone → a fresh create (never a PATCH of a missing page — 1.4)
    }
    if (!id) {
      const key = `${svc}:doc:${docId}`;
      await this.refuseIfUnknown(key, `导出「${title}」`);
      const parent = await this.ensureParent(svc, signal);
      const cur: PendingCreate = { state: "creating", at: new Date().toISOString(), title, ...(svc === "gdocs" ? { genId: await this.generateId("gdocs", signal) } : {}) };
      await this.setPending(key, cur); // BEFORE the request
      let json: any;
      if (svc === "notion") {
        json = await this.create(svc, key, cur, `「${title}」这一页`, () => req(t, "POST", "/v1/pages", { body: { parent: { type: "page_id", page_id: parent }, properties: { title: { title: [{ text: { content: title } }] } }, markdown: body }, signal }), signal);
        id = String(json?.id ?? ""); url = String(json?.url ?? "");
      } else {
        const b = "jv" + Date.now().toString(36);
        const meta = { id: cur.genId, name: title, mimeType: "application/vnd.google-apps.document", parents: [parent] };
        const raw = { contentType: `multipart/related; boundary=${b}`, body: `--${b}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\ncontent-type: text/markdown; charset=UTF-8\r\n\r\n${body}\r\n--${b}--` };
        json = await this.create(svc, key, cur, `「${title}」这篇文档`, () => req(t, "POST", "/upload/drive/v3/files", { query: { uploadType: "multipart", fields: "id,version,webViewLink" }, raw, signal }), signal);
        id = String(json?.id ?? ""); url = String(json?.webViewLink ?? "");
      }
      if (!id) throw new CloudError("http", "新建没成功");
      created = true;
      // the new id is ours from now on — recorded (and the pending create closed) before anything else can fail
      await this.o.store.serial(async () => { const x = await this.o.store.load(); (x.docs[docId] ??= {})[svc] = { id, url, mark: "", at: new Date().toISOString(), body: "", created: new Date().toISOString() }; if (x.pending) { delete x.pending[key]; if (!Object.keys(x.pending).length) delete x.pending; } await this.o.store.save(x); });
    } else if (svc === "notion") {
      const r = await req(t, "PATCH", `/v1/pages/${id}/markdown`, { body: { type: "replace_content", replace_content: { new_str: body } }, signal });
      must(r, "更新 Notion 页面");
    } else {
      const r = await req(t, "PATCH", `/upload/drive/v3/files/${id}`, { query: { uploadType: "media", fields: "version" }, raw: { contentType: "text/markdown; charset=UTF-8", body }, signal });
      must(r, "更新 Google 文档");
    }
    const mark = await this.readBack(svc, id, signal).catch(() => ""); // a failed read-back doesn't hide a created page
    const rec: ExportRec = { id, url, mark, at: new Date().toISOString(), body, ...(old && !created ? { prev: old.body } : {}), created: created ? new Date().toISOString() : old!.created };
    await this.o.store.serial(async () => { const x = await this.o.store.load(); (x.docs[docId] ??= {})[svc] = rec; await this.o.store.save(x); });
    return { rec, created, ...(old && !created ? { prev: old } : {}) };
  }

  async reconcile(): Promise<{ adopted: number; unknown: number }> {
    const n = { adopted: 0, unknown: 0 };
    for (const [key, v] of Object.entries((await this.o.store.load()).pending ?? {})) {
      if (v.state !== "creating") continue;
      const [svc, kind, docId] = key.split(":") as [Service, string, string?];
      if (svc === "gdocs" && v.genId) {
        const g = await req(this.t(svc), "GET", `/drive/v3/files/${v.genId}`, { query: { fields: "id,webViewLink,trashed" } }).catch(() => null);
        if (g?.status === 200 && !g.json?.trashed) {
          await this.o.store.serial(async () => {
            const x = await this.o.store.load();
            if (kind === "parent") x.parents.gdocs = v.genId; else (x.docs[docId!] ??= {}).gdocs = { id: v.genId!, url: String(g.json?.webViewLink ?? ""), mark: "", at: new Date().toISOString(), body: "", created: v.at };
            delete x.pending![key]; if (!Object.keys(x.pending!).length) delete x.pending;
            await this.o.store.save(x);
          });
          n.adopted++;
        } else if (g?.status === 404) await this.setPending(key, null); // never made (nothing in flight after a restart)
        else { await this.setPending(key, { ...v, state: "unknown" }); n.unknown++; }
      } else { await this.setPending(key, { ...v, state: "unknown" }); n.unknown++; }
    }
    return n;
  }
  /** 13.4 (B3): the author gives back a lost 「Jarvis」 parent — its link (checked with one GET), or null = "there is none". */
  async restoreParent(svc: Service, link: string | null, signal?: AbortSignal) {
    let id = "";
    if (link !== null) {
      const t = this.t(svc);
      if (svc === "notion") {
        const hex = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(String(link).replace(/-/g, ""))?.[1];
        if (!hex) throw new CloudError("bad_link", "这不像一个 Notion 页面的链接");
        const h = hex.toLowerCase(), uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        const r = await req(t, "GET", `/v1/pages/${uuid}`, { signal });
        if (r.status !== 200 || r.json?.in_trash) throw new CloudError("bad_link", "Notion 里找不到这一页（或在回收站里）——请贴「Jarvis」页的链接");
        id = String(r.json?.id ?? uuid);
      } else {
        const m = /\/folders\/([A-Za-z0-9_-]{10,200})/.exec(String(link)) ?? /[?&]id=([A-Za-z0-9_-]{10,200})/.exec(String(link));
        if (!m) throw new CloudError("bad_link", "这不像一个 Google 云端硬盘文件夹的链接");
        const r = await req(t, "GET", `/drive/v3/files/${m[1]}`, { query: { fields: "id,mimeType,trashed" }, signal });
        if (r.status !== 200 || r.json?.trashed || r.json?.mimeType !== "application/vnd.google-apps.folder") throw new CloudError("bad_link", "Google 云端硬盘里找不到这个文件夹——请贴「Jarvis」文件夹的链接");
        id = m[1]!;
      }
    }
    await this.o.store.serial(async () => {
      const x = await this.o.store.load();
      if (id) x.parents[svc] = id;
      const left = (x.needParent ?? []).filter((s) => s !== svc);
      if (left.length) x.needParent = left; else delete x.needParent;
      await this.o.store.save(x);
    });
  }
  /** Creates the author has to look at (unknown outcome). */
  async openCreates(): Promise<{ key: string; svc: Service; what: "parent" | "doc"; title: string }[]> {
    const p = (await this.o.store.load()).pending ?? {};
    return Object.entries(p).filter(([, v]) => v.state === "unknown").map(([key, v]) => ({ key, svc: key.split(":")[0] as Service, what: key.includes(":doc:") ? "doc" as const : "parent" as const, title: v.title ?? "" }));
  }
  /** 「我看过了」: the author looked; the next export may create again */
  async resolveCreate(key: string) { await this.setPending(key, null); }

  /** Undo: only while the page is exactly as our last write left it. New → trash; update → our previous bytes. */
  async undo(svc: Service, docId: string, r: { created: boolean; mark: string; overwrote: boolean }, signal?: AbortSignal) {
    const ix = await this.o.store.load();
    const rec = ix.docs[docId]?.[svc];
    if (!rec) throw new CloudError("missing", "找不到这次导出的记录");
    const now = await this.remote(svc, rec.id, signal);
    if (now.exists && (now.mark !== rec.mark || rec.mark !== r.mark)) throw new CloudError("changed", `${SERVICE_LABEL[svc]}里那一页之后又被改过，没有撤销（你的改动优先）`);
    const t = this.t(svc);
    if (r.created) {
      if (now.exists) {
        const x = svc === "notion" ? await req(t, "PATCH", `/v1/pages/${rec.id}`, { body: { in_trash: true }, signal }) : await req(t, "PATCH", `/drive/v3/files/${rec.id}`, { query: { fields: "trashed" }, body: { trashed: true }, signal });
        must(x, "移到回收站");
      }
      await this.o.store.serial(async () => { const y = await this.o.store.load(); if (y.docs[docId]) delete y.docs[docId]![svc]; await this.o.store.save(y); });
      return;
    }
    if (r.overwrote) throw new CloudError("no_undo", "这次更新盖掉了你在那边的改动，只能在那边的页面历史里找回");
    if (rec.prev === undefined) throw new CloudError("no_undo", "没有上一版可以放回去");
    const back = await this.write(svc, docId, "", rec.prev, rec.mark, signal);
    await this.o.store.serial(async () => { const y = await this.o.store.load(); const z = y.docs[docId]?.[svc]; if (z) { delete z.prev; await this.o.store.save(y); } });
    void back;
  }
  index(): Promise<ExportIndex> { return this.o.store.load(); }
  async exportsOf(docId: string): Promise<Partial<Record<Service, string>>> {
    const r = (await this.o.store.load()).docs[docId] ?? {};
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v!.url]));
  }
}

// ---- the action (§5, §11): R1, raised to R2 for a first export, a remote change, a shared / public target, taint ----
type ExportIn = { doc?: string; to?: string };
export type ExportPayload = { docId: string; to: Service; title: string; body: string; mode: "create" | "update"; expect: string | null; first: boolean; changed: boolean; open: boolean; tainted: boolean };
export function exportTier(p: Pick<ExportPayload, "first" | "changed" | "open" | "tainted">): "R1" | "R2" { return p.first || p.changed || p.open || p.tainted ? "R2" : "R1"; }

export function exportConnector(deps: { docs: () => DocsStore; exporter: Exporter; available: () => Service[] }): Connector {
  const spec: ActionSpec<ExportIn, ExportPayload, { docId: string; to: Service; url: string; created: boolean; mark: string; overwrote: boolean }> = {
    name: "doc_export",
    tier: "R1",
    strict: false, // the request is at 20 strict tools; prepare() validates
    description: "Put one of the author's documents (from the documents list: its id [d_…] or title) into the author's Notion or Google Docs (to: notion | gdocs). Saying it again later updates the same page. Only when the author asks (把这篇放到 Notion / 存到 Google 文档). A card shows exactly what is sent; undoable.",
    inputSchema: { type: "object", properties: { doc: { type: "string" }, to: { type: "string", enum: ["notion", "gdocs"] } }, required: ["doc", "to"], additionalProperties: false },
    tierFor: (p) => exportTier(p),
    async prepare(input) {
      const to = input?.to === "notion" || input?.to === "gdocs" ? input.to : null;
      if (!to) throw new Error("to 只能是 notion 或 gdocs");
      if (!deps.available().includes(to)) { if (to === "gdocs") throw new NotLinked("drive", "export scope not granted — tick it when reconnecting Google"); throw new Error("Notion 还没连接（在设置里连接）"); }
      const store = deps.docs();
      const all = await store.list();
      const want = String(input?.doc ?? "").trim();
      const e = all.find((d) => d.id === want) ?? all.find((d) => d.title === want) ?? all.find((d) => want && d.title.includes(want));
      if (!e) throw new Error(`没有叫「${want}」的文档`);
      const v = await store.read(e.id);
      if (!v || v.entry.status !== "ok") throw new Error("这份文档现在读不到（可能还在从 iCloud 下载）");
      const body = exportBody({ title: e.title, body: v.body, kind: e.kind, sources: e.sources, updated: e.updated });
      const bytes = Buffer.byteLength(body);
      if (bytes > (to === "notion" ? NOTION_MAX : DRIVE_MAX)) throw new Error(`太大了（${Math.round(bytes / 1024)} KB），${to === "notion" ? "Notion 一次最多 500 KB" : "Google 一次最多 5 MB"}`);
      const ix = await deps.exporter.index();
      const rec = ix.docs[e.id]?.[to];
      const why: string[] = [];
      let mode: "create" | "update" = "create", changed = false, expect: string | null = null;
      if (rec) {
        const r = await deps.exporter.remote(to, rec.id);
        if (r.exists) { mode = "update"; expect = r.mark; changed = r.mark !== rec.mark; why.push(...r.why); }
      }
      const par = await deps.exporter.parent(to);
      if (par.gone) why.push(`${SERVICE_LABEL[to]}里的「Jarvis」${to === "notion" ? "页" : "文件夹"}不见了（删了或移走了），会新建一个`);
      why.push(...par.why);
      // 13.4 (B3): after a repair, a document with no record may already be over there — the author ticks (server-enforced)
      const repairAck = ix.repairedAt && !rec ? "我看过了，那边没有这篇" : "";
      const p: ExportPayload = { docId: e.id, to, title: e.title, body, mode, expect, first: !rec, changed, open: par.why.length > 0 || why.some((w) => /公开|共享/.test(w)), tainted: !!docTaints(v.entry) };
      const where = to === "notion" ? "Notion · 「Jarvis」页下面（只有你能看到）" : "Google 文档 · 「Jarvis」文件夹（只有你能看到）";
      const warn = [`内容会发给 ${SERVICE_LABEL[to]}，更新后旧内容仍在那边的页面历史里。`];
      if (p.changed) warn.push(`${SERVICE_LABEL[to]}里那一页在上次导出后被改过，更新会盖掉那些改动（只能在那边的历史里找回，这里不能撤销）。`);
      if (p.tainted) warn.push("这篇含网页或外来内容。");
      warn.push(...why);
      return {
        payload: p,
        preview: { title: mode === "create" ? `放到 ${SERVICE_LABEL[to]}` : `更新 ${SERVICE_LABEL[to]} 里的那一页`, fields: [{ label: "文档", value: e.title }, { label: "去哪", value: where }, { label: "方式", value: mode === "create" ? "新建一页" : "整页替换成现在的内容" }, { label: "长度", value: `${body.length} 字` }],
          body: body.slice(0, 1500) + (body.length > 1500 ? "…" : ""), warning: warn.join(" "),
          badge: p.changed ? "对外 · 会盖掉那边的改动" : mode === "create" ? "对外 · 可撤销（移到回收站）" : "对外 · 可撤销", ...(repairAck ? { ack: repairAck } : {}) },
      };
    },
    async execute(p, ctx) {
      const r = await deps.exporter.write(p.to, p.docId, p.title, p.body, p.mode === "update" ? p.expect : null, ctx.signal);
      return { docId: p.docId, to: p.to, url: r.rec.url, created: r.created, mark: r.rec.mark, overwrote: p.changed };
    },
    async undo(r) { await deps.exporter.undo(r.to, r.docId, r); },
  };
  return { id: "cloud", label: "Notion / Google 文档", actions: [spec] };
}
