import path from "node:path";
import { readStore, repairStore, StoreBroken, StoreUnreadable, withFileLock, writeJsonAtomic, type StoreOpts } from "./jsonFile";
import { ActionLog, ALWAYS } from "./actions";
import { CONSENT, type ConsentRecord } from "./sources";
import type { JsonWikiStore } from "./wikiStore";
import { KNOWN, LEDGER, MailRecords, type Ledger, type Attempt, type Known } from "./mailSend";
import { TASKS, PROJECT_CONFIGS, type AgentService, type AgentTask, type RunManifest } from "./agents";
import { DOC_INDEX } from "./docsStore";
import { WEB_BUDGET, DAILY_READS } from "./web";
import { SEARCH_BUDGET, DAILY_LIMIT } from "./search";
import { CLIP_PAIR } from "./clips";
import { CLIP_EXT, CLIP_KEY } from "./chromeClipInstall";
import { TERMINALS } from "./term";
import { GOOGLE_ACCOUNT } from "./google";
import { CalendarRecords, INVITEES, validIntent, type IntentLine } from "./gcalActions";
import { promises as fs } from "node:fs";
import { EXPORTS, type ExportIndex, type ExportStore, type PendingCreate } from "./cloudExport";

// PLAN_IMPROVE §13.4 (W1 / B2–B6) — one repair per store. Never a reset of a store that gates an outward effect: salvage
// what passes its guard, keep a fence, and make the author confirm per item where the record is gone.
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const localDay = (t = new Date()) => t.toLocaleDateString("sv-SE");

/** The mail ledger (B2, lazy fence): salvaged attempts (an `unknown` one keeps blocking its draft); a fence so every draft
 * written before now is looked up in Sent on its send card; new addresses closed for the rest of today. Works offline. */
export async function repairMailLedger(records: MailRecords, now = new Date()) {
  const opts: StoreOpts<Ledger> = LEDGER; // the SAME strict guard as every read — a file that fails it is salvaged entry by entry
  const okAttempt = (a: any): a is Attempt => isObj(a) && typeof a.id === "string" && typeof a.draftId === "string" && typeof a.status === "string" && typeof a.at === "string" && Array.isArray(a.to);
  return repairStore(records.ledgerFile(), opts, (parsed) => {
    const p = isObj(parsed) ? parsed : {};
    const attempts: Record<string, Attempt> = {};
    for (const [k, a] of Object.entries(isObj(p.attempts) ? p.attempts : {})) if (okAttempt(a)) attempts[k] = { ...a, cc: Array.isArray(a.cc) ? a.cc : [], newAddrs: Array.isArray(a.newAddrs) ? a.newAddrs : [], subject: String(a.subject ?? ""), bodyHash: String(a.bodyHash ?? "") };
    const days: Ledger["days"] = {};
    for (const [k, d] of Object.entries(isObj(p.days) ? p.days : {})) if (isObj(d) && typeof d.sent === "number" && Array.isArray(d.newAddrs)) days[k] = { sent: d.sent, newAddrs: d.newAddrs.filter((x: unknown) => typeof x === "string") };
    return { days, attempts };
  }, { fence: (l) => ({ ...l, fence: now.toISOString(), closedNewAddrsDay: localDay(now) }) });
}

/** The export index (B3): salvage parents, records and pending creates; a service whose parent record is lost is marked
 * `needParent` (never re-created on its own — the author pastes the link or says there is none); `repairedAt` makes a
 * document without a record ask for the author's tick on its first export. */
