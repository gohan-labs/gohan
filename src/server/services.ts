import type http from "node:http";
import { setupFix } from "../core/providerError";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ActionLog, AlwaysAllow, Registry, Sessions, type SessionState } from "../core/actions";
import { ActionService, outcomeText } from "../core/actionService";
import { consentConnector, localConnector } from "../core/localActions";
import { JsonWikiStore } from "../core/wikiStore";
import { docsConnector } from "../core/docsActions";
import type { DocsStore } from "../core/docsStore";
import { searchConnector, type SearchService } from "../core/search";
import { webConnector } from "../core/web";
import { exportConnector, type Exporter } from "../core/cloudExport";
import { calendarConnector, type CalendarRecords, type GCalApi } from "../core/gcalActions";
import { grantedCaps } from "../core/google";
import { agentConnector, type AgentService, type AgentProject } from "../core/agents";
import type { RelayService } from "../core/relay";
import { jobConnector } from "../core/jobTracker";
import { mailSendConnector, type MailRecords } from "../core/mailSend";
import type { InboxKind } from "../core/inbox";
import type { ProjectSource } from "../core/sources";
import type { CreateMessage, TurnResult } from "../core/assistant";

// PLAN_IMPROVE §12.1 (1.10) — the server's action wiring as a function, so tests build the REAL registry + ActionService +
// outcome hook with fakes (index.ts has top-level awaits with side effects and can't be imported). Every value the server
// reassigns at runtime (relink, Notion connect) comes in as a getter; env reads come in as explicit flags.

export interface ServiceDeps {
  dataDir: string;
  /** PLAN_IMPROVE 0.1: live timing runs on a data copy — only R0 actions exist */
  readOnly: boolean;
  /** SP_JOB_TRACKER=1 */
  jobTracker: boolean;
  mailDry: () => boolean;
  /** a data copy never moves files to the real Trash */
  trash?: (file: string) => Promise<void>;
  docs: () => DocsStore;
  model: string;
  createModel: CreateMessage;
  transcript: (sessionId: string) => { role: "author" | "assistant"; text: string }[];
  search: SearchService;
  exporter: Exporter;
  exportAvailable: () => ("notion" | "gdocs")[];
  gcal: () => GCalApi | null;
  calendarRecords: CalendarRecords;
  agentSvc: AgentService;
  agentProjects: () => Promise<AgentProject[]>;
  /** docs/gohan/16 §4A: Claude Code ↔ Codex relays (none → a relay sentence is refused) */
  relaySvc?: RelayService;
  gmail: () => GCalApi | null;
  canSendMail: () => boolean;
  self: () => string;
  mailRecords: MailRecords;
  /** the job tracker's model parse (only with jobTracker) */
  parse: () => any;
  findSource: (id: string) => Promise<ProjectSource | null>;
  /** every notice for the model's next turn (the server's inboxPush) */
  inbox: (s: SessionState, kind: InboxKind, text: string, tasks?: string[], key?: string) => void;
}

export function buildServices(d: ServiceDeps): { registry: Registry; actions: ActionService } {
  // a lazy self-reference: connectors call back into the service once it exists
  let svc: ActionService | null = null;
  const actions = () => svc!;
  const reg = new Registry({ readOnly: d.readOnly });
  reg.register(localConnector({ wiki: new JsonWikiStore(path.join(d.dataDir, "wiki")), marksDir: path.join(d.dataDir, "marks") }));
  reg.register(docsConnector({ store: d.docs, create: d.createModel, model: d.model, transcript: d.transcript }));
  reg.register(searchConnector(d.search));
  reg.register(webConnector({ store: d.docs }));
  reg.register(exportConnector({ docs: d.docs, exporter: d.exporter, available: d.exportAvailable }));
  reg.register(calendarConnector({ api: d.gcal, records: d.calendarRecords }));
  reg.register(agentConnector({ svc: d.agentSvc, allowed: d.agentProjects, dataDir: d.dataDir, ...(d.relaySvc ? { relays: d.relaySvc } : {}),
    repropose: async (sid, id) => { const s = actions().sessions.peek(sid); if (s) await actions().propose(s, "agent_merge", { taskId: id }); } }));
  // P2 phase 2's separate tracker is RETIRED (author 2026-10-30); kept behind a flag for the "mail vs tracker" step
  if (d.jobTracker) reg.register(jobConnector({ api: d.gmail, parse: d.parse, dataDir: d.dataDir, docsRoot: async () => d.docs().root, authorAddr: d.self } as any));
  reg.register(mailSendConnector({ api: d.gmail as any, canSend: d.canSendMail, self: d.self, records: d.mailRecords, docsRoot: async () => d.docs().root, dry: d.mailDry,
    dryLog: (line) => fs.appendFile(path.join(d.dataDir, "mail", "dry-run.jsonl"), line + "\n", { mode: 0o600 }),
    ...(d.trash ? { trash: d.trash } : {}),
    onDraftEdited: (id) => void actions().noteEdited("mail", `draft:${id}`).catch(() => {}) }));
  reg.register(consentConnector({ dataDir: d.dataDir, findSource: d.findSource }));
  svc = new ActionService(reg, new Sessions(), new ActionLog(path.join(d.dataDir, "actions")), new AlwaysAllow(path.join(d.dataDir, "actions", "always.json")));
  // PLAN_IMPROVE 0.3: every click outcome reaches the model with the next message — fixed text + action name + card id
  svc.onOutcome = (o) => {
    const s = svc!.sessions.peek(o.sessionId);
    if (s) d.inbox(s, "outcome", outcomeText(o), [], o.cardId);
  };
  return { registry: reg, actions: svc };
}

