import { redactText } from "./redaction";

// PLAN_DEMO_FIXES §3 Fix 3 + §8 #1 #7 #8 — a table change shown as CELLS on the merge card, not two 2 KB CSV lines.
//   Rows are keyed by the first column (the tracker's `id`); keys must be unique on both sides, otherwise null
//   (the card falls back to the plain diff — no row-index guessing). Header change → null too.
//   Deterministic output (the card preview is hashed).

/** RFC 4180: quoted fields with commas / quotes / newlines, BOM, CRLF. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export interface Hunk { op: "insert" | "delete" | "replace"; was: string; now: string; /** the text just before it */ context: string }
export interface CellChange { column: string; kind: "prepend" | "append" | "edit" | "replace"; before: string; after: string; inserted?: string; /** edit: every changed place in a long cell */ hunks?: Hunk[] }

export interface TableDiff {
  path: string; keyColumn: string;
  added: { key: string; label: string }[]; removed: { key: string; label: string }[];
  changed: { key: string; label: string; cells: CellChange[] }[];
}

function keyed(rows: string[][], header: string[]): Map<string, Record<string, string>> | null {
  const m = new Map<string, Record<string, string>>();
  for (const r of rows) {
    const k = r[0] ?? "";
    if (!k || m.has(k)) return null;
    m.set(k, Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
  }
  return m;
}
const red = (s: string) => redactText(s).redacted;
function labelOf(key: string, r: Record<string, string>): string {
  const c = (r.company ?? "").trim(), role = (r.role ?? "").trim();
  return c ? (role ? `${c} · ${role}` : c) : key;
}
const LONG = 80; // shorter cells are shown whole: 「Applied」→「Rejected」, not 「Appli」→「Reject」
/** Words, spaces and separators (|| ，。) as tokens — CJK runs stay whole between punctuation. */
const tokens = (s: string) => s.split(/(\s+|\|\||[，。；、,;])/).filter((t) => t !== "");
/** Word-level LCS diff → hunks (the overall-acceptance run: a cell changed in TWO places, shown as one 600-char replace). */
export function wordHunks(before: string, after: string): Hunk[] {
  const a = tokens(before), b = tokens(after), n = a.length, m = b.length;
  if (n * m > 4_000_000) return [{ op: "replace", was: before, now: after, context: "" }];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const hunks: Hunk[] = []; let i = 0, j = 0, done = "";
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { done += a[i]; i++; j++; continue; }
    let was = "", now = "";
    while ((i < n || j < m) && !(i < n && j < m && a[i] === b[j])) {
      if (j < m && (i >= n || L[i]![j + 1]! >= L[i + 1]![j]!)) now += b[j++]; else was += a[i++];
    }
    const w = was.trim(), v = now.trim();
    if (w || v) hunks.push({ op: !w ? "insert" : !v ? "delete" : "replace", was: w, now: v, context: done.slice(-40) });
    done += was;
  }
  return hunks;
}
export function cellChange(column: string, before: string, after: string): CellChange {
  if (before && after.startsWith(before)) return { column, kind: "append", before, after, inserted: after.slice(before.length) };
  if (before && after.endsWith(before)) return { column, kind: "prepend", before, after, inserted: after.slice(0, after.length - before.length) };
  if (Math.max(before.length, after.length) <= LONG || !before || !after) return { column, kind: "replace", before, after };
  return { column, kind: "edit", before, after, hunks: wordHunks(before, after) };
}

export function tableDiff(path: string, beforeText: string, afterText: string): TableDiff | null {
  const a = parseCsv(beforeText), b = parseCsv(afterText);
  if (!a.length || !b.length) return null;
  const ha = a[0]!, hb = b[0]!;
  if (ha.length !== hb.length || ha.some((h, i) => h !== hb[i])) return null;
  const ka = keyed(a.slice(1), ha), kb = keyed(b.slice(1), hb);
  if (!ka || !kb) return null;
  const out: TableDiff = { path, keyColumn: ha[0]!, added: [], removed: [], changed: [] };
  for (const [k, r] of kb) {
    const o = ka.get(k);
    if (!o) { out.added.push({ key: red(k), label: red(labelOf(k, r)) }); continue; }
    const cells = ha.filter((h) => o[h] !== r[h]).map((h) => cellChange(h, red(o[h]!), red(r[h]!)));
    if (cells.length) out.changed.push({ key: red(k), label: red(labelOf(k, r)), cells });
  }
  for (const [k, r] of ka) if (!kb.has(k)) out.removed.push({ key: red(k), label: red(labelOf(k, r)) });
  return out;
}

const clamp = (s: string, n = 300) => { const t = s.replace(/\s+/g, " ").trim(); return [...t].length > n ? [...t].slice(0, n - 1).join("") + "…" : t; };
export function describeCell(c: CellChange): string {
  if (c.kind === "prepend") return `${c.column}：开头新增「${clamp(c.inserted!)}」`;
  if (c.kind === "append") return `${c.column}：末尾新增「${clamp(c.inserted!)}」`;
  if (c.kind === "edit") {
    const hs = c.hunks!, shown = hs.slice(0, 6);
    const line = (h: Hunk) => {
      const at = h.context.trim() ? `（接在「…${clamp(h.context, 40)}」后面）` : "（在开头）";
      return h.op === "insert" ? `新增「${clamp(h.now)}」${at}` : h.op === "delete" ? `删掉「${clamp(h.was)}」${at}` : `「${clamp(h.was)}」改成「${clamp(h.now)}」${at}`;
    };
    const head = `${c.column}：${hs.length > 1 ? `${hs.length} 处改动` : line(hs[0]!)}`;
    return hs.length > 1 ? [head, ...shown.map((h) => `  · ${line(h)}`), ...(hs.length > 6 ? [`  · …还有 ${hs.length - 6} 处`] : [])].join("\n    ") : head;
  }
  if (!c.before) return `${c.column}：新填「${clamp(c.after)}」`;
  if (!c.after) return `${c.column}：清空（原来是「${clamp(c.before)}」）`;
  return `${c.column}：「${clamp(c.before)}」→「${clamp(c.after)}」`;
}
/** The lines for one table, at most `maxRows` rows (the rest counted). */
export function describeTable(t: TableDiff, maxRows = 20): string[] {
  const n = t.changed.length + t.added.length + t.removed.length;
  const lines = [`${t.path} · ${n} 行有改动`];
  let shown = 0;
  const name = (r: { key: string; label: string }) => (r.label === r.key ? r.key : `${r.label}（${r.key}）`);
  for (const r of t.changed) {
    if (shown++ >= maxRows) break;
    lines.push(`  ${name(r)}`, ...r.cells.map((c) => `    ${describeCell(c)}`));
  }
  for (const r of t.added) { if (shown++ >= maxRows) break; lines.push(`  新增一行：${name(r)}`); }
  for (const r of t.removed) { if (shown++ >= maxRows) break; lines.push(`  删除一行：${name(r)}`); }
  if (n > maxRows) lines.push(`  …还有 ${n - maxRows} 行（完整差异在任务卡片里）`);
  return lines;
}