export async function repairExports(store: ExportStore, now = new Date()) {
  return repairStore(store.fileName(), EXPORTS, (parsed) => {
    const p = isObj(parsed) ? parsed : {};
    const parents: ExportIndex["parents"] = {};
    for (const s of ["notion", "gdocs"] as const) if (isObj(p.parents) && typeof p.parents[s] === "string") parents[s] = p.parents[s];
    const docs: ExportIndex["docs"] = {};
    for (const [docId, r] of Object.entries(isObj(p.docs) ? p.docs : {})) {
      if (!isObj(r)) continue;
      for (const s of ["notion", "gdocs"] as const) {
        const rec = r[s];
        if (isObj(rec) && typeof rec.id === "string" && typeof rec.url === "string") (docs[docId] ??= {})[s] = { mark: "", at: "", body: "", created: "", ...rec } as any;
      }
    }
    const pending: Record<string, PendingCreate> = {};
    for (const [k, v] of Object.entries(isObj(p.pending) ? p.pending : {})) if (isObj(v) && (v.state === "creating" || v.state === "unknown") && typeof v.at === "string") pending[k] = v as PendingCreate;
    return { parents, docs, ...(Object.keys(pending).length ? { pending } : {}) };
  }, { fence: (ix) => {
    const need = (["notion", "gdocs"] as const).filter((s) => !ix.parents[s]);
    return { ...ix, repairedAt: now.toISOString(), ...(need.length ? { needParent: need } : {}) };
  } });
}

const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
/** agents/tasks.json: salvage the parseable tasks, rebuild the rest from the run manifests (a live pid → running and
 * tailed again; a dead one → interrupted; a finished one keeps its status); no log is deleted; the SAME service reloads. */
export async function repairAgentTasks(svc: AgentService, dataDir: string) {
  const dir = path.join(dataDir, "agents");
  const manifests: RunManifest[] = [];
  const skippedManifests: string[] = [];
  const files = await fs.readdir(path.join(dir, "run")).catch((e) => {
    if (e.code === "ENOENT") return [] as string[];
    throw new StoreUnreadable("任务运行清单", String(e.code ?? "read error"));
  });
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    let raw: string;
    try { raw = await fs.readFile(path.join(dir, "run", f), "utf8"); }
    catch (e: any) { throw new StoreUnreadable("任务运行清单", String(e.code ?? "read error")); }
    let m: RunManifest;
    try { m = JSON.parse(raw); } catch { skippedManifests.push(f); continue; }
    if (m && typeof m.id === "string" && typeof m.startedAt === "number" && isObj(m.project) && typeof (m.project as any).path === "string") manifests.push(m);
    else skippedManifests.push(f);
  }
  const r = await repairStore(path.join(dir, "tasks.json"), TASKS, (parsed) => {
    const ok = (Array.isArray(parsed) ? parsed : []).filter((t: any) => TASKS.guard([t])) as AgentTask[];
    const have = new Set(ok.map((t) => t.id));
    for (const m of manifests) {
      if (have.has(m.id)) continue;
      const terminal = m.status && m.status !== "running" ? m.status : null;
      ok.push({ id: m.id, project: m.project as any, agent: m.agent ?? "claude", mode: m.mode, question: m.question ?? "（修复后恢复的任务）",
        status: terminal ?? (alive(m.pid) ? "running" : "interrupted"), ...(m.pid ? { pid: m.pid } : {}), startedAt: m.startedAt, progress: [],
        ...(m.worktree ? { worktree: m.worktree } : {}), ...(m.claudeSession ? { claudeSession: m.claudeSession } : {}), ...(m.merged ? { merged: true } : {}), ...(m.discarded ? { discarded: true } : {}) } as AgentTask);
    }
    return ok;
  });
  await svc.reload();
  return { ...r, skippedManifests };
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** The audit head: the whole log is verified; the head re-anchored to its last parseable line; the old head kept aside; an
 * author `repaired` event records it. A break in the MIDDLE is reported (integrityBreak) — the log is never rewritten. */
export async function repairAuditHead(dir: string, log: ActionLog): Promise<{ integrityBreak: boolean; problems: string[] }> {
  const v = await ActionLog.verify(dir);
  const raw = await fs.readFile(path.join(dir, "log.jsonl"), "utf8").catch(() => "");
  const lines = raw.split("\n").filter(Boolean);
  let last: { seq: number; hash: string } | null = null;
  for (let i = lines.length - 1; i >= 0 && !last; i--) { try { const e = JSON.parse(lines[i]!); if (typeof e.seq === "number" && typeof e.hash === "string") last = { seq: e.seq, hash: e.hash }; } catch { /* torn */ } }
  const headFile = path.join(dir, "head.json");
  const old = await fs.readFile(headFile, "utf8").catch(() => null);
  if (old != null) await fs.writeFile(`${headFile}.corrupt-${stamp()}`, old, { mode: 0o600 });
  await writeJsonAtomic(headFile, last ?? { seq: 0, hash: "genesis" }, 0o600);
  await fs.rm(`${headFile}.broken`, { force: true });
  const problems = v.problems.filter((p) => !/head anchor|torn last line/.test(p));
  await log.append({ sessionId: "-", connector: "-", action: "-", tier: "-", event: "repaired", by: "author",
    detail: `head re-anchored at seq ${last?.seq ?? 0}${old != null ? " (the old head kept aside)" : ""}${problems.length ? `; integrity break: ${problems.slice(0, 3).join("; ")}` : ""}` });
  return { integrityBreak: problems.length > 0, problems };
}

