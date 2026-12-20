import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

// Local JSON records shared by two processes — the server (author edits) and the nightly job
// (pipeline writes) — so (PLAN_M4_2 §6, review B1):
//   - writes are ATOMIC (temp file + rename): a crash never leaves a half file;
//   - a CORRUPT file throws instead of reading as "missing" (which once meant "overwrite it");
//   - one cross-process lock per store; re-entrant inside a process, stale only if its pid is dead.

export async function writeJsonAtomic(file: string, data: unknown, mode?: number) {
  await fs.mkdir(path.dirname(file), { recursive: true, ...(mode ? { mode: 0o700 } : {}) });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", ...(mode ? { mode } : {}) });
  await fs.rename(tmp, file);
}

/** ENOENT → null; a corrupt file THROWS (never treated as "missing" and overwritten). */
export async function readJsonStrict<T>(file: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e: any) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`corrupt JSON: ${file} — left untouched`);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

// PLAN_IMPROVE §12.2 (1.5, F01): the old in-process re-entrancy was a process-wide map — while A held the lock ANY other async
// chain entered without waiting, and A's release removed the lock under it (6/10 concurrent writes kept). Now:
//   - own callers queue FIFO per lock file in front of the cross-process file lock;
//   - re-entry only for the holder's OWN async chain (an AsyncLocalStorage token), and only while it holds;
//   - release waits for nested calls still running, then deactivates the token (a leaked continuation re-queues);
//   - a stale lock is taken over under an exclusive `.takeover` marker, re-checked first — never a lock someone just took.
interface Token { active: boolean; inflight: number; idle: (() => void) | null }
const als = new AsyncLocalStorage<Map<string, Token>>();
const queues = new Map<string, Promise<void>>();

export class LockBusy extends Error {}

