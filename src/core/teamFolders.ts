import { readStore, updateStore, type StoreOpts } from "./jsonFile";

// docs/gohan/16 §5, §13 B20 (S9): the Drive team folders she bound, by pasting a link on /connections, and the
// project card (a wiki page slug) each one is bound to. Optional since F6 (author, 2026-11-11): Drive search and read
// cover her whole account and never look at this list; it only feeds the project cards' "who changed what lately". `<dataDir>/cloud/team-folders.json`, a top-level array, written
// atomically. The nightly job (S8) reads the same file: changes in a folder become `projectId = drive:<folderId>` and
// land on the bound card. The field names are shared with S8 — don't rename them without telling the coordinator.
//
// A bound slug whose page is gone (deleted or renamed) counts as NOT bound: shown as such, never an error, never
// silently re-bound to another card (coordinator, 2026-11-10).

export interface TeamFolder {
  id: string;
  name: string;
  /** the shared drive it lives on; null = her own My Drive */
  driveId: string | null;
  /** the project card's wiki slug; null = not bound */
  project: string | null;
  addedAt: string;
}

const isStrOrNull = (x: unknown) => x === null || typeof x === "string";
export function validTeamFolders(x: unknown): x is TeamFolder[] {
  return Array.isArray(x) && x.every((f) => !!f && typeof f === "object" && typeof f.id === "string" && typeof f.name === "string"
    && isStrOrNull(f.driveId) && isStrOrNull(f.project) && typeof f.addedAt === "string");
}
const OPTS: StoreOpts<TeamFolder[]> = { name: "团队文件夹", guard: validTeamFolders, fallback: () => [], mode: 0o600 };

/** The card a folder is bound to, or null when it isn't bound or the card no longer exists. */
export function boundProject(f: Pick<TeamFolder, "project">, projectSlugs: ReadonlySet<string>): string | null {
  return f.project && projectSlugs.has(f.project) ? f.project : null;
}

/** The store. The server is the only writer; every write replaces the in-memory copy. */
export class TeamFolders {
  private list: TeamFolder[] = [];
  private err: Error | null = null;
  constructor(readonly file: string) {}

  /** Read the file (at start). A broken file is kept as an error: writes are refused so the nightly job's record is never overwritten. */
  async load(): Promise<TeamFolder[]> {
    try { this.list = await readStore(this.file, OPTS); this.err = null; }
    catch (e) { this.list = []; this.err = e as Error; }
    return this.list;
  }
  /** The bound folder ids (sync, always the latest written). */
  ids(): string[] { return this.list.map((f) => f.id); }
  all(): TeamFolder[] { return this.list.map((f) => ({ ...f })); }
  /** why the record can't be used (shown on the page; editing the bindings is refused meanwhile), or null */
  error(): string | null { return this.err ? this.err.message : null; }

  private async write(fn: (cur: TeamFolder[]) => TeamFolder[]): Promise<TeamFolder[]> {
    if (this.err) throw this.err;
    this.list = await updateStore(this.file, OPTS, fn);
    return this.all();
  }
  /** Add a checked folder (CloudDocs.describeFolder). Adding one already there changes nothing. */
  add(f: { id: string; name: string; driveId: string | null }, now = new Date()): Promise<TeamFolder[]> {
    return this.write((cur) => cur.some((x) => x.id === f.id) ? cur : [...cur, { id: f.id, name: f.name, driveId: f.driveId, project: null, addedAt: now.toISOString() }]);
  }
  remove(id: string): Promise<TeamFolder[]> { return this.write((cur) => cur.filter((x) => x.id !== id)); }
  /** Bind to a card (the caller checks the slug is a project page) or unbind with null. */
  bind(id: string, project: string | null): Promise<TeamFolder[]> {
    return this.write((cur) => {
      if (!cur.some((x) => x.id === id)) throw new Error("没有这个文件夹");
      return cur.map((x) => (x.id === id ? { ...x, project } : x));
    });
  }
}