/** Consent (B6): the latest decision per project replayed from consent-audit.jsonl (labels / paths from a parseable copy). */
export async function repairConsent(dataDir: string) {
  const audit = (await fs.readFile(path.join(dataDir, "consent-audit.jsonl"), "utf8").catch(() => "")).split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
  return repairStore(path.join(dataDir, "consent.json"), CONSENT, (parsed) => {
    const old = isObj(parsed) ? parsed : {};
    const out: Record<string, ConsentRecord> = {};
    for (const e of audit) for (const id of Array.isArray(e?.ids) ? e.ids : []) {
      if (typeof id !== "string" || typeof e.granted !== "boolean") continue;
      const prev = isObj(old[id]) ? old[id] : {};
      out[id] = { granted: e.granted, at: String(e.at ?? ""), label: typeof prev.label === "string" ? prev.label : id, path: typeof prev.path === "string" ? prev.path : "" } as ConsentRecord;
    }
    return out;
  });
}
/** Always-allow: back to the default (nothing runs without a card). */
export const repairAlways = (dataDir: string) => repairStore(path.join(dataDir, "actions", "always.json"), ALWAYS, () => ({}));
/** Known recipients: salvage the parseable addresses (the server then re-seeds from Sent). */
export const repairKnown = (records: MailRecords) => repairStore(path.join(records.dir, "known-recipients.json"), KNOWN, (parsed) => {
  const addrs: Known["addrs"] = {};
  for (const [a, v] of Object.entries(isObj(parsed) && isObj(parsed.addrs) ? parsed.addrs : {})) if (typeof a === "string" && a.includes("@")) addrs[a] = isObj(v) && typeof v.at === "string" ? { at: v.at } : { at: "" };
  return { addrs };
});

/** A single draft / wiki file: set aside (renamed `.corrupt-<time>`, bytes kept) — it simply disappears from the lists. */
export async function setAside(dataDir: string, key: string, wiki?: JsonWikiStore) {
  const m = /^(wiki:page|wiki:day|wiki:about|mail:draft)(?::(.+))?$/.exec(key);
  if (!m) throw new Error("unknown item");
  const safe = (x?: string) => (x && /^[^/\\]+$/.test(x) && !x.startsWith(".") ? x : null);
  const file = m[1] === "wiki:page" && safe(m[2]) ? path.join(dataDir, "wiki", "pages", `${m[2]}.json`)
    : m[1] === "wiki:day" && safe(m[2]) ? path.join(dataDir, "wiki", "days", `${m[2]}.json`)
    : m[1] === "wiki:about" ? path.join(dataDir, "wiki", "about.json")
    : m[1] === "mail:draft" && /^d_[0-9a-f]{12}$/.test(m[2] ?? "") ? path.join(dataDir, "mail", "drafts", `${m[2]}.json`) : null;
  if (!file) throw new Error("unknown item");
  const go = async () => { await fs.rename(file, `${file}.corrupt-${stamp()}`).catch((e) => { if (e?.code !== "ENOENT") throw e; }); await fs.rm(`${file}.broken`, { force: true }); };
  if (m[1]!.startsWith("wiki") && wiki) await wiki.locked(go); else await withFileLock(`${file}.lock`, go);
}