async function acquireFile(lockFile: string, deadline: number) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      const fh = await fs.open(lockFile, "wx");
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      await fh.close();
      return;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const st = await fs.stat(lockFile).catch(() => null);
      if (!st) continue; // released meanwhile — try again
      const owner = await readJsonStrict<{ pid: number }>(lockFile).catch(() => null);
      // an empty/unreadable lock is usually one being written RIGHT NOW (open "wx" → write pid): only treat it as
      // abandoned once it is old — stealing it caused lost updates (scenario run 2026-10-30)
      if ((owner && !alive(owner.pid)) || (!owner && Date.now() - st.mtimeMs > 2000)) {
        // take over under a separate exclusive marker, re-checking that the lock is STILL the one judged stale —
        // never move or remove a lock another contender has just taken (three-contender race, 1.5)
        const marker = `${lockFile}.takeover`;
        const got = await fs.open(marker, "wx").then(async (fh) => { await fh.close(); return true; }, () => false);
        if (got) {
          try {
            const now = await fs.stat(lockFile).catch(() => null);
            if (now && now.ino === st.ino && now.mtimeMs === st.mtimeMs) await fs.rm(lockFile, { force: true });
          } finally {
            await fs.rm(marker, { force: true });
          }
        } else {
          const ms = await fs.stat(marker).catch(() => null);
          if (ms && Date.now() - ms.mtimeMs > 5000) await fs.rm(marker, { force: true }); // a taker that died mid-takeover
          await new Promise((r) => setTimeout(r, 20));
        }
        continue;
      }
      if (Date.now() >= deadline) throw new LockBusy(`busy: ${lockFile} held by pid ${owner?.pid ?? "?"}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Exclusive lock across processes AND across async chains of this process. `waitMs` bounds the wait (queue + file). */
export async function withFileLock<T>(lockFile: string, fn: () => Promise<T>, waitMs = 10_000): Promise<T> {
  const tok = als.getStore()?.get(lockFile);
  if (tok?.active) {
    // the holder's own chain (nested, or work it scheduled while holding)
    tok.inflight++;
    try {
      return await fn();
    } finally {
      tok.inflight--;
      if (!tok.inflight) tok.idle?.();
    }
  }
  const deadline = Date.now() + waitMs;
  const prev = queues.get(lockFile) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => (done = r));
  const tail = prev.then(() => mine); // the next waiter waits for prev AND me — a timed-out waiter never lets it in early
  queues.set(lockFile, tail);
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = await Promise.race([prev.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()))))]);
    clearTimeout(timer);
    if (!ready) throw new LockBusy(`busy: ${lockFile} (queued in this process)`);
    await acquireFile(lockFile, deadline);
    const token: Token = { active: true, inflight: 0, idle: null };
    const map = new Map(als.getStore() ?? []);
    map.set(lockFile, token);
    try {
      return await als.run(map, fn);
    } finally {
      if (token.inflight) await new Promise<void>((r) => (token.idle = r)); // nested calls still running
      token.active = false;
      await fs.rm(lockFile, { force: true });
    }
  } finally {
    done();
    if (queues.get(lockFile) === tail) queues.delete(lockFile);
  }
}

// ---- PLAN_IMPROVE §12.3 (1.1, F19): stores that gate an outward or irreversible effect ----
// A store that can't be parsed (or has the wrong shape) is NEVER read as empty and overwritten: a `<file>.broken` marker
// is written (no content in it) and every read refuses until the author repairs it (WP1b) — the marker survives restarts.
// An I/O error (EACCES, EIO, a cloud placeholder) refuses only that call, no marker: a transient error needs no repair.
export class StoreBroken extends Error {
  constructor(readonly store: string, readonly why: "parse" | "schema" | "marker") {
    super(`${store}的记录文件读不了（文件没动）——修好之前相关的操作不会做`);
    this.name = "StoreBroken";
  }
}
export class StoreUnreadable extends Error {
  constructor(readonly store: string, readonly code: string) {
    super(`${store}的记录文件这会儿读不到（${code}）——这次没做，稍后再试`);
    this.name = "StoreUnreadable";
  }
}
/** Transient failures have no marker on disk, but must stay visible until a successful read. */
const readFailures = new Map<string, { store: string; code: string }>();
export const storeReadFailures = () => new Map(readFailures);
export function noteStoreReadFailure(file: string, store: string, code: string) { readFailures.set(path.resolve(file), { store, code }); }
export function clearStoreReadFailure(file: string) { readFailures.delete(path.resolve(file)); }
export interface StoreOpts<T> { name: string; guard: (x: unknown) => x is T; fallback: () => T; /** file mode (private stores: 0o600) */ mode?: number }
const markerOf = (file: string) => `${file}.broken`;
async function markBroken(file: string, why: "parse" | "schema") {
  await fs.writeFile(markerOf(file), JSON.stringify({ at: new Date().toISOString(), why }), { mode: 0o600 }).catch(() => {});
}
/** ENOENT → fallback; parse / schema error → marker + StoreBroken; other read errors → StoreUnreadable (no marker). */
export async function readStore<T>(file: string, o: StoreOpts<T>): Promise<T> {
  if (await fs.access(markerOf(file)).then(() => true, () => false)) throw new StoreBroken(o.name, "marker");
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") { clearStoreReadFailure(file); return o.fallback(); }
    noteStoreReadFailure(file, o.name, String(e?.code ?? "read error"));
    throw new StoreUnreadable(o.name, String(e?.code ?? "read error"));
  }
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    await markBroken(file, "parse");
    throw new StoreBroken(o.name, "parse");
  }
  if (!o.guard(v)) {
    await markBroken(file, "schema");
    throw new StoreBroken(o.name, "schema");
  }
  clearStoreReadFailure(file);
  return v;
}
/** A transaction: under the store's lock, read (strict) → mutate → validate → atomic write. Returns the new value. */
export function updateStore<T>(file: string, o: StoreOpts<T>, fn: (cur: T) => T | Promise<T>): Promise<T> {
  return withFileLock(`${file}.lock`, async () => {
    const next = await fn(await readStore(file, o));
    if (!o.guard(next)) throw new Error(`${o.name}: refusing to save a value of the wrong shape`);
    await writeJsonAtomic(file, next, o.mode);
    return next;
  });
}
/** Every broken marker under a directory (for health / the hint). */
export async function brokenStores(dir: string): Promise<{ file: string; at: string; why: string }[]> {
  const out: { file: string; at: string; why: string }[] = [];
  const walk = async (d: string, rel: string) => {
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) await walk(path.join(d, e.name), path.join(rel, e.name));
      else if (e.name.endsWith(".broken")) {
        const m = await readJsonStrict<{ at: string; why: string }>(path.join(d, e.name)).catch(() => null);
        out.push({ file: path.join(rel, e.name.slice(0, -".broken".length)), at: m?.at ?? "", why: m?.why ?? "" });
      }
    }
  };
  await walk(dir, "");
  return out;
}

/** PLAN_IMPROVE §13.4 — the repair protocol, under the store's lock: (1) COPY the bad bytes to `<file>.corrupt-<time>`;
 * (2) build the salvage (+ the store's fence); (3) write it atomically; (4) remove the `.broken` marker LAST — every reader
 * refuses until then, and a crash anywhere leaves the store broken and the repair repeatable. A file fixed by hand is
 * re-validated: a non-effect store just loses its marker; an effect store (`fence`) still gets its fence. */
export function repairStore<T>(file: string, opts: StoreOpts<T>, salvage: (parsed: unknown, raw: string | null) => T,
  o: { fence?: (v: T) => T; onStep?: (step: "copied" | "written" | "unmarked") => Promise<void> } = {}): Promise<{ handFixed: boolean; corruptCopy: string }> {
  return withFileLock(`${file}.lock`, async () => {
    let raw: string | null = null;
    try { raw = await fs.readFile(file, "utf8"); } catch (e: any) { if (e?.code !== "ENOENT") throw new StoreUnreadable(opts.name, String(e?.code ?? "read error")); }
    let parsed: unknown, parseOk = false;
    if (raw != null) { try { parsed = JSON.parse(raw); parseOk = true; } catch { /* salvage from nothing */ } }
    const valid = raw != null && parseOk && opts.guard(parsed);
    if (valid && !o.fence) { await fs.rm(markerOf(file), { force: true }); return { handFixed: true, corruptCopy: "" }; }
    let corruptCopy = "";
    if (raw != null) {
      corruptCopy = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.writeFile(corruptCopy, raw, { mode: 0o600 });
    }
    await o.onStep?.("copied");
    let next = valid ? (parsed as T) : salvage(parseOk ? parsed : undefined, raw);
    if (o.fence) next = o.fence(next);
    if (!opts.guard(next)) throw new Error(`${opts.name}: the repaired value has the wrong shape`);
    await writeJsonAtomic(file, next, opts.mode);
    await o.onStep?.("written");
    await fs.rm(markerOf(file), { force: true });
    await o.onStep?.("unmarked");
    return { handFixed: valid, corruptCopy };
  });
}