// ---- the turn routes' reply (POST /api/assistant/turn, POST /api/clips/read) ----
/** What the author reads when a turn fails: plain words, never the API's raw JSON (seen in the 11-02 live check). */
export function turnErrorZh(e: any): string {
  const st = typeof e?.status === "number" ? e.status : 0;
  if (st === 529 || st === 503 || /overloaded/i.test(String(e?.message))) return `模型这会儿太忙（${st || "overloaded"}），这句没处理完——过一会儿再说一次就行`;
  if (st === 429) return "模型调用次数暂时用完了（429），这句没处理完——过一会儿再试";
  if (st >= 500) return `模型那边出错了（${st}），这句没处理完——再说一次就行`;
  if (/timed? ?out|timeout|ETIMEDOUT|ECONNRESET|fetch failed|Connection error/i.test(String(e?.message))) return "连不上模型（网络问题），这句没处理完——网络好了再说一次";
  return "这句没处理完——再说一次就行";
}
/** 0.6(b): the raw cause, folded under 「详情」 on the page (a status code or a short message — never a stack). */
export const turnErrorDetail = (e: any) => [typeof e?.status === "number" ? `HTTP ${e.status}` : "", String(e?.message ?? e).slice(0, 160)].filter(Boolean).join(" · ");
const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};
/** PLAN_RELIABILITY §2.3: both routes that run a turn answer the same way — on failure `{ error, detail, sessionId }`, so the
 * page keeps the session it was given and can fetch what the failed turn left. */
export async function sendTurn(res: http.ServerResponse, session: Pick<SessionState, "id">, run: (signal: AbortSignal) => Promise<TurnResult>) {
  // PLAN_IMPROVE 1.6: the page gave up / navigated away → the turn is cut (a response that finished is never "gone")
  const gone = new AbortController();
  res.on("close", () => { if (!res.writableFinished) gone.abort(new Error("client gone")); });
  try {
    return sendJson(res, 200, { ...(await run(gone.signal)), sessionId: session.id });
  } catch (e: any) {
    console.error("[assistant] turn failed:", String(e?.message ?? e).slice(0, 300));
    const setup = setupFix(e, "anthropic");
    return sendJson(res, 500, { error: setup?.message ?? turnErrorZh(e), detail: turnErrorDetail(e), sessionId: session.id, ...(setup ? { setup } : {}) });
  }
}

// ---- PLAN_IMPROVE §13.5 (F20): the Google bundle — built first, swapped in at once ----
export interface GoogleBundle {
  grant: import("../core/google").Grant | null;
  auth: { accessToken(force?: boolean): Promise<string> } | null;
  gcal: GCalApi | null;
  gmail: GCalApi | null;
  /** Drive read (search / read the author's Docs) and Drive export (only files this app made) */
  driveR: import("../core/cloudDocs").Transport | null;
  driveW: import("../core/cloudDocs").Transport | null;
}
export interface GoogleDeps {
  readGrant: () => Promise<import("../core/google").Grant | null>;
  makeAuth: () => { accessToken(force?: boolean): Promise<string> };
  makeApi: (auth: { accessToken(force?: boolean): Promise<string> }) => GCalApi;
  makeDrive: (token: (force?: boolean) => Promise<string>) => import("../core/cloudDocs").Transport;
}
export const EMPTY_GOOGLE: GoogleBundle = { grant: null, auth: null, gcal: null, gmail: null, driveR: null, driveW: null };
/** Every Google transport from ONE grant — each capability checks its own box. Throws if the build fails. */
export async function buildGoogle(d: GoogleDeps): Promise<GoogleBundle> {
  const grant = await d.readGrant();
  if (!grant) return { ...EMPTY_GOOGLE };
  const auth = d.makeAuth();
  const api = d.makeApi(auth);
  const caps = grantedCaps(grant.scope);
  const token = (force?: boolean) => auth.accessToken(force);
  return { grant, auth, gcal: caps.calendar ? api : null, gmail: caps.mailRead ? api : null, driveR: caps.docsRead ? d.makeDrive(token) : null, driveW: caps.docsExport ? d.makeDrive(token) : null };
}
/** The relink route's orchestration: link → build EVERYTHING → swap at once. A failed build never swaps (the old bundle
 * stays); an action already running keeps the transport it started with. */
export async function relinkGoogle(o: { link: () => Promise<void>; build: () => Promise<GoogleBundle>; swap: (b: GoogleBundle) => void }) {
  await o.link();
  const b = await o.build();
  o.swap(b);
}