/** What is broken now and how each is repaired — a FIXED list of store paths (no walk of data/) + the wiki's own scan. */
export interface Repairable { key: string; label: string; rule: string; manual?: boolean }
export const RULES: (Repairable & { file: string })[] = [
  { key: "mail:ledger", file: "mail/send-ledger.json", label: "发信记录", rule: "救回能读的记录；修复之前写的草稿，发送前先在「已发送」里查一遍，查不到要你勾选「我在已发送里看过，没发出」；今天不能再发给新地址" },
  { key: "mail:known", file: "mail/known-recipients.json", label: "发信的已知收件人", rule: "救回能读的地址，再从「已发送」里重新收集" },
  { key: "exports", file: "cloud/exports.json", label: "导出记录", rule: "救回能读的记录；「Jarvis」页的记录丢了的话不会自动再建，要你贴一下它的链接；没有记录的文档第一次导出要你勾选确认" },
  { key: "always", file: "actions/always.json", label: "「以后这类不用问」", rule: "恢复默认：什么都不自动做，每次都出卡片" },
  { key: "audit", file: "actions/head.json", label: "操作记录", rule: "按日志最后一条完好的记录重新对齐，记一条「已修复」；日志本身不改，中间有断开会告诉你" },
  { key: "consent", file: "consent.json", label: "项目授权", rule: "按授权历史，恢复每个项目你最近一次的选择" },
  { key: "tasks", file: "agents/tasks.json", label: "Claude Code / Codex 任务", rule: "按每个任务的运行清单重建（还在跑的接着跟，停了的标「中断」），日志一条不删" },
  { key: "docs", file: "docs-index/index.json", label: "文档索引", rule: "重新扫描文档文件夹，保留所有历史版本；能辨认的删除记录会保留，丢失的删除记录可能让旧文档重新出现" },
  { key: "web:budget", file: "web/budget.json", label: "网页读取预算", rule: "保留坏文件，今天不再读取新网页，明天恢复额度" },
  { key: "clip:pair", file: "web/clip.json", label: "Chrome 配对", rule: "保留坏文件并断开配对，需在设置里重新连接扩展" },
  { key: "clip:identity", file: "web/clip-ext.json", label: "Chrome 扩展身份", manual: true, rule: "请从备份恢复 web/clip-ext.json（id、version、dir）；保留现有扩展身份，不自动重建" },
  { key: "clip:key", file: "web/clip-ext-key.json", label: "Chrome 扩展公钥", manual: true, rule: "请从备份恢复 web/clip-ext-key.json 的 publicKeyDer；不要生成新身份替换现有扩展" },
  { key: "term", file: "tmux/sessions.json", label: "终端会话", rule: "清空损坏的列表，已有终端保持运行但不再列出；新终端使用新的编号" },
  { key: "invitees", file: "google/known-invitees.json", label: "日历联系人", rule: "恢复默认：邀请时所有联系人都按新联系人再次确认" },
  { key: "projects", file: "agents/projects.json", label: "项目构建设置", manual: true, rule: "请恢复 agents/projects.json：每个项目的 build 包含 command、dataFiles、generated 字符串数组；修好前禁止项目修改和构建" },
  { key: "google:account", file: "google/account.json", label: "Google 账号", manual: true, rule: "请恢复 google/account.json，包含原账号的 email 字符串；修好前不重新授权，避免绕过账号核对" },
  { key: "calendar:intents", file: "google/intents.jsonl", label: "日历创建记录", rule: "救回能辨认的创建记录；结果丢失的记为不确定，请到日历核对；不会新建日程" },
];
export const PROBES: Record<string, StoreOpts<any>> = { "mail:ledger": LEDGER, "mail:known": KNOWN, exports: EXPORTS, always: ALWAYS, consent: CONSENT, tasks: TASKS, docs: DOC_INDEX, "web:budget": WEB_BUDGET, "clip:pair": CLIP_PAIR, "clip:identity": CLIP_EXT, "clip:key": CLIP_KEY, term: TERMINALS, invitees: INVITEES, projects: PROJECT_CONFIGS, "google:account": GOOGLE_ACCOUNT, "search:today": SEARCH_BUDGET, audit: { name: "操作记录", mode: 0o600, fallback: () => ({ seq: 0, hash: "genesis" }), guard: (x: any): x is { seq: number; hash: string } => !!x && Number.isSafeInteger(x.seq) && x.seq >= 0 && typeof x.hash === "string" && x.hash.length > 0 } };
export function storeRules(now = new Date()) {
  return [...RULES, { key: "search:today", file: `search/${now.toLocaleDateString("sv-SE")}.json`, label: "搜索预算", rule: "保留坏文件，今天不再搜索，明天恢复额度" }];
}
export async function repairRemaining(dataDir: string, key: string) {
  const rule = storeRules().find((r) => r.key === key);
  if (!rule || rule.manual || !["web:budget", "search:today", "clip:pair", "term", "invitees"].includes(key)) throw new Error("这一项需要按说明手动恢复");
  const today = new Date().toLocaleDateString("sv-SE");
  return repairStore(path.join(dataDir, rule.file), PROBES[key]!, () => PROBES[key]!.fallback(), { fence: () => key === "web:budget" ? { day: today, reads: DAILY_READS, refusedHosts: [] } : key === "search:today" ? { used: DAILY_LIMIT, reserved: 0, usd: 0, searches: [] } : key === "term" ? { seq: Date.now(), sessions: [] } : PROBES[key]!.fallback() });
}
export async function revalidateManual(dataDir: string, key: string) {
  const rule = storeRules().find((r) => r.key === key);
  if (!rule?.manual || !PROBES[key]) throw new Error("没有这一项手动恢复检查");
  return repairStore(path.join(dataDir, rule.file), PROBES[key]!, () => { throw new StoreBroken(rule.label, "schema"); });
}
export async function repairCalendarIntents(dataDir: string) {
  const file = path.join(dataDir, "google", "intents.jsonl");
  return withFileLock(`${file}.lock`, async () => {
    const raw = await fs.readFile(file, "utf8");
    await fs.writeFile(`${file}.corrupt-${stamp()}`, raw, { mode: 0o600 });
    const lines = raw.split("\n").flatMap((s): IntentLine[] => { try { const x = JSON.parse(s); return validIntent(x) ? [x] : []; } catch { return []; } });
    const open = new Map(lines.filter((x) => x.op === "open").map((x) => [x.id, x]));
    const closed = new Map(lines.filter((x) => x.op === "close").map((x) => [x.id, x]));
    const next = [...open.values()].flatMap((x) => [x, closed.get(x.id) ?? { op: "close", id: x.id, result: "unknown", at: new Date().toISOString() }]);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, next.map((x) => JSON.stringify(x)).join("\n") + "\n", { mode: 0o600 });
    await fs.rename(tmp, file); await fs.rm(file + ".broken", { force: true });
  });
}
export async function listRepairable(dataDir: string, wiki: JsonWikiStore): Promise<Repairable[]> {
  const out: Repairable[] = [];
  const has = (f: string) => fs.access(path.join(dataDir, f)).then(() => true, () => false);
  // a file that is broken but hasn't been read since is found too: the same strict read every store does (it writes the
  // marker on a parse / schema error; an I/O error just refuses that read)
  const rules = storeRules();
  for (const r of rules) {
    if (await has(`${r.file}.broken`)) continue;
    if (PROBES[r.key]) await readStore(path.join(dataDir, r.file), PROBES[r.key]!).catch(() => {});
    else if (r.key === "calendar:intents") await new CalendarRecords(path.join(dataDir, "google")).intents().catch(() => {});

  }
  for (const r of rules) if (await has(`${r.file}.broken`)) out.push({ key: r.key, label: r.label, rule: r.rule, ...(r.manual ? { manual: true } : {}) });
  for (const n of await fs.readdir(path.join(dataDir, "mail", "drafts")).catch(() => [] as string[])) {
    const id = /^(d_[0-9a-f]{12})\.json\.broken$/.exec(n)?.[1];
    if (id) out.push({ key: `mail:draft:${id}`, label: `邮件草稿 ${id}`, rule: "把这份草稿的记录挪到一边（邮件文件还在文档文件夹里）" });
  }
  for (const b of await wiki.listBroken().catch(() => [])) {
    const key = b.kind === "page" ? `wiki:page:${b.slug}` : b.kind === "day" ? `wiki:day:${b.slug}` : "wiki:about";
    out.push({ key, label: b.kind === "page" ? `维基页「${b.slug}」` : b.kind === "day" ? `维基 ${b.slug} 那天` : "维基「关于我」", rule: "把这个文件挪到一边（内容保留），维基里不再显示它" });
  }
  return out;
}
