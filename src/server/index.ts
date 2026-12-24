import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { REPO_NOT_CONFIGURED, configuredRepoPath, loadEnv, projectRoot, sourceRepo } from "../core/env";
import { trimServerLog } from "../core/autostart";
import { launchdHost, parseSwitchBody } from "../core/launchdHost";
import { autostartOn, nightlyAction, nightlyOn, refusal, setAutostart, setNightly } from "../core/launchdSwitches";
import { LABEL as NIGHTLY_LABEL, status as scheduleStatus } from "../core/schedule";
import { hasSpoken } from "../core/firstWords";
import { agentConnections } from "../core/agentConnections";
import { CodexReverify, probeLockHolder, readStatus as readProbeStatus, runCodexProbe, sweepProbeLeftovers } from "../core/codexProbe";
import { findCodexNative } from "../core/codex";
import { setupFix } from "../core/providerError";
import { ConnectionError, fakeProviderFetch, loadProviderKeys, PROVIDERS_KEYCHAIN } from "../core/connections";
import { ingest, dataDir } from "../core/ingest";
import { BrokenPage, JsonWikiStore, SAME_UNDO_DAYS, brokenHint } from "../core/wikiStore";
import { projectCard } from "../core/projectCard";
import { dayIndex, resolvePage, storyIndex } from "../core/entryText";
import { summaryAfter } from "../core/summaryAfter";
import { recordView } from "../core/week";
import { StoreBroken, StoreUnreadable, readJsonStrict } from "../core/jsonFile";
import { listRepairable, repairAgentTasks, repairAlways, repairAuditHead, repairConsent, repairExports, repairKnown, repairMailLedger, repairRemaining, repairCalendarIntents, revalidateManual, setAside } from "../core/repair";
import { buildHealth } from "../core/healthChecks";
import { ConfirmError, NotLinked, errorBody } from "../core/actions";
import { ActionService } from "../core/actionService";
import { replyStreamOn, sendTurnStream } from "./wp1cReplyStream";
import { EMPTY_GOOGLE, buildGoogle, buildServices, relinkGoogle, sendTurn, type GoogleBundle, type GoogleDeps } from "./services";
import { FileReplyLang, REPLY_LANG_LABEL, replyLangFile, speechLang } from "../core/replyLanguage";
import { practiceSpeechLang } from "../core/chatPractice";
import { promptDocTitles, DocsStore, resolveDocsRoot, probeRoot, FALLBACK_ROOT, installedApps, realTrasher, type Opener, type Trasher, type ProbeResult, OPEN_HOWS, type OpenHow } from "../core/docsStore";
import { readDocForAssistant } from "../core/docsActions";
import { purgeProject } from "../core/purge";
import { SearchBudget, SearchService } from "../core/search";
import { CloudDocs, CloudError, driveTransport, folderIdFromLink, notionTransport, type Transport } from "../core/cloudDocs";
import { TeamFolders, boundProject } from "../core/teamFolders";
import { Exporter, ExportStore } from "../core/cloudExport";
import { fakeCloudFrom, fakeDriveTransport, fakeNotionTransport } from "../core/fakeCloud";
import { GoogleAuth, KeychainSecrets, MemorySecrets, ensureKeychainHelper, grantedCaps, loadClient, readGrant, readAccount, linkGoogle, ITEM_LABEL, itemsOf, replaceGoogleItems, saveClientFile, hasClient, ClientFileError, ITEM_SCOPES, scopeLabel, type Grant, type GoogleItem, type SecretStore } from "../core/google";
import { openGoogleOp, type GoogleGate, type GoogleOp } from "../core/googlePlan";
import { fakeGoogleFrom } from "../core/fakeGoogle";
import { connectNotion, disconnectNotion } from "../core/notionConnect";
import { setupSteps } from "../core/setupSteps";
import { GCalApi, CalendarRecords, reconcileCalendar } from "../core/gcalActions";
import { readRules } from "../core/jobTracker";
import { WebReader, TEXT_CAP, storePage, pageForModel as webPageForModel, showPage as showWebPage } from "../core/web";
import { pdfReader } from "../core/pdfText";
import { ClipInbox, ClipPairing, CLIP_BODY_MAX, PAIR_BODY_MAX, clipSource, clipText, corsHeaders, readCapped, validClip, privatePage } from "../core/clips";
import { readClipExt, clipInstallDir, clipInstalled, bundledClipVersion, newerVersion, installChromeClip, singleClipInstall, ClipInstallRefused, tildePath, clipNeedsReload, type ClipExt } from "../core/chromeClipInstall";
import { MailRecords, recheckAttempt, recoverSends, resolveNotSent, seedKnown, unknownAttempts } from "../core/mailSend";
import { openCompanies } from "../core/jobMail";
import { RelayService, wireAgentInbox, type Relay } from "../core/relay";
import { AgentService, AgentLimitError, agentsAllowed, allowedProjects, agentsConsentId, changeStateLine, readProjectConfigs, projectAgentSurface, limitsFromEnv, subscriptionConsented, agentsSwitchRefusal, subscriptionLimits, SUBSCRIPTION_CONSENT_ID, SUBSCRIPTION_LABEL } from "../core/agents";
import type { SessionState } from "../core/actions";
import { pushInbox, type InboxKind } from "../core/inbox";
import { anthropicParse } from "../core/dailyReview";
import { execFile } from "node:child_process";
import { NightlyPaths, readConfig, isPaused, buildSources, writeJsonAtomic, storedAgentResult, type RunRecord } from "../core/nightly";
import { dayWritten, hourOf, nightlyPlain, readNightFacts } from "../core/nightlyPlain";
import { createDaySendable } from "../core/daySendable";
import { ANCHOR_RE, authorLineAt, chatSourceIds, readDayWords, sourceMarks } from "../core/dayWords";
import { answerPattern, unrejectPattern, weekStateLine, weekSummary, weeklyView } from "../core/weeklyRun";
import { lifeSide } from "../core/lifeSide";
import { EventEmitter } from "node:events";
import { seedWiki, seedAvailable, defaultSeedOptions } from "../core/wikiSeed";
import { Assistant, anthropicCreate } from "../core/assistant";
import { discoverSources, ConsentStore, ForbiddenDirError, forbiddenDir, isGohanOwn, memoryConsentId, memoryOn, projectDayText } from "../core/sources";
import { TermService, TermRefused, TermUnavailable } from "../core/term";
import { takeOver, TermNeedsBilling } from "../core/takeover";
import { checkRequest, loadOrCreateToken, sessionCookieHeader, FRAME_HEADERS, readVendor } from "./guard";
import { JsonStore } from "../core/store";
import { LocalPathSource } from "../core/localPathSource";
import { redact } from "../core/redaction";
import { AnthropicClient } from "../core/anthropicClient";
import { AuditLog } from "../core/audit";
import { SessionEngine } from "../core/sessionEngine";
import { prepareTopic } from "../core/topicPrep";
import { buildSpeakingMap, suggestNext } from "../core/speakingMap";
import { buildJournal, continuityLine } from "../core/learningJournal";
import { confirmClaim } from "../core/confirmClaim";
import { isStale, compareTopics, preserveUserVerification } from "../core/liveGrounding";
import { normalizeTranscript } from "../core/normalizer";
import { OpenAiSttProvider, isHintEcho, sttLanguages, sttPromptFor, sttPromptFromGlossary } from "../core/sttProvider";
import { createTtsProvider, type TtsStream } from "../core/ttsProvider";
import { fakeSpeechFetch } from "../core/fakeSpeech";
import { SystemVoiceByDesign, VoiceRecent, ttsChoice, statusOf as voiceStatusOf } from "../core/voiceShutdown";
import type { ProjectGlossary } from "../core/types";
import { PresenceLog } from "../core/activityPresence";
import { appendVadTurn, appendVoiceRow, keepSttAudio } from "../core/voiceDiag";
import type { Trace } from "../core/traces";
import { grantedProjects } from "../core/traces";
import { readToday } from "../core/todayLog";

// Minimal local-first web server for M0. Serves the UI and three endpoints:
//   POST /api/ingest   — run the grounding pipeline, return the cited brief
//   GET  /api/excerpt  — re-read a cited file:line from the repo (proves grounding)
//   GET  /api/audit    — the "exactly what was sent" log for the latest run
// Runs locally because grounding reads a local repo path + (later) the browser mic.

loadEnv();
if (process.env.GOHAN_SERVER_LOG) await trimServerLog(process.env.GOHAN_SERVER_LOG).catch(() => {}); // set only by the autostart LaunchAgent

// docs/gohan/47 §1.2, §3: where the two LaunchAgents live and what runs launchctl. Throws (the server doesn't start) when
// the test-only GOHAN_FAKE_LAUNCHD is set without SP_DATA_DIR or outside a temp folder (launchdHost.ts).
const launchd = launchdHost();
const launchdDeps = launchd.mode === "fake" ? { agentsDir: launchd.agentsDir, run: launchd.run } : {}; // real: unchanged defaults

const WEB_DIR = path.join(projectRoot(), "src", "web");
const PORT = Number(process.env.PORT ?? 4321);

// 连接服务 (docs/gohan/16 A7). A data copy never touches the real Keychain.
// B11: the same loader the nightly job uses (env / .env first, then the Keychain).
const connections = await loadProviderKeys({
  env: process.env,
  dataDir: dataDir(),
  ...(process.env.SP_DATA_DIR && process.env.SP_FAKE_PROVIDERS ? { fetch: fakeProviderFetch } : {}),
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mp3": "audio/mpeg", // pre-generated voice lines (src/web/voice-lines/)
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2", // self-hosted fonts (src/web/fonts/)
};

function send(res: http.ServerResponse, status: number, body: string | Buffer, type = "application/json") {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

/** Sends speech as it arrives. Once the headers are out a failure can only cut the response, which the page handles by
 * playing what it got. If the page goes away (Stop, a barge-in, a closed tab) the upstream request stops too. */
async function pipeSpeech(res: http.ServerResponse, stream: TtsStream) {
  res.writeHead(200, { "content-type": stream.mime, "cache-control": "no-store" });
  res.on("close", () => stream.abort());
  try {
    res.write(stream.first);
    for await (const chunk of stream.rest) {
      if (res.destroyed) break;
      if (!res.write(chunk)) await new Promise((resolve) => { res.once("drain", resolve); res.once("close", resolve); });
    }
    res.end();
  } catch {
    stream.abort();
    res.destroy();
  }
}

// Above any real request, so a local bug or process can't exhaust memory. STT matches the provider's upload limit.
const JSON_BODY_MAX = 8 * 1024 * 1024, STT_BODY_MAX = 25 * 1024 * 1024, TTS_TEXT_MAX = 10_000;
async function readBody(req: http.IncomingMessage): Promise<string> {
  return (await readCapped(req, JSON_BODY_MAX)).toString("utf8");
}

const presence = new PresenceLog(path.join(dataDir(), "activity"));


// Per-install session token (guard.ts): pages hand it to the browser as a SameSite=Strict cookie.
const TOKEN = await loadOrCreateToken(dataDir());

async function serveVendor(res: http.ServerResponse, p: string) {
  const v = await readVendor(p, projectRoot());
  if (!v) return send(res, 404, "not found", "text/plain");
  res.writeHead(200, { "content-type": v.type, "x-content-type-options": "nosniff", "cache-control": "max-age=86400" });
  res.end(v.body);
}

async function serveStatic(res: http.ServerResponse, rel: string) {
  const file = path.join(WEB_DIR, rel === "/" ? "index.html" : rel.replace(/^\//, ""));
  if (!file.startsWith(WEB_DIR + path.sep)) return send(res, 403, "forbidden", "text/plain"); // separator-safe (review M2)
  try {
    const body = await fs.readFile(file);
    if (path.extname(file) === ".html") {
      res.writeHead(200, { "content-type": MIME[".html"]!, "set-cookie": sessionCookieHeader(TOKEN), ...FRAME_HEADERS });
      return res.end(body);
    }
    send(res, 200, body, MIME[path.extname(file)] ?? "application/octet-stream");
  } catch {
    send(res, 404, "not found", "text/plain");
  }
}

async function latestAudit(projectId: string): Promise<string | null> {
  const dir = new JsonStore(dataDir()).dir(projectId);
  try {
    const names = (await fs.readdir(dir)).filter((n) => n.startsWith("audit-") && n.endsWith(".jsonl"));
    if (names.length === 0) return null;
    names.sort();
    return path.join(dir, names[names.length - 1]!);
  } catch {
    return null;
  }
}

// The personal assistant (M4): one instance, conversation histories in memory for the
// server's lifetime; every turn is also logged under data/assistant/ (nightly-wiki input).
let assistant: Assistant | null = null;
// docs/gohan/59 §5.1 (2a): the reply language (跟着我 / 中文 / 英文) — one store for the assistant, the label and the voice
const replyLang = new FileReplyLang(replyLangFile(dataDir()));

// D1 documents (PLAN_DOCS): real Markdown files in ~/Documents/Jarvis/docs (a data COPY → a folder
// inside the copy). Silent test hooks: SP_OPEN_STUB records `open` argv to a file; SP_TRASH_STUB moves
// "trashed" files into a folder instead of the author's real Trash.
const openStub: Opener | undefined = process.env.SP_OPEN_STUB ? async (argv) => { await fs.appendFile(process.env.SP_OPEN_STUB!, JSON.stringify(argv) + "\n"); } : undefined;
const trashStub: Trasher | undefined = process.env.SP_TRASH_STUB ? async (p) => { await fs.mkdir(process.env.SP_TRASH_STUB!, { recursive: true }); await fs.rename(p, path.join(process.env.SP_TRASH_STUB!, `${Date.now()}-${path.basename(p)}`)); } : undefined;
const docsEvents = new EventEmitter(); // relays store "change" events to open readers (SSE)
docsEvents.setMaxListeners(50);
let docs!: DocsStore;
let stopWatch: (() => void) | null = null;
let docsProbe: ProbeResult | null = null;
function useDocsRoot(root: string) {
  stopWatch?.();
  docs = new DocsStore({ root, indexDir: path.join(dataDir(), "docs-index"), ...(openStub ? { opener: openStub } : {}), ...(trashStub ? { trasher: trashStub } : {}) });
  docs.on("change", (ids: string[]) => docsEvents.emit("change", ids));
  // PLAN_RELIABILITY §3.2 (a rescan can run before the action service exists at startup: never throw from a listener)
  docs.on("authorEdit", (id: string) => { try { void getActions().noteEdited("docs", `doc:${id}`).catch(() => {}); } catch {} });
  stopWatch = docs.watch();
  docsProbe = null;
}
useDocsRoot(await resolveDocsRoot(dataDir()));
const getDocs = () => docs;
// P-C: Google Calendar — available once the author linked their account (`npm run google -- --link`).
// Tokens stay in the Keychain; a data copy (SP_DATA_DIR) never touches it unless SP_GOOGLE=1.
let gcal: GCalApi | null = null;
let gmail: GCalApi | null = null; // the same Google client, used only when the author ticked 读邮件 (PLAN_EMAIL §1.1)
let grant: Grant | null = null;
const googleGate: GoogleGate = { busy: false }; // one Google consent flow at a time (openGoogleOp claims it)
let googleLinkError: string | null = null; // why the last relink click failed, for the page and the server log
let googleNeeds: GoogleItem[] | null = null; // a removal revoked everything and re-linking the rest hasn't succeeded yet
let googleNeedScopes: string[] | null = null; // …and the scopes that re-link was asking for (what she had for those items)
let googleNote: string | null = null; // boxes left unticked on Google's page in the last add / relink
// a data copy may run a FAKE Google instead (SP_FAKE_GOOGLE, tests of the /api/google/* routes): memory store, no network
const fakeG = process.env.SP_DATA_DIR && process.env.SP_FAKE_GOOGLE ? await fakeGoogleFrom(process.env.SP_FAKE_GOOGLE, dataDir()) : null;
const googleOff = () => !fakeG && !!process.env.SP_DATA_DIR && process.env.SP_GOOGLE !== "1"; // an isolated copy never touches the Keychain
const googleStore = async (): Promise<SecretStore> => fakeG ? fakeG.store : new KeychainSecrets(await ensureKeychainHelper(dataDir()));
const googleClient = async () => fakeG ? fakeG.client : loadClient(dataDir());
// PLAN_IMPROVE 13.5 (F20): ONE bundle — calendar, Gmail and both Drive transports from the same grant, built first and
// swapped in at once (no window where everything reads "not linked"; relink can't leave Drive on the old grant)
const googleDeps = async (): Promise<GoogleDeps> => {
  const client = await googleClient();
  const store = await googleStore();
  // the fake (a data copy's tests) answers token refreshes and API calls itself: nothing goes to Google
  const f = fakeG?.fetch;
  return { readGrant: () => readGrant(store), makeAuth: () => new GoogleAuth({ client, store, ...(f ? { fetchImpl: f } : {}) }), makeApi: (a) => new GCalApi(a as GoogleAuth, f), makeDrive: (t) => driveTransport(t, f) };
};
function swapGoogle(b: GoogleBundle) {
  grant = b.grant; gcal = b.gcal; gmail = b.gmail; googleDrive = { r: b.driveR, w: b.driveW };
}
let googleDrive: { r: Transport | null; w: Transport | null } = { r: null, w: null };
async function loadGoogle() {
  if (googleOff()) return swapGoogle(EMPTY_GOOGLE);
  try { swapGoogle(await buildGoogle(await googleDeps())); } catch { swapGoogle(EMPTY_GOOGLE); /* not set up */ }
}
await loadGoogle();
// PLAN_CLOUD_DOCS P1: the author's Notion (a personal access token in the Keychain, `jarvis.notion`) and Google Docs
// (the Google grant's 读 Google 文档 box). A data copy reads a FAKE of both (SP_FAKE_CLOUD) and never the Keychain.
const NOTION_KEYCHAIN = "jarvis.notion";
let notionT: Transport | null = null, driveT: Transport | null = null, driveW: Transport | null = null;
let notionWorkspace = "";
const notionStore = async () => new KeychainSecrets(await ensureKeychainHelper(dataDir()), NOTION_KEYCHAIN);
async function loadCloud() {
  notionT = null; driveT = null; driveW = null; notionWorkspace = "";
  if (process.env.SP_DATA_DIR && process.env.SP_FAKE_CLOUD) {
    const f = await fakeCloudFrom(process.env.SP_FAKE_CLOUD);
    notionT = f.notion ? fakeNotionTransport(f.notion) : null;
    driveT = driveW = f.drive ? fakeDriveTransport(f.drive) : null;
    return;
  }
  if (process.env.SP_DATA_DIR && process.env.SP_GOOGLE !== "1") return;
  try { const st = await notionStore(); if (await st.get("token")) notionT = notionTransport(() => st.get("token")); } catch { /* no helper */ }
  // Drive comes from the Google bundle (13.5) — only files this app made for export (drive.file + the write guard)
  driveT = googleDrive.r; driveW = googleDrive.w;
}
await loadCloud();
// docs/gohan/16 §5 (S9), F6 (2026-11-11): the optional team folders, bound to project cards for the nightly change feed
// only. Drive search/read cover the whole account and never look at them; a broken record only blocks editing the bindings.
const teamFolders = new TeamFolders(path.join(dataDir(), "cloud", "team-folders.json"));
await teamFolders.load();
const cloudDocs = new CloudDocs(() => ({ notion: notionT, drive: driveT, pdf: drivePdf }));
const cloudExporter = new Exporter({ store: new ExportStore(path.join(dataDir(), "cloud", "exports.json")), transports: () => ({ notion: notionT, gdocs: driveW }) });
const recoveryFailures = new Set<string>();
// PLAN_IMPROVE 1.4: an export create left open by a crash — Drive looked up by its pre-chosen id, Notion → unknown
void cloudExporter.reconcile().catch(() => { recoveryFailures.add("导出恢复检查失败"); });
// the UI self-test / simulated author: a data copy may read a FAKE Gmail (fixture file); sending stays a dry run there
if (process.env.SP_DATA_DIR && process.env.SP_FAKE_GMAIL) {
  const { fakeGmailFrom } = await import("../core/fakeGmail");
  const f = await fakeGmailFrom(process.env.SP_FAKE_GMAIL);
  gmail = f.api as GCalApi;
  grant = { refresh_token: "", email: f.self, scope: "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", linkedAt: new Date().toISOString() };
}
const calendarRecords = new CalendarRecords(path.join(dataDir(), "google"));
// PLAN_IMPROVE 1.3: a create left open by a crash is looked up (GET only); a missing ledger line is added
void reconcileCalendar(calendarRecords, gcal).catch(() => { recoveryFailures.add("日历恢复检查失败"); });
// P2 phase 3 (PLAN_EMAIL §16): drafts + send. A data copy only rehearses (logs the exact request) unless SP_MAIL=1.
const mailRecords = new MailRecords(path.join(dataDir(), "mail"));
const mailDry = () => process.env.SP_MAIL_DRY === "1" || (!!process.env.SP_DATA_DIR && process.env.SP_MAIL !== "1");
const canSendMail = () => !!grant && grantedCaps(grant.scope).mailSend;
// a send held or mid-POST when the assistant last stopped: say what happened (review #6) — shown once on the page
let mailNotices: string[] = await recoverSends(mailRecords, gmail).catch(() => { recoveryFailures.add("发信恢复检查失败"); return []; });
// known recipients from the author's own Sent (12 months, addresses only), once, in the background (review #16)
if (gmail && !process.env.SP_DATA_DIR) void seedKnown(gmail, mailRecords).catch(() => {});

// P-A (PLAN_AGENTS v2): Claude Code read-only in projects the author switched on; a data copy never runs agents
// unless SP_AGENTS=1 (tests use a fake CLI via SP_CLAUDE_BIN).
const agentsEnabled = !process.env.SP_DATA_DIR || process.env.SP_AGENTS === "1";
const agentSvc = new AgentService({ dataDir: dataDir(), ...(process.env.SP_CLAUDE_BIN ? { bin: process.env.SP_CLAUDE_BIN } : {}),
  // docs/gohan/19 S2-2/S2-3: 10 tasks / 3 relays a day by default (SP_AGENT_PER_DAY / SP_RELAY_PER_DAY raise them), and no run
  // of the user's subscriptions without the tick on /connections (no migration: every install ticks it by hand)
  limits: limitsFromEnv(process.env), subscription: () => subscriptionConsented(new ConsentStore(dataDir())),
  // tests only: a fake Codex behind a data copy (never the real one there)
  ...(process.env.SP_DATA_DIR && process.env.SP_CODEX_BIN ? { codex: async () => ({ bin: process.env.SP_CODEX_BIN!, model: "fake-codex" }) } : {}),
  // docs/gohan/40 review S3-2: a check running in another process (`npm run probe:codex`) also holds the one-Codex slot
  codexProbeBusy: async () => !!(await probeLockHolder(dataDir())) });
// docs/gohan/40 §3: 「重新验证」 — the same check as `npm run probe:codex`, in this process, one at a time, holding the one-Codex
// slot. A data copy that runs agents may point it at a FAKE Codex (SP_CODEX_BIN, tests only); without agents there is no button.
const codexFind = process.env.SP_DATA_DIR && process.env.SP_CODEX_BIN ? async () => process.env.SP_CODEX_BIN! : findCodexNative;
const reverify = new CodexReverify({ dataDir: dataDir(), run: (model, signal) => runCodexProbe({ dataDir: dataDir(), model, find: codexFind, signal }),
  hold: () => agentSvc.holdCodex(), release: () => agentSvc.releaseCodex(), log: (l) => console.log(l) });
if (agentsEnabled) void reverify.boot(() => sweepProbeLeftovers({ dataDir: dataDir(), log: (l) => console.log(l) })).catch(() => {});
// review S3-3: on SIGTERM / SIGINT a running check kills its Codex, removes its decoys and says "interrupted" before we exit
// (only while a check runs — otherwise the signal keeps its default meaning)
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
  if (!reverify.running) process.exit(sig === "SIGTERM" ? 143 : 130);
  void reverify.stop().finally(() => process.exit(sig === "SIGTERM" ? 143 : 130));
});
// docs/gohan/16 §4A / §13 B6–B9: Claude Code ↔ Codex relays (relays.json; resumes after a restart)
// S2-2: every step re-reads the project's grant by id (agentProjects is declared below; called only later)
const relaySvc = new RelayService({ dataDir: dataDir(), svc: agentSvc, project: async (id) => (await agentProjects()).find((p) => p.id === id) ?? null });
// PLAN_RELIABILITY §2.2: every notice for the model's next turn goes through one helper; a notice pushed out unseen is logged (no content)
// PLAN_RELIABILITY §2.3: both routes that run a turn answer the same way — on failure `{ error, sessionId }`, so the page
// keeps the session it was given and can fetch what the failed turn left (cards, undo handles) from /api/actions/pending
const turnReply = sendTurn; // PLAN_IMPROVE 1.10: the turn routes' reply lives in services.ts (tested)
function inboxPush(s: SessionState, kind: InboxKind, text: string, tasks: string[] = [], key?: string) {
  const dropped = pushInbox(s, kind, text, tasks, key);
  if (dropped) void getAssistant().logSystem({ inboxDropped: dropped, why: "cap" }).catch(() => {});
}
// PLAN_AGENTS §17d/§17f T1 — the author's tmux shells; 「打开」 runs a .command file in Terminal.app. No model tool.
// A data copy (SP_DATA_DIR) never opens Terminal: the arguments are recorded instead (review §17f #9).
const readProjects = async () => { const c = await new ConsentStore(dataDir()).all(); return (await discoverSources(knownRepos())).filter((p) => c[p.id]?.granted === true).map((p) => ({ id: p.id, label: p.label, path: p.path })); };
const termSvc = new TermService({ dataDir: dataDir(), projects: readProjects,
  ...(process.env.SP_DATA_DIR && process.env.SP_TERM_OPEN !== "1" ? { open: (args: string[]) => fs.appendFile(path.join(dataDir(), "tmux", "open.log"), JSON.stringify(args) + "\n") } : {}) });
// docs/gohan/16 §13 B1/B2: projects found since the "all projects" choice are granted first (reconcile, audited);
// agentProjects = Claude Code may READ there (plain folders too); changeProjects = change tasks, 「接手」, the job-mail tracker
const consentNow = async () => { const sources = await discoverSources(knownRepos()); const store = new ConsentStore(dataDir()); await store.reconcile(sources).catch(() => []); return { sources, records: await store.all() }; };
const agentProjects = async () => { if (!agentsEnabled) return []; const c = await consentNow(); return allowedProjects(c.sources, c.records); };
const changeProjects = async () => { if (!agentsEnabled) return []; const c = await consentNow(); return agentsAllowed(c.sources, c.records); };
// the model's note must follow the task: merged / discarded / re-collected after a 「接手」 (found in the T2 acceptance —
// it kept saying 「还没有合并」 after a merge, from the stale "finished … NOT merged" note)
agentSvc.on("state", (t, why: string) => {
  const s = t.sessionId ? getActions().sessions.peek(t.sessionId) : undefined;
  if (s) inboxPush(s, "task_update", `[Claude Code task ${t.id} update, for «${t.question}»] ${why}\n${changeStateLine(t)}`, [t.id]);
});
// T2 「接手」 (PLAN_AGENTS §17i/§17j): merge / discard refuse while `jv-<task>` is open
agentSvc.takeoverAlive = (id) => termSvc.alive(`jv-${id}`).catch(() => false);
// a data copy never starts the real claude: only a test fake (SP_CLAUDE_RESUME_BIN), else 「接手」 is refused
const takeoverBin = process.env.SP_DATA_DIR ? { claude: process.env.SP_CLAUDE_RESUME_BIN ?? null } : {};
// a finished task's answer / a relay's one note reaches the model with the author's NEXT message, marked untrusted; the
// session is tainted (relay.ts wireAgentInbox — tested there, docs/gohan/19 S3-5)
wireAgentInbox({ svc: agentSvc, relays: relaySvc, session: (id) => getActions().sessions.peek(id), push: (s, kind, text, tasks) => inboxPush(s, kind, text, tasks),
  proposeMerge: (s, taskId) => { void getActions().propose(s, "agent_merge", { taskId }).catch(() => {}); } });

// P-S1: one search service (budget file per day under data/search/)
const searchService = new SearchService({ create: (params, o) => anthropicCreate()(params, o), budget: new SearchBudget(path.join(dataDir(), "search")), today: () => new Date().toLocaleDateString("sv-SE"), model: process.env.MODEL_SEARCH || "claude-opus-5-5" });
// PLAN_BROWSER P4: the Chrome extension — its id comes from `npm run chrome-clip` (manifest key), pinned as the origin
let clipExt: ClipExt | null = await readClipExt(dataDir()).catch(() => null); // broken marker is reported; server still starts
const clipPairing = new ClipPairing(path.join(dataDir(), "web", "clip.json"), () => (clipExt ? `chrome-extension://${clipExt.id}` : null));
const clipInbox = new ClipInbox();
let clipPages = 0; // open assistant pages listening for clips
// docs/gohan/21 §22: installed from the 设置 page — the folder is fixed here (a data copy: inside its data dir), the port
// is this server's; one install at a time; 「在访达中显示」 opens only that folder (a data copy logs instead of opening)
const clipDir = clipInstallDir({ dataDir: dataDir(), dataCopy: !!process.env.SP_DATA_DIR });
const clipInstallOnce = singleClipInstall(() => installChromeClip({ dataDir: dataDir(), dest: clipDir, port: PORT }));
const clipReveal = (file: string): Promise<void> => process.env.SP_DATA_DIR
  ? fs.appendFile(path.join(dataDir(), "clip-open.log"), JSON.stringify(["-R", file]) + "\n")
  : new Promise<void>((ok, bad) => execFile("/usr/bin/open", ["-R", file], (e) => (e ? bad(e) : ok())));

const savedClips = new Map<string, { id: string; hash: string; until: number }>();
const drivePdf = pdfReader(path.join(dataDir(), "bin"), TEXT_CAP); // team-folder PDFs: the same sandboxed reader as web PDFs
const webReader = new WebReader({ budgetFile: path.join(dataDir(), "web", "budget.json"), pdf: pdfReader(path.join(dataDir(), "bin"), TEXT_CAP) }); // PLAN_BROWSER: pages are fetched from this Mac; PDFs read by PDFKit
// a data copy may answer speech with a FAKE (SP_FAKE_SPEECH, the isolated voice tests): no key, no network, no cost
const speechFetch = process.env.SP_DATA_DIR && process.env.SP_FAKE_SPEECH ? fakeSpeechFetch(process.env.SP_FAKE_SPEECH) as any : undefined;
const voiceRecent = new VoiceRecent(); // docs/gohan/38: last speech results, in memory only, for the "voice" check
const voiceChanged = () => { health.invalidate(["voice"]); void health.refresh(true, ["voice"]); }; // local only: no call
// a new or removed speech key starts a clean record: an old key's 401 must not outlive it (docs/gohan/38 review S2)
const voiceKeyChanged = (id: unknown) => {
  if (id === "azure") voiceRecent.resetTts(); else if (id === "openai") voiceRecent.resetStt(); else return;
  voiceChanged();
};
const health = buildHealth({
  voice: { env: () => process.env, recent: voiceRecent },
  dataDir: dataDir(), grant: () => grant, notion: () => notionT, agentSaveError: () => agentSvc.saveError, agentsEnabled,
  // Inspect local recovery state only. A later successful inspection can clear an earlier read failure;
  // unknown effects remain visible until the author resolves them on their own cards.
  recoveries: async () => {
    const lines: string[] = [];
    for (const [label, check] of [
      ["发信", async () => (await unknownAttempts(mailRecords)).length],
      ["日历", async () => (await calendarRecords.openIntents()).length],
      ["导出", async () => (await cloudExporter.openCreates()).length],
    ] as const) {
      try { const n = await check(); recoveryFailures.delete(`${label}恢复检查失败`); if (n) lines.push(`${label}有 ${n} 项结果不确定，请在助理页核对`); }
      catch { recoveryFailures.add(`${label}恢复检查失败`); }
    }
    return [...recoveryFailures, ...lines];
  },
  ...(process.env.SP_DATA_DIR ? { schedule: launchd.mode === "fake" ? () => scheduleStatus(NIGHTLY_LABEL, launchdDeps) : async () => ({ installed: false, plist: "", loaded: false, nodeExists: false, tsxExists: false, lastExit: null, runs: null, next: "" }), codexBinary: async () => process.env.SP_CODEX_BIN || null } : {}),
});
health.start();
// M5-P0 safety base (PLAN_M5_P0.md): every action — incl. the just-in-time project permission —
// is a server-side pending action confirmed only by the author's click; sessions are issued here
// (taint + "just this once" grants live with them); one Stop aborts everything.
let actionService: ActionService | null = null;
function getActions(): ActionService {
  if (actionService) return actionService;
  // PLAN_IMPROVE 1.10: the wiring lives in services.ts (tested with fakes); getters for everything relink reassigns
  actionService = buildServices({
    dataDir: dataDir(),
    readOnly: !!process.env.SP_DATA_DIR && process.env.SP_READ_ONLY === "1", // 0.1 live timing runs, data copies only
    jobTracker: process.env.SP_JOB_TRACKER === "1",
    mailDry,
    ...(process.env.SP_DATA_DIR ? {} : { trash: realTrasher }),
    docs: getDocs, model: process.env.MODEL_ASSISTANT || "claude-opus-5-5", createModel: (params, o) => anthropicCreate()(params, o),
    transcript: (sid) => getAssistant().transcript(sid),
    search: searchService, exporter: cloudExporter,
    exportAvailable: () => [notionT && "notion", driveW && "gdocs"].filter(Boolean) as ("notion" | "gdocs")[],
    gcal: () => gcal, calendarRecords, agentSvc, agentProjects, relaySvc,
    gmail: () => gmail, canSendMail, self: () => grant?.email ?? "", mailRecords, parse: () => anthropicParse({ effort: "low" }),
    findSource: async (id) => (await discoverSources(knownRepos())).find((x) => x.id === id && !forbiddenDir(x.path)) ?? null,
    inbox: inboxPush,
  }).actions;
  return actionService;
}
const knownRepos = () => [configuredRepoPath(), sourceRepo()].filter((p): p is string => !!p);
// The key is read per call because 连接服务 can save one after the assistant exists. One client per key.
let assistantClient: { key: string | undefined; create: ReturnType<typeof anthropicCreate> } | null = null;
const assistantModel: ReturnType<typeof anthropicCreate> = async (params, opts) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (assistantClient?.key !== key || !assistantClient) assistantClient = { key, create: anthropicCreate(key, undefined, undefined, process.env.MODEL_HEDGE_FALLBACK || "claude-sonnet-5-5") };
  return assistantClient.create(params, opts);
};
function getAssistant(): Assistant {
  const consent = new ConsentStore(dataDir());
  assistant ??= new Assistant(new JsonWikiStore(path.join(dataDir(), "wiki")), assistantModel, {
    model: process.env.MODEL_ASSISTANT || "claude-opus-5-5",
    logDir: path.join(dataDir(), "assistant"),
    daySendable: () => createDaySendable({ dataDir: dataDir() }), // 61 step 1: a fresh check per search
    authorLine: (day, conv, at) => authorLineAt(dataDir(), day, conv, at), // 61 step 6 (B2): quote_own_words reads the log again
    weekSummary: (today, now) => weekSummary(new NightlyPaths(dataDir()), today, { now }), // 61 step 7 (B2): week_summary reads afresh
    usageDir: path.join(dataDir(), "usage"), // PLAN_RELIABILITY R3: counts only
    brokenRecords: async () => health.snapshot().checks.filter((x) => !x.ok && x.level !== "checking").map((x) => x.line),
    actions: getActions(),
    search: searchService,
    web: webReader,
    calendar: () => gcal,
    mail: () => gmail,
    cloud: cloudDocs,
    // Fix 1: job mail's fixed conditions — the tracker only of a project the author ALLOWED (same switch as Claude Code)
    jobMail: async () => {
      const rules = await readRules(dataDir());
      const cfgs = await readProjectConfigs(dataDir());
      for (const p of await changeProjects()) { const c = cfgs[p.id]?.tracker; if (c) return { rules, companies: await openCompanies(p.path, c).catch(() => []), project: p.label }; }
      return { rules, companies: [], project: null };
    },
    agents: { allowed: agentProjects, start: (p, u, m) => agentSvc.start(p, u, m), get: (id) => agentSvc.get(id), list: () => agentSvc.list(), view: (t) => agentSvc.view(t),
      billing: (p) => agentSvc.claudeBilling(p), // docs/gohan/69a §1.3: API billing → always a card first
      relay: async (p, u, plan, m) => relaySvc.view(await relaySvc.start(p, u, plan, m)),
      relayView: async (id) => { const r = relaySvc.get(id); return r ? relaySvc.view(r) : null; } },
    docs: {
      titles: async () => promptDocTitles(await getDocs().list()),
      read: (ref, session) => readDocForAssistant(getDocs(), ref, session),
    },
    projects: {
      list: async () => (await discoverSources(knownRepos())).filter((s) => !forbiddenDir(s.path)), // §3: never offered, never read
      allowed: async (src, conv) => !forbiddenDir(src.path) && (!!getActions().sessions.peek(conv)?.onceGrants.has(src.id) || (await consent.decision(src.id)) === "granted"), // a forbidden folder stays refused even with an old grant
      dayText: (src, day) => projectDayText(src, day),
    },
    practiceTopics: async () => {
      const repoPath = configuredRepoPath();
      if (!repoPath) return [];
      const projectId = new LocalPathSource(repoPath).id();
      return (await buildSpeakingMap(new JsonStore(dataDir()), projectId)).map((t) => t.topic);
    },
    replyLang,
    projectPractice: () => !!configuredRepoPath(), // 59 §7 (2c): no project → 练口语 is English chat practice, not REPO_NOT_CONFIGURED
  });
  return assistant;
}

// In-memory engine registry (single-user, local; session lifetime only).
const engines = new Map<string, { engine: SessionEngine; store: JsonStore; projectId: string; glossary: ProjectGlossary | null }>();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const h = (k: string) => (req.headers[k] as string | undefined) ?? undefined;
    const g = checkRequest({ method: req.method ?? "GET", path: url.pathname, host: h("host"), origin: h("origin"), contentType: h("content-type"), cookie: h("cookie"), fetchSite: h("sec-fetch-site") }, { port: PORT, token: TOKEN });
    if (!g.ok) return send(res, g.status, JSON.stringify({ error: g.reason }));

    // ---- PLAN_BROWSER P4: the two routes of OUR Chrome extension (no cookie). Origin + token are checked from the
    // headers BEFORE any body is read; CORS answers exactly that origin, never credentials (review 4 #1, #6). ----
    if (url.pathname === "/api/clip" || url.pathname === "/api/clip/pair") {
      const origin = h("origin") ?? "";
      clipExt = await readClipExt(dataDir()); // a damaged identity must not unpin the extension origin
      const pairing = url.pathname === "/api/clip/pair";
      if (!(await clipPairing.originAllowed(origin, pairing))) return send(res, 403, JSON.stringify({ error: "not the paired extension" }));
      const cors = corsHeaders(origin);
      if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
      for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (!(h("content-type") ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, JSON.stringify({ error: "json only" }));
      if (pairing) {
        const body = JSON.parse((await readCapped(req, PAIR_BODY_MAX).catch(() => Buffer.from("{}"))).toString("utf8") || "{}");
        const r = await clipPairing.pair(String(body.code ?? ""), origin);
        return "token" in r ? send(res, 200, JSON.stringify({ token: r.token })) : send(res, r.status, JSON.stringify({ error: r.error }));
      }
      const bearer = /^Bearer ([a-f0-9]{64})$/.exec(h("authorization") ?? "")?.[1] ?? "";
      if (!bearer || !(await clipPairing.check(bearer, origin))) return send(res, 401, JSON.stringify({ error: "需要重新连接" }));
      if (!clipInbox.rateOk()) return send(res, 429, JSON.stringify({ error: "这一小时发得太多了" }));
      let raw: Buffer;
      try { raw = await readCapped(req, CLIP_BODY_MAX); } catch { return send(res, 413, JSON.stringify({ error: "这一页太大了" })); }
      let body: any;
      try { body = JSON.parse(raw.toString("utf8")); } catch { return send(res, 400, JSON.stringify({ error: "bad json" })); }
      const c = validClip(body);
      if ("error" in c) return send(res, 400, JSON.stringify({ error: c.error }));
      const t = await clipText(c); // the raw HTML is dropped here — only the text is kept (review 4 #8)
      if (!t.text.trim()) return send(res, 422, JSON.stringify({ error: "这一页没有读到文字（可能都是图片）" }));
      // only an extension OLDER than the files installed is told to reload (21 §22: 顺带改 — never a downgrade)
      const update = !!clipExt && clipNeedsReload(clipExt.version, String(body.version ?? ""));
      const priv = privatePage(c.url);
      if (c.action === "save") {
        // the author's click in our own popup is the confirmation; an undo toast follows on the assistant page
        const when = new Date().toLocaleString("zh-CN", { hour12: false });
        const e = await getDocs().create({ title: t.title, kind: "web", body: `来源：${clipSource(c.url)} · 读取于 ${when} · 从 Chrome 发来${t.truncated ? " · 只读了前面一部分" : ""}\n\n${t.text}`, origin: "assistant", external: true, sources: [clipSource(c.url)] });
        const saved = "s_" + e.id;
        savedClips.set(saved, { id: e.id, hash: e.hash, until: Date.now() + 10 * 60_000 });
        clipInbox.emit("event", { type: "saved", saved, title: t.title, private: priv });
        return send(res, 200, JSON.stringify({ ok: true, title: t.title, update }));
      }
      clipInbox.add({ action: "read", url: c.url, title: t.title, site: t.site, text: t.text, private: priv, truncated: t.truncated });
      return send(res, 200, JSON.stringify({ ok: true, title: t.title, pages: clipPages, update }));
    }

    // ---- Cloud STT: audio blob in, transcript out (turn-based) ----
    if (req.method === "POST" && url.pathname === "/api/stt") {
      const reg = engines.get(url.searchParams.get("session") ?? "");
      const audio = await readCapped(req, STT_BODY_MAX);
      if (!audio.length) return send(res, 400, JSON.stringify({ error: "empty audio" }));
      const mimeType = (req.headers["content-type"] as string) || "audio/webm";
      // 59 §6.3: `lang` is one code or a list — the conversation page sends zh,en (two languages[] for gpt-transcribe)
      // and no hint; zh alone (an older page) keeps the Simplified hint (Traditional came back once, 2026-10-30); no lang =
      // auto + the project glossary (practice, unchanged). The transcript is never rewritten.
      const languages = sttLanguages(url.searchParams.get("lang"));
      const prompt = sttPromptFor(languages, sttPromptFromGlossary(reg?.glossary ?? null));
      try {
        const provider = new OpenAiSttProvider(speechFetch ? { fetchImpl: speechFetch } : {});
        let { text } = await provider.transcribe(audio, { mimeType, prompt, ...(languages.length ? { language: languages } : {}) });
        if (isHintEcho(text)) text = ""; // only the hint (an echo on silence) = nothing heard, on every path
        voiceRecent.sttOk(); voiceChanged();
        await keepSttAudio(dataDir(), audio, { mimeType, transcript: text, prompt }).catch(() => null);
        return send(res, 200, JSON.stringify({ raw_transcript: text, provider: provider.id() }));
      } catch (err: any) {
        // No key / API failure → tell the browser to fall back (browser STT / text).
        voiceRecent.sttFailed(voiceStatusOf(err)); voiceChanged();
        const setup = setupFix(err, "openai");
        return send(res, 502, JSON.stringify({ error: setup?.message ?? err?.message ?? "stt failed", fallback: true, ...(setup ? { setup } : {}) }));
      }
    }

    // ---- M3.2b turn-detector trace: per-turn mic level / threshold / decision, kept LOCAL
    // (data/vad-logs) so a real-mic cut-off can be diagnosed from data instead of guessed ----
    if (req.method === "POST" && url.pathname === "/api/vadlog") {
      await appendVadTurn(dataDir(), JSON.parse((await readBody(req)) || "{}")); // numbers and fixed words only (core/voiceDiag.ts)
      return send(res, 200, JSON.stringify({ ok: true }));
    }

    // Numbers from the page about how a real voice turn went (core/voiceDiag.ts)
    if (req.method === "POST" && url.pathname === "/api/voice-diag") {
      await appendVoiceRow(dataDir(), JSON.parse((await readCapped(req, 2048)).toString("utf8") || "{}"));
      return send(res, 200, "{}");
    }

    // The page says it's in use: one boolean, stored as daily totals (adoption metric, core/presence.ts)
    if (req.method === "POST" && url.pathname === "/api/presence") {
      const body = JSON.parse((await readCapped(req, 256)).toString("utf8") || "{}");
      await presence.tick(body.focused === true);
      return send(res, 200, "{}");
    }

    // ---- M3.2 cloud TTS: a real voice (browser TTS stays as the offline fallback) ----
    if (req.method === "POST" && url.pathname === "/api/tts") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const text = String(body.text ?? "").trim();
      if (!text) return send(res, 400, JSON.stringify({ error: "empty text" }));
      if (text.length > TTS_TEXT_MAX) return send(res, 413, JSON.stringify({ error: "text too long", fallback: true })); // the browser falls back to its own voice
      let ttsId: string | null = null;
      try {
        const tts = createTtsProvider(speechFetch ? { fetchImpl: speechFetch } : {});
        ttsId = tts.id();
        // 59 §5.1: en-US only when the reply language is 英文; 59 §7 (2c): or while the page's conversation (body.session, only
        // looked up — never used as a language) is in English chat practice. No session → exactly as before.
        const sid = typeof body.session === "string" && body.session.length <= 200 ? body.session : "";
        const lang = practiceSpeechLang(await replyLang.get(), !!sid && !!assistant?.chatPracticeOn(sid));
        if (body.stream === true && process.env.TTS_STREAM !== "0") {
          const stream = await tts.openStream(text, { voice: body.voice, lang });
          voiceRecent.ttsOk(ttsId); voiceChanged(); // the first chunk arrived: the cloud voice is speaking
          return await pipeSpeech(res, stream);
        }
        const { audio, mime } = await tts.synthesize(text, { voice: body.voice, lang });
        voiceRecent.ttsOk(ttsId); voiceChanged();
        return send(res, 200, audio, mime);
      } catch (err: any) {
        // docs/gohan/38: no Azure key → the system voice by design; not a failure, nothing to fix
        if (err instanceof SystemVoiceByDesign) return send(res, 503, JSON.stringify({ error: err.message, fallback: true, systemVoice: true }));
        voiceRecent.ttsFailed(ttsId ?? String(process.env.TTS_PROVIDER || ""), voiceStatusOf(err)); voiceChanged();
        // No key / API failure → tell the browser to fall back to its own speechSynthesis.
        // name the service that actually failed: an Azure key in .env reads replies with Azure even without TTS_PROVIDER
        const setup = setupFix(err, ttsId?.startsWith("azure") || ttsChoice().provider === "azure" ? "azure" : "openai");
        return send(res, 502, JSON.stringify({ error: setup?.message ?? err?.message ?? "tts failed", fallback: true, ...(setup ? { setup } : {}) }));
      }
    }

    // ---- M2 Speaking Map: the practiceable topics + per-topic state ----
    if (req.method === "GET" && url.pathname === "/api/map") {
      const repoPath = configuredRepoPath();
      if (!repoPath) return send(res, 200, JSON.stringify({ topics: [], suggested: null }));
      const projectId = new LocalPathSource(repoPath).id();
      const store = new JsonStore(dataDir());
      const entries = await buildSpeakingMap(store, projectId);
      return send(res, 200, JSON.stringify({ topics: entries, suggested: suggestNext(entries) }));
    }

    // ---- M3.3 live grounding: has the code moved since we indexed it? ----
    if (req.method === "GET" && url.pathname === "/api/freshness") {
      const repoPath = configuredRepoPath();
      if (!repoPath) return send(res, 200, JSON.stringify({ stale: false, indexedCommit: null, currentCommit: null }));
      const source = new LocalPathSource(repoPath);
      const projectId = source.id();
      const store = new JsonStore(dataDir());
      const indexed = (await store.getSignpost(projectId))?.repo_commit ?? null;
      const current = await source.commit();
      return send(res, 200, JSON.stringify({ stale: isStale(indexed, current), indexedCommit: indexed, currentCommit: current }));
    }

    // ---- M3.3 live grounding: refresh from the code (no-op when unchanged) ----
    if (req.method === "POST" && url.pathname === "/api/refresh") {
      const repoPath = configuredRepoPath();
      if (!repoPath) return send(res, 200, JSON.stringify({ stale: false, newTopics: [], regrounded: [], carriedVerifications: 0 }));
      const source = new LocalPathSource(repoPath);
      const projectId = source.id();
      const store = new JsonStore(dataDir());
      const oldSignpost = await store.getSignpost(projectId);
      const current = await source.commit();
      if (!isStale(oldSignpost?.repo_commit ?? null, current)) {
        return send(res, 200, JSON.stringify({ stale: false, newTopics: [], regrounded: [], carriedVerifications: 0 }));
      }
      // Stale → re-ground. Snapshot vouched claims first so confirmations/corrections survive.
      const before = await store.listClaims(projectId);
      await ingest({ repoPath, forceReingest: true }); // refresh signpost + the default topic
      const freshTopics = (await store.getSignpost(projectId))?.candidate_topics ?? [];
      const newTopics = compareTopics(oldSignpost?.candidate_topics ?? [], freshTopics).added;
      // Re-ground every PRACTICED topic (one with a unit) so its claims reflect the new code.
      const units = await store.listUnits(projectId);
      const regrounded: string[] = [];
      for (const u of units) { await ingest({ repoPath, topic: u.topic, forceReingest: true }); regrounded.push(u.topic); }
      // Carry the builder's confirmations/corrections across the re-ground, then invalidate
      // the practiced units so they rebuild from the fresh + preserved claims.
      const after = await store.listClaims(projectId);
      const preserved = preserveUserVerification(before, after);
      let carried = 0;
      for (const c of preserved) {
        const cur = after.find((x) => x.id === c.id);
        if (cur && cur.user_status !== c.user_status) { await store.saveClaim(c); carried++; }
      }
      const plans = await store.listSessionPlans(projectId);
      for (const u of units) {
        for (const p of plans.filter((p) => p.unit_id === u.id)) await store.deleteSessionPlan(projectId, p.id);
        await store.deleteUnit(projectId, u.topic);
      }
      return send(res, 200, JSON.stringify({ stale: true, newTopics, regrounded, carriedVerifications: carried }));
    }

    // ---- M3.1 Learning Journal: longitudinal progress, weaknesses, what to revisit ----
    if (req.method === "GET" && url.pathname === "/api/journal") {
      const repoPath = configuredRepoPath();
      if (!repoPath) return send(res, 200, JSON.stringify({ topics: [], weaknesses: [], revisit: [] }));
      const projectId = new LocalPathSource(repoPath).id();
      const store = new JsonStore(dataDir());
      const journal = await buildJournal(store, projectId);
      return send(res, 200, JSON.stringify(journal));
    }

    // ---- M2 confirm/correct: the builder vouches for (or fixes) a claim ----
    if (req.method === "POST" && url.pathname === "/api/claim/confirm") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const repoPath = configuredRepoPath();
      if (!repoPath) return send(res, 400, JSON.stringify({ error: REPO_NOT_CONFIGURED }));
      const projectId = new LocalPathSource(repoPath).id();
      const store = new JsonStore(dataDir());
      const status = body.status === "corrected" ? "corrected" : body.status === "confirmed" ? "confirmed" : "unconfirmed";
      try {
        const { claim, rebuiltTopics } = await confirmClaim(store, projectId, String(body.claimId ?? ""), status, body.correction);
        return send(res, 200, JSON.stringify({ ok: true, rebuiltTopics, claim: { id: claim.id, user_status: claim.user_status, user_correction: claim.user_correction } }));
      } catch (e: any) {
        return send(res, 400, JSON.stringify({ error: e?.message ?? "confirm failed" }));
      }
    }

    // ---- M1 voice session ----
    if (req.method === "POST" && url.pathname === "/api/session/start") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const repoPath = body.repoPath || configuredRepoPath();
      if (!repoPath) return send(res, 400, JSON.stringify({ error: REPO_NOT_CONFIGURED }));
      const topic = typeof body.topic === "string" && body.topic ? body.topic : "product-overview";
      const projectId = new LocalPathSource(repoPath).id();
      const store = new JsonStore(dataDir());
      const audit = new AuditLog(store.dir(projectId), "session-" + new Date().toISOString().replace(/[:.]/g, "-"));
      // M2 W0: build the unit/plan on demand for ANY topic (lazy grounding, then cached) —
      // no more "Run `npm run unit` first" hard error, no hardcoded product-overview.
      let prepared;
      try {
        prepared = await prepareTopic(store, () => new AnthropicClient(audit), projectId, topic, repoPath);
      } catch (e: any) {
        return send(res, 400, JSON.stringify({ error: `Could not prepare topic "${topic}": ${e?.message ?? e}` }));
      }
      const { unit, plan, focus, glossary } = prepared;
      // M3.1 continuity: a one-line "welcome back" grounded in this topic's history.
      const journalNow = await buildJournal(store, projectId);
      const continuity = continuityLine(journalNow.topics.find((t) => t.topic === topic) ?? { attempts: [] } as any);
      const engine = new SessionEngine(unit, plan, new AnthropicClient(audit), { focus, glossary: glossary ?? undefined, continuity });
      const reply = await engine.start();
      const sid = engine.getSession().id;
      engines.set(sid, { engine, store, projectId, glossary });
      await store.saveSession(engine.getSession());
      return send(res, 200, JSON.stringify({ sessionId: sid, agent: reply.agent, done: reply.done, view: engine.view() }));
    }

    if (req.method === "POST" && url.pathname === "/api/session/turn") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const reg = engines.get(body.sessionId);
      if (!reg) return send(res, 404, JSON.stringify({ error: "unknown session" }));
      const raw: string = String(body.raw ?? "");
      const modality: "voice" | "text" = body.modality === "voice" ? "voice" : "text";
      // Normalize TERMS only (glossary); raw kept for attribution; vague phrases preserved.
      const norm = reg.glossary ? normalizeTranscript(raw, reg.glossary) : { normalized: raw, corrections: [] };
      const reply = await reg.engine.respond(raw, {
        normalized: norm.normalized,
        modality,
        corrections: norm.corrections,
        selfFlag: !!body.selfFlag,
      });
      await reg.store.saveSession(reg.engine.getSession());
      if (reply.done) engines.delete(body.sessionId);
      return send(
        res,
        200,
        JSON.stringify({
          agent: reply.agent,
          done: reply.done,
          raw,
          normalized: norm.normalized,
          corrections: norm.corrections,
          view: reg.engine.view(),
        }),
      );
    }

    if (req.method === "POST" && url.pathname === "/api/ingest") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const repoPath = body.repoPath || configuredRepoPath();
      if (!repoPath) return send(res, 400, JSON.stringify({ error: REPO_NOT_CONFIGURED }));
      const result = await ingest({
        repoPath,
        topic: body.topic || undefined,
        forceReingest: !!body.reingest,
      });
      return send(res, 200, JSON.stringify(result));
    }

    if (req.method === "GET" && url.pathname === "/api/excerpt") {
      const project = url.searchParams.get("project") ?? "";
      const file = url.searchParams.get("file") ?? "";
      const start = Number(url.searchParams.get("start") ?? "1");
      const end = Number(url.searchParams.get("end") ?? String(start + 20));
      const store = new JsonStore(dataDir());
      const proj = await store.getProject(project);
      if (!proj) return send(res, 404, JSON.stringify({ error: "unknown project" }));
      const source = new LocalPathSource(proj.source.path_or_url);
      if (!(await source.exists(file)))
        return send(res, 404, JSON.stringify({ error: "file not found", file }));
      const total = await source.lineCount(file);
      const raw = await source.readLines(file, start, end);
      return send(res, 200, JSON.stringify({ file, start, end, total, excerpt: redact(raw) }));
    }

    if (req.method === "GET" && url.pathname === "/api/audit") {
      const project = url.searchParams.get("project") ?? "";
      const file = await latestAudit(project);
      if (!file) return send(res, 200, JSON.stringify({ entries: [] }));
      const text = await fs.readFile(file, "utf8").catch(() => "");
      const entries = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
      return send(res, 200, JSON.stringify({ file, entries }));
    }

    // ---- docs/gohan/49 §1.4 「看文字」: today's conversation, read only (todayLog.ts) ----
    if (req.method === "GET" && url.pathname === "/api/assistant/today") {
      const granted = new Set(grantedProjects(await new ConsentStore(dataDir()).all()).map((p) => p.id));
      return send(res, 200, JSON.stringify(await readToday(path.join(dataDir(), "assistant"), new Date().toLocaleDateString("sv-SE"), granted)));
    }

    // ---- 59 §5.1 (2a): the reply language, for the conversation page's label (changed only by the author's words) ----
    if (req.method === "GET" && url.pathname === "/api/reply-language") {
      const mode = await replyLang.get();
      // 59 §7 (2c): with ?session= also whether English chat practice is on in that conversation (memory only; the label after a reload)
      const sid = url.searchParams.get("session") ?? "";
      return send(res, 200, JSON.stringify({ mode, label: REPLY_LANG_LABEL[mode], speechLang: speechLang(mode), ...(sid ? { chatPractice: !!assistant?.chatPracticeOn(sid) } : {}) }));
    }

    // ---- M4 personal assistant: one spoken turn (text in → reply + what to show) ----
    if (req.method === "POST" && url.pathname === "/api/assistant/turn") {
      const receivedAt = Date.now(); // 0.1 timing: before the body is read
      const body = JSON.parse((await readBody(req)) || "{}");
      const text = String(body.text ?? "").trim();
      if (!text) return send(res, 400, JSON.stringify({ error: "empty text" }));
      // the SERVER issues the session (unknown/expired id → a fresh, clean one — fail closed)
      const session = getActions().sessions.get(typeof body.sessionId === "string" ? body.sessionId : undefined);
      // 61 step 3: body.example (a home-page example) is checked against the fixed sentence inside turn() (examples.ts)
      // docs/gohan/15 §3: sentences while the model writes, only with REPLY_STREAM=1 and a page that asks (default: JSON)
      if (replyStreamOn(process.env, body)) return sendTurnStream(res, session, (signal, onSentence) => getAssistant().turn(session.id, text, session, undefined, { receivedAt, signal, onSentence, example: body.example }));
      return turnReply(res, session, (signal) => getAssistant().turn(session.id, text, session, undefined, { receivedAt, signal, example: body.example }));
    }

    // ---- docs/gohan/21 §21: the first-time checklist — facts already on record, nothing granted here. POST only stores
    // 「以后再说」 for the projects (they stay undecided). ----
    if (url.pathname === "/api/setup") {
      const file = path.join(dataDir(), "setup.json");
      if (req.method === "POST") {
        let body: any;
        try { body = JSON.parse((await readCapped(req, 1024)).toString("utf8") || "{}"); } catch { return send(res, 400, JSON.stringify({ error: "bad request" })); }
        if (!body || typeof body !== "object" || typeof body.later !== "boolean" || Object.keys(body).length !== 1) return send(res, 400, JSON.stringify({ error: "bad request" }));
        await writeJsonAtomic(file, body.later ? { projectsLater: new Date().toISOString() } : {}, 0o600);
      } else if (req.method !== "GET") return send(res, 405, "{}");
      const consent = new ConsentStore(dataDir());
      const conn = connections.status();
      const [agents, subscription, policy, sources, rec] = await Promise.all([
        // the same lookup as the Codex card (GET /api/connections/agents) — else 第一次设置 and the card can disagree
        agentConnections({ enabled: agentsEnabled, dataDir: dataDir(), env: process.env, find: codexFind, probe: reverify.running }),
        subscriptionConsented(consent).catch(() => false),
        consent.policy().catch(() => null),
        discoverSources(knownRepos()).catch(() => []),
        readJsonStrict<{ projectsLater?: string }>(file).catch(() => null),
      ]);
      const nightlyCfg = await readConfig(new NightlyPaths(dataDir()));
      // home: whether the home page says 「还差 N 步」 — a data copy only when it stands in for a first run (as the redirect)
      return send(res, 200, JSON.stringify({ home: !process.env.SP_DATA_DIR || process.env.SP_FIRST_RUN === "1", ...setupSteps({
        missingKeys: conn.providers.filter((p) => p.required && !p.connected).map((p) => p.label),
        // 47 §1.1: the switch on AND the job really there; a first sentence on record today or before
        nightly: { enabled: nightlyCfg.enabled, installed: await nightlyOn(launchd).catch(() => false) }, // plist there AND loaded
        spoken: await hasSpoken(path.join(dataDir(), "assistant")),
        agents, subscription, googleLinked: !!grant, policy: !!policy, later: !!rec?.projectsLater,
        homeMoodAsked: nightlyCfg.homeMood !== undefined,
        // her projects only: Gohan's own code and forbidden folders leave nothing for her to confirm (21 §23.3 S2-1)
        projects: sources.filter((s) => !forbiddenDir(s.path) && !isGohanOwn(s.path)).length,
      }) }));
    }

    // ---- PLAN_CLOUD_DOCS: Notion connection (session cookie, same-origin; body ≤ 4 KB) ----
    if (url.pathname === "/api/connections" || url.pathname.startsWith("/api/connections/")) {
      let body: any = {};
      if (req.method === "POST") { try { body = JSON.parse((await readCapped(req, 4096)).toString("utf8") || "{}"); } catch { return send(res, 400, JSON.stringify({ error: "bad request" })); } }
      try {
        switch (`${req.method} ${url.pathname}`) {
          case "GET /api/connections": return send(res, 200, JSON.stringify(connections.status()));
          case "GET /api/connections/agents": return send(res, 200, JSON.stringify({ agents: await agentConnections({ enabled: agentsEnabled, dataDir: dataDir(), env: process.env, find: codexFind, probe: reverify.running }) }));
          case "POST /api/connections/connect": await connections.connect(body.id, body.key, body.region); voiceKeyChanged(body.id); return send(res, 200, JSON.stringify(connections.status()));
          case "POST /api/connections/disconnect": await connections.disconnect(body.id); voiceKeyChanged(body.id); return send(res, 200, JSON.stringify(connections.status()));
        }
      } catch (e) {
        return send(res, 400, JSON.stringify({ error: e instanceof ConnectionError ? e.message : "没有保存，请再试一次。" }));
      }
      return send(res, 404, JSON.stringify({ error: "not found" }));
    }
    // ---- docs/gohan/16 §5, §13 B20 (S9; optional since F6): team folders — paste a folder link, bind it to a project card. The author's
    // clicks only (same-origin POST, body ≤ 4 KB); the model has no tool for any of this.
    if (url.pathname === "/api/drive/folders" || url.pathname.startsWith("/api/drive/folders/")) {
      let body: any = {};
      if (req.method === "POST") { try { body = JSON.parse((await readCapped(req, 4096)).toString("utf8") || "{}"); } catch { return send(res, 400, JSON.stringify({ error: "bad request" })); } }
      // the project cards to bind to: wiki pages of type project, read only (a broken page is just not offered)
      const cards = (await new JsonWikiStore(path.join(dataDir(), "wiki")).listReadablePages().catch(() => [])).filter((p) => p.type === "project").map((p) => ({ slug: p.slug, title: p.title }));
      const slugs = new Set(cards.map((c) => c.slug));
      const view = () => ({ connected: !!driveT, error: teamFolders.error(), projects: cards,
        folders: teamFolders.all().map((f) => ({ ...f, project: boundProject(f, slugs), projectMissing: !!f.project && !slugs.has(f.project) })) });
      const bad = (status: number, error: string) => send(res, status, JSON.stringify({ ...view(), error }));
      try {
        switch (`${req.method} ${url.pathname}`) {
          case "GET /api/drive/folders": return send(res, 200, JSON.stringify(view()));
          case "POST /api/drive/folders/add": {
            if (!driveT) return bad(409, "先在上面添加「云端硬盘」，再绑定团队文件夹。");
            const id = folderIdFromLink(String(body.link ?? ""));
            if (!id) return bad(400, "这不像云端硬盘文件夹的链接。在云端硬盘里打开文件夹，复制浏览器地址栏里的链接。");
            if (teamFolders.ids().includes(id)) return bad(409, "这个文件夹已经选过了。");
            const f = await cloudDocs.describeFolder(id).catch((e) => e as Error);
            if (f instanceof Error) return bad(400, f instanceof CloudError ? f.message : "没有查到这个文件夹，请再试一次。");
            await teamFolders.add(f);
            return send(res, 200, JSON.stringify(view()));
          }
          case "POST /api/drive/folders/remove": await teamFolders.remove(String(body.id ?? "")); return send(res, 200, JSON.stringify(view()));
          case "POST /api/drive/folders/bind": {
            const project = body.project == null || body.project === "" ? null : String(body.project);
            if (project !== null && !slugs.has(project)) return bad(400, "没有这张项目卡片。");
            await teamFolders.bind(String(body.id ?? ""), project);
            return send(res, 200, JSON.stringify(view()));
          }
        }
      } catch (e) {
        return bad(400, e instanceof Error && e.message ? e.message.slice(0, 200) : "没有保存，请再试一次。");
      }
      return send(res, 404, JSON.stringify({ error: "not found" }));
    }
    if (url.pathname.startsWith("/api/notion/")) {
      let body: any = {};
      if (req.method === "POST") { try { body = JSON.parse((await readCapped(req, 4096)).toString("utf8") || "{}"); } catch { return send(res, 400, JSON.stringify({ error: "bad request" })); } }
      switch (`${req.method} ${url.pathname}`) {
        // §4.2: the author pastes the Notion token on our own page; it goes to the Keychain and never back
        case "GET /api/notion/status": {
          if (notionT && !notionWorkspace) notionWorkspace = await cloudDocs.notionMe().then((m) => m.workspace || "已连接").catch(() => "");
          return send(res, 200, JSON.stringify({ connected: !!notionT, workspace: notionWorkspace, gdocs: !!driveT }));
        }
        case "POST /api/notion/connect": {
          if (process.env.SP_DATA_DIR) return send(res, 400, JSON.stringify({ error: "测试副本不连接真的 Notion" }));
          // the token only goes to the Keychain — never back in a response (21 §18.2 S2-3)
          const r = await connectNotion(body.token, {
            verify: (token) => new CloudDocs(() => ({ notion: notionTransport(async () => token) })).notionMe(),
            save: async (token) => (await notionStore()).set("token", token),
          });
          if (r.status !== 200) return send(res, r.status, JSON.stringify(r.body));
          await loadCloud();
          notionWorkspace = r.body.workspace;
          health.invalidate(["notion"]);
          void health.refresh(true, ["notion"]);
          return send(res, 200, JSON.stringify({ connected: true, workspace: notionWorkspace }));
        }
        case "POST /api/notion/disconnect": {
          // 70 A6: a failed Keychain delete is reported (still connected); otherwise the reload decides the answer
          const real = !process.env.SP_DATA_DIR;
          const r = await disconnectNotion({
            ...(real ? { remove: async () => (await notionStore()).delete("token"), reload: () => loadCloud() } : {}),
            clear: () => { notionT = null; notionWorkspace = ""; },
            connected: () => !!notionT,
          });
          health.invalidate(["notion"]);
          void health.refresh(true, ["notion"]);
          return send(res, r.status, JSON.stringify(r.body));
        }
      }
      return send(res, 404, "{}");
    }

    // ---- PLAN_BROWSER P4: the assistant page's side of clips (session cookie, same-origin) ----
    if (url.pathname.startsWith("/api/clips/")) {
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/clips/events": {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          res.write(": hello\n\n");
          clipPages++;
          const on = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
          clipInbox.on("event", on);
          const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
          req.on("close", () => { clipPages--; clipInbox.off("event", on); clearInterval(ping); });
          return;
        }
        case "GET /api/clips/list": return send(res, 200, JSON.stringify({ clips: clipInbox.list() }));
        case "GET /api/clips/status": {
          clipExt = await readClipExt(dataDir());
          const inst = await clipInstalled(dataDir(), clipDir);
          const bundled = await bundledClipVersion().catch(() => null);
          return send(res, 200, JSON.stringify({ ...(await clipPairing.status()), installed: !!inst, version: inst?.version ?? null, codeOpen: clipPairing.codeOpen(),
            // 21 §22: where it is (shown as ~/…), what this checkout ships, and whether that is NEWER (never a downgrade)
            dir: tildePath(clipDir), bundled, update: !!inst && !!bundled && newerVersion(bundled, inst.version) }));
        }
        case "POST /api/clips/pair-start": {
          clipExt = await readClipExt(dataDir());
          // 21 §22.1 S3-6: no code while nothing is installed — the origin isn't pinned yet, any extension could pair
          if (!(await clipInstalled(dataDir(), clipDir))) return send(res, 409, JSON.stringify({ error: "先准备好扩展，再连接。" }));
          return send(res, 200, JSON.stringify(clipPairing.start()));
        }
        case "POST /api/clips/install": { // nothing from the request is used: the folder and the port are the server's
          let r;
          try { r = await clipInstallOnce(); } catch (e) {
            if (e instanceof ClipInstallRefused || e instanceof StoreBroken) return send(res, 409, JSON.stringify({ error: e.message }));
            throw e;
          }
          if (r === "busy") return send(res, 409, JSON.stringify({ error: "正在准备，请稍等。" }));
          clipExt = r;
          console.log(`[clip] extension ${r.version} written to ${tildePath(r.dir)} (port ${PORT})`);
          return send(res, 200, JSON.stringify({ version: r.version, dir: tildePath(r.dir) }));
        }
        case "POST /api/clips/reveal": { // only the folder on record, and only if it is the fixed one and really there
          const inst = await clipInstalled(dataDir(), clipDir);
          if (!inst) return send(res, 409, JSON.stringify({ error: "扩展还没准备好。" }));
          await clipReveal(path.join(clipDir, "manifest.json"));
          return send(res, 200, JSON.stringify({ ok: true, ...(process.env.SP_DATA_DIR ? { copy: true } : {}) }));
        }
        case "POST /api/clips/disconnect": await clipPairing.disconnect(); return send(res, 200, JSON.stringify({ ok: true }));
        case "POST /api/clips/discard": return send(res, 200, JSON.stringify({ discarded: clipInbox.discard(String(body.id ?? "")) }));
        case "POST /api/clips/undo": {
          const s = savedClips.get(String(body.saved ?? ""));
          if (!s || s.until < Date.now()) return send(res, 409, JSON.stringify({ error: "已经过了撤销时间" }));
          savedClips.delete(String(body.saved));
          await getDocs().trashIfUnchanged(s.id, s.hash);
          return send(res, 200, JSON.stringify({ ok: true }));
        }
        case "POST /api/clips/read": {
          // the first page that claims it gets it; it enters THAT page's conversation as an untrusted block, never as
          // the author's words; a logged-in page counts as private (a later web search needs a card — review 4 #2, #4)
          const c = clipInbox.claim(String(body.id ?? ""));
          if (!c) return send(res, 409, JSON.stringify({ error: "这一页已经在别处读了，或已过期" }));
          const session = getActions().sessions.get(typeof body.sessionId === "string" ? body.sessionId : undefined);
          const page = storePage(session, { url: c.url, finalUrl: c.url, title: c.title, site: c.site, byline: "从 Chrome 发来", text: c.text, truncated: c.truncated, readAt: new Date(c.at).toISOString() });
          session.readPrivate = true;
          return turnReply(res, session, (signal) => getAssistant().turn(session.id, "（我从浏览器发来了一个网页，请读一下）", session, { attached: webPageForModel(page), show: showWebPage(page), external: [clipSource(c.url)] }, { signal }));
        }
      }
      return send(res, 404, JSON.stringify({ error: "unknown clips route" }));
    }

    // WP1b-2: this GET is a synchronous cache read: no network, keychain, helper or check is triggered.
    if (url.pathname === "/api/health" && req.method === "GET") return send(res, 200, JSON.stringify(health.snapshot()));
    // ---- PLAN_IMPROVE 1.2: a send whose outcome is unknown — the author resolves it (no send happens here) ----
    // ---- PLAN_IMPROVE 13.4: what is broken and the author's 修复 (one path: through this server) ----
    if (url.pathname === "/api/repair" && req.method === "GET") {
      const items = await listRepairable(dataDir(), new JsonWikiStore(path.join(dataDir(), "wiki")));
      const ix = await new ExportStore(path.join(dataDir(), "cloud", "exports.json")).load().catch(() => null);
      for (const svc of ix?.needParent ?? []) items.push({ key: `exports:parent:${svc}`, label: svc === "notion" ? "Notion 里「Jarvis」页的记录" : "Google 云端硬盘里「Jarvis」文件夹的记录", rule: "贴一下它的链接（或说那边没有）——不会自动再建一个" });
      return send(res, 200, JSON.stringify({ items }));
    }
    if (url.pathname === "/api/repair" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const key = String(body.key ?? "");
      const svc = getActions();
      // B5: never while an action that depends on the store is held or running
      const busy = (actions: string[]) => [...(svc.pending as any).items.values()].some((p: any) => actions.includes(p.action) && (p.status === "held" || p.status === "executing"));
      if ((key === "mail:ledger" && busy(["mail_send"])) || (key === "exports" && busy(["doc_export"])) || (key === "tasks" && agentSvc.running().length) || (key === "docs" && busy(["doc_save_conversation", "doc_save_research", "doc_save_web", "doc_export"])) || (["calendar:intents", "invitees"].includes(key) && busy(["calendar_create"])))
        return send(res, 409, JSON.stringify({ error: "相关的操作正在进行——等它做完再修" }));
      const m = /^exports:parent:(notion|gdocs)$/.exec(key);
      let note = "";
      if (body.revalidate === true) await revalidateManual(dataDir(), key);
      else if (m) {
        try { await cloudExporter.restoreParent(m[1] as "notion" | "gdocs", typeof body.link === "string" && body.link.trim() ? body.link.trim() : null); }
        catch (e: any) { return send(res, 400, JSON.stringify({ error: String(e?.message ?? e) })); }
      }
      else if (key === "mail:ledger") await repairMailLedger(mailRecords);
      else if (key === "mail:known") { await repairKnown(mailRecords); if (gmail && !process.env.SP_DATA_DIR) void seedKnown(gmail, mailRecords).catch(() => {}); }
      else if (key === "exports") await repairExports(new ExportStore(path.join(dataDir(), "cloud", "exports.json")));
      else if (key === "always") await repairAlways(dataDir());
      else if (key === "consent") await repairConsent(dataDir());
      else if (key === "tasks") { const r = await repairAgentTasks(agentSvc, dataDir()); if (r.skippedManifests.length) note = `有 ${r.skippedManifests.length} 份任务运行清单损坏，未能恢复对应任务；原文件和日志已保留`; }
      else if (key === "docs") await getDocs().repair();
      else if (key === "calendar:intents") await repairCalendarIntents(dataDir());
      else if (["web:budget", "search:today", "clip:pair", "term", "invitees"].includes(key)) await repairRemaining(dataDir(), key);
      else if (key === "audit") { const r = await repairAuditHead(path.join(dataDir(), "actions"), svc.log); if (r.integrityBreak) note = "操作记录中间有被改动或缺失的地方——已经接着往下记，原记录没动"; }
      else if (/^(wiki:|mail:draft:)/.test(key)) await setAside(dataDir(), key, new JsonWikiStore(path.join(dataDir(), "wiki")));
      else return send(res, 400, JSON.stringify({ error: "没有这一项" }));
      health.invalidate(["stores", "recovery"]);
      await health.refresh(true, ["stores", "recovery"]); // local checks only; no unrelated Notion/network probe
      return send(res, 200, JSON.stringify({ ok: true, ...(note ? { note } : {}) }));
    }
    // PLAN_IMPROVE 1.4: an export create whose outcome is unknown — the author looks, then 「我看过了」 (no create here)
    if (url.pathname === "/api/exports/open" && req.method === "GET") return send(res, 200, JSON.stringify({ items: await cloudExporter.openCreates().catch(() => []) }));
    if (url.pathname === "/api/exports/checked" && req.method === "POST") {
      const key = String(JSON.parse((await readBody(req)) || "{}").key ?? "");
      if (!(await cloudExporter.openCreates()).some((x) => x.key === key)) return send(res, 404, JSON.stringify({ error: "没有这一条" }));
      await cloudExporter.resolveCreate(key);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    // PLAN_IMPROVE 1.3: a calendar create whose outcome is unknown — the author looks, then 「已查看」 (no create here)
    if (url.pathname === "/api/calendar/open" && req.method === "GET") return send(res, 200, JSON.stringify({ items: (await calendarRecords.openIntents()).map((x) => ({ id: x.id, title: x.title, start: x.start })) }));
    if (url.pathname === "/api/calendar/checked" && req.method === "POST") {
      const id = String(JSON.parse((await readBody(req)) || "{}").id ?? "");
      if (!(await calendarRecords.openIntents()).some((x) => x.id === id)) return send(res, 404, JSON.stringify({ error: "没有这一条" }));
      await calendarRecords.resolveIntent(id, "checked");
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (url.pathname === "/api/mail/unknown" && req.method === "GET") return send(res, 200, JSON.stringify({ items: await unknownAttempts(mailRecords) }));
    if ((url.pathname === "/api/mail/recheck" || url.pathname === "/api/mail/resolve") && req.method === "POST") {
      const id = String(JSON.parse((await readBody(req)) || "{}").id ?? "");
      const result = url.pathname.endsWith("recheck") ? await recheckAttempt(mailRecords, gmail, id) : await resolveNotSent(mailRecords, gmail, id);
      return send(res, 200, JSON.stringify({ result }));
    }

    // ---- M5-P0: the author's click on a card, Esc (interrupt this session), ⌘. (stop everything) ----
    if (url.pathname.startsWith("/api/actions/")) {
      const svc = getActions();
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
      const sid = String(body.sessionId ?? url.searchParams.get("session") ?? "");
      try {
        switch (`${req.method} ${url.pathname}`) {
          case "POST /api/actions/confirm": {
            // the body carries only id + hash (+ the author's choice) — never the payload
            const clicked = svc.pending.get(String(body.id ?? ""));
            const r = await svc.confirm(String(body.id ?? ""), String(body.hash ?? ""), sid, { alwaysAllow: body.alwaysAllow === true, ...(typeof body.choice === "string" ? { choice: body.choice } : {}) });
            // F12 (UX only — the ledger is the boundary): the draft's other send cards are withdrawn once one is clicked
            if (clicked?.action === "mail_send") {
              const draftOf = (b: string) => { try { return JSON.parse(b).payload?.draftId; } catch { return undefined; } };
              for (const o of svc.pending.forSession(sid)) if (o.action === "mail_send" && o.id !== clicked.id && draftOf(o.bytes) === draftOf(clicked.bytes)) await svc.reject(o.id, sid).catch(() => {});
            }
            // a confirmed search hands its sources card back to the page (the model hears it on the next turn)
            // a confirmed agent task (agent_ask_confirm / agent_change) is shown at once — progress + 停止 while it runs
            // (found in the Codex acceptance run: it only appeared when done)
            const started = typeof (r.result as any)?.taskId === "string" ? agentSvc.get((r.result as any).taskId) : undefined;
            // a confirmed relay card: the relay panel at once (docs/gohan/16 §4A)
            const relayStarted = typeof (r.result as any)?.relayId === "string" ? relaySvc.get((r.result as any).relayId) : undefined;
            const show = (r.result as any)?.show?.kind === "sources" ? (r.result as any).show : started ? { kind: "agent", task: agentSvc.view(started) } : relayStarted ? { kind: "relay", relay: await relaySvc.view(relayStarted) } : null;
            // a calendar event: its links; an invite that went out can't be undone, so no undo id for it
            const cal = (r.result as any)?.htmlLink != null ? { htmlLink: (r.result as any).htmlLink, meetUrl: (r.result as any).meetUrl ?? null, invited: (r.result as any).attendees ?? 0 } : null;
            const executionId = cal && cal.invited > 0 ? null : r.execution?.id ?? null;
            // mail (PLAN_EMAIL §16): a send starts its 10-second countdown; a saved draft brings up its send card at once
            // (an older send card of the same draft is withdrawn — it would show the old text)
            let mail: Record<string, unknown> | null = null;
            const d = r.result as any;
            if (typeof d?.draftId === "string" && typeof d?.mailto === "string") {
              const s = svc.sessions.peek(sid)!;
              for (const p of svc.pending.forSession(sid)) if (p.action === "mail_send" && JSON.parse(p.bytes).payload?.draftId === d.draftId) await svc.reject(p.id, sid).catch(() => {});
              const o = await svc.propose(s, "mail_send", { draft: d.draftId }).catch((e: any) => ({ kind: "error" as const, error: String(e?.message ?? e) }));
              inboxPush(s, "other", `[mail] Draft ${d.draftId} saved (NOT sent) — to revise it use mail_draft with draft "${d.draftId}". ${o.kind === "card" ? "Its send card is on screen; it goes only if the author clicks 发送." : `It can't be sent: ${(o as any).error}`}`);
              mail = { draft: { id: d.draftId, file: d.file, mailto: d.mailto }, ...(o.kind === "card" ? { card: o.view } : o.kind === "error" ? { sendError: o.error } : {}) };
            }
            if (r.held) return send(res, 200, JSON.stringify({ ok: true, held: r.held }));
            return send(res, 200, JSON.stringify({ ok: true, executionId, ...(show ? { show, error: (r.result as any).error ?? null } : {}), ...(cal ? { calendar: cal } : {}), ...(mail ? { mail } : {}) }));
          }
          case "POST /api/actions/cancel": // 撤回 a held send — only while its countdown runs
            await svc.cancelHeld(String(body.id ?? ""), sid);
            return send(res, 200, JSON.stringify({ ok: true }));
          case "POST /api/actions/reject":
            await svc.reject(String(body.id ?? ""), sid);
            return send(res, 200, JSON.stringify({ ok: true }));
          case "POST /api/actions/undo":
            await svc.undo(String(body.executionId ?? ""), sid);
            return send(res, 200, JSON.stringify({ ok: true }));
          case "POST /api/actions/interrupt":
            return send(res, 200, JSON.stringify({ interrupted: svc.interrupt(sid) }));
          case "POST /api/actions/stop":
            clipInbox.clear(); // clips sent from Chrome are forgotten too (PLAN_BROWSER P4)
            // Stop = everything, agents too; relays first, so a step that just finished can't start the next one (B7)
            { const relays = await relaySvc.stopAll(); return send(res, 200, JSON.stringify({ ...(await svc.stop()), agents: await agentSvc.stopAll(), relays })); }
          case "GET /api/actions/pending":
            { const notices = mailNotices.splice(0); const undoable = svc.undoHandles(sid); return send(res, 200, JSON.stringify({ pending: svc.pendingFor(sid), held: svc.heldFor(sid), ...(notices.length ? { notices } : {}), ...(undoable.length ? { undoable } : {}) })); }
          case "POST /api/actions/ack": // F17: the page put these undo handles on screen
            svc.ack(sid, Array.isArray(body.ids) ? body.ids.map(String).slice(0, 50) : []);
            return send(res, 200, JSON.stringify({ ok: true }));
        }
        return send(res, 404, JSON.stringify({ error: "unknown actions route" }));
      } catch (e: any) {
        if (e instanceof ConfirmError) return send(res, e.status, JSON.stringify({ error: e.message }));
        // 0.6(b): a plain cause + one action (「去连接」); codes / commands only as folded detail
        return send(res, e instanceof NotLinked ? 409 : 500, JSON.stringify(errorBody(e)));
      }
    }

    // ---- D1 documents: list / read / the author's in-app edit / open / setup / live updates ----
    if (url.pathname.startsWith("/api/docs")) {
      const store = getDocs();
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
      const ok = (v: unknown) => send(res, 200, JSON.stringify(v));
      const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => send(res, status, JSON.stringify({ error, ...extra }));
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/docs": {
          docsProbe ??= await probeRoot(store.root);
          const scan = await store.rescan().catch(() => ({ changed: [], unavailable: true }));
          const list = await store.list();
          return ok({
            root: store.root, probe: docsProbe, unavailable: scan.unavailable, apps: installedApps(), fallback: FALLBACK_ROOT(),
            docs: list.map((d) => ({ id: d.id, title: d.title, kind: d.kind, created: d.created, updated: d.updated, origin: d.origin, external: d.external, editedOutside: d.editedOutside, status: d.status, conflicts: d.conflictCopies.length, file: path.basename(d.rel) })),
          });
        }
        case "GET /api/docs/doc": {
          const v = await store.read(url.searchParams.get("id") ?? "");
          if (!v) return fail(404, "no such document");
          const e = v.entry;
          return ok({ exports: await cloudExporter.exportsOf(e.id).catch(() => ({})), id: e.id, title: e.title, kind: e.kind, created: e.created, updated: e.updated, origin: e.origin, external: e.external, editedOutside: e.editedOutside, taintedOrigin: e.taintedOrigin,
            status: e.status, sources: e.sources, tags: e.tags, conflictCopies: e.conflictCopies, pendingVersions: e.versions.filter((x) => x.pending).length, path: path.join(store.root, e.rel), hash: e.hash, body: v.body });
        }
        case "POST /api/docs/edit": {
          // the author's own edit in the app: never over a newer outside edit (409 → the UI reloads)
          const r = await store.revise(String(body.id ?? ""), String(body.body ?? ""), String(body.baseHash ?? ""), "author");
          if (!r.ok) return fail(r.reason === "missing" ? 404 : 409, r.reason);
          return ok({ hash: r.entry.hash, updated: r.entry.updated });
        }
        case "POST /api/docs/open": {
          const how = String(body.how ?? "") as OpenHow;
          if (!OPEN_HOWS.includes(how)) return fail(400, "unknown way to open");
          try { await store.open(String(body.id ?? ""), how); return ok({ ok: true }); } catch (e: any) { return fail(400, String(e?.message ?? e)); }
        }
        case "GET /api/docs/search":
          return ok({ hits: await store.search(url.searchParams.get("q") ?? "") });
        case "POST /api/docs/setup": {
          // the probe failed (macOS permission / iCloud): the author picks the non-synced folder
          if (body.fallback !== true) return fail(400, "nothing to change");
          await fs.mkdir(path.join(dataDir(), "docs-index"), { recursive: true, mode: 0o700 });
          await fs.writeFile(path.join(dataDir(), "docs-index", "settings.json"), JSON.stringify({ root: FALLBACK_ROOT(), at: new Date().toISOString() }), { mode: 0o600 });
          useDocsRoot(FALLBACK_ROOT());
          docsProbe = await probeRoot(getDocs().root);
          return ok({ root: getDocs().root, probe: docsProbe });
        }
        case "GET /api/docs/events": {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          res.write(": hello\n\n");
          const on = (ids: string[]) => res.write(`data: ${JSON.stringify({ ids })}\n\n`);
          docsEvents.on("change", on);
          const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
          req.on("close", () => { docsEvents.off("change", on); clearInterval(ping); });
          return;
        }
      }
      return fail(404, "unknown docs route");
    }

    // ---- P-C: Google link status (+ the Testing-mode 7-day expiry) and the author's clicks. docs/gohan/16 §5 + §13 B16:
    // one card per item on /connections — add (union, include_granted_scopes), remove (revoke all → re-link the rest),
    // client.json upload. Every route here is a same-origin POST (guard.ts), the author's click only — never a tool.
    if (url.pathname === "/api/google/status") {
      const ageDays = grant ? Math.floor((Date.now() - Date.parse(grant.linkedAt)) / 86400000) : null;
      return send(res, 200, JSON.stringify({ linked: !!grant, email: grant?.email ?? null, ageDays, expiresInDays: ageDays == null ? null : 7 - ageDays, linking: googleGate.busy, linkError: googleLinkError,
        items: grant ? itemsOf(grant.scope) : [], client: !!fakeG || await hasClient(dataDir()), canLink: !googleOff(), needs: googleNeeds, note: googleNote,
        // per item she has: the permissions of it she didn't grant (the card says how to turn one on — 21 §18.4)
        partial: grant ? Object.fromEntries(itemsOf(grant.scope).map((i) => [i, ITEM_SCOPES[i].filter((x) => !grant!.scope.split(" ").includes(x)).map(scopeLabel)]).filter(([, l]) => (l as string[]).length)) : {} }));
    }
    if (req.method === "POST" && url.pathname === "/api/google/client") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (grant) return send(res, 409, JSON.stringify({ error: "Google 已经连接。要换 client.json，请先移除全部 Google 项目。" }));
      if (googleGate.busy) return send(res, 409, JSON.stringify({ error: "正在等 Google 授权，完成之后再换 client.json。" })); // 21 §18.1 S3
      try { await saveClientFile(dataDir(), body.text); } catch (e) {
        // the reason only — never the file (it holds the client secret)
        return send(res, 400, JSON.stringify({ error: e instanceof ClientFileError ? e.message : "保存 client.json 失败，请再试一次。" }));
      }
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && ["/api/google/relink", "/api/google/add", "/api/google/remove", "/api/google/set"].includes(url.pathname)) {
      const op = url.pathname.slice("/api/google/".length) as GoogleOp;
      // the slot is claimed before any await; what she chose, and nothing else (D6; 21 §18.1 S1: relink with nothing on
      // record no longer asks for all three)
      const opened = await openGoogleOp(googleGate, op, () => readBody(req), () => ({ off: googleOff(), have: grant ? itemsOf(grant.scope) : null, needs: googleNeeds, needScopes: googleNeedScopes, scope: grant?.scope ?? null }));
      if (opened.status === "busy") return send(res, 200, JSON.stringify({ started: false, linking: true }));
      if (opened.status === "refused") return send(res, opened.code, JSON.stringify({ error: opened.error }));
      const plan = opened.plan;
      let saved: string | undefined;
      // refuse BEFORE starting OAuth if account identity is damaged — and give the claim back, or Google stays locked
      try { saved = (await readAccount(dataDir()))?.email; } catch (e) { googleGate.busy = false; throw e; }
      googleLinkError = null;
      googleNote = null;
      (async () => {
        let removed = false;
        try {
          const store = await googleStore();
          // ask / allow: the item scopes to ask Google for and the only ones that may be kept from its answer — both from
          // the planner (a renewal or a removal asks for exactly the scopes she had; 21 §18.4)
          const link = async (items: readonly GoogleItem[], includeGranted: boolean, ask: readonly string[], allow: readonly string[]) => {
            const openUrl = fakeG ? fakeG.openUrl : (u: string) => new Promise<void>((ok, bad) => execFile("/usr/bin/open", [u], (e) => (e ? bad(e) : ok())));
            const linked = await linkGoogle({ client: await googleClient(), store, items, includeGranted, scopes: ask, allowScopes: allow, ...(saved ? { expectedEmail: saved } : {}), openUrl, ...(fakeG ? { fetchImpl: fakeG.fetch } : {}) });
            await writeJsonAtomic(path.join(dataDir(), "google", "account.json"), { email: linked.email }, 0o600);
            googleNeeds = null; googleNeedScopes = null;
            // 21 §18.2 S1-1: what Google gave beyond what was asked is not stored and not used — and she is told so
            const extra = linked.extra.length ? `Google 还给了${linked.extra.join("、")}的权限，Gohan 不会用；要彻底收回，请到 Google 账号的第三方访问页面。` : "";
            googleNote = [linked.missing && `没有勾选：${linked.missing}`, extra].filter(Boolean).join(" ") || null;
          };
          if (plan.kind === "replace") {
            // remove / set: revoke the whole grant once (Google can't take back part of it), then link exactly the target —
            // the page said so beforehand. If that link doesn't finish, the token is already deleted: "not connected" in
            // the Keychain AND here (the catch below empties the bundle), with what she kept as `needs`.
            const r = await replaceGoogleItems({ store, target: plan.target, ...(fakeG ? { fetchImpl: fakeG.fetch } : {}), relink: async (keep) => { removed = true; googleNeeds = keep; googleNeedScopes = plan.scopes; await link(keep, false, plan.scopes, plan.scopes); } });
            removed = true;
            if (!r.relinked) { googleNeeds = null; googleNeedScopes = null; }
            try { swapGoogle(await buildGoogle(await googleDeps())); } catch { swapGoogle(EMPTY_GOOGLE); }
          } else {
            // relink = renew what she has (or what she kept after a removal that didn't finish); add = what she ticked plus
            // what she has — the planner decided which, never "everything"
            // 13.5: link → build EVERY transport → swap at once (a failed build keeps the old bundle); then Notion + Drive views
            await relinkGoogle({ link: () => link(plan.items, plan.includeGranted, plan.ask, plan.allow), build: async () => buildGoogle(await googleDeps()), swap: swapGoogle });
          }
          driveT = googleDrive.r; driveW = googleDrive.w;
        } catch (e: any) { // the page polls status and shows this; tokens never appear in these messages
          googleLinkError = String(e?.message ?? e).slice(0, 300) || "unknown error";
          console.error(`[google] ${op} failed: ${googleLinkError}`);
          if (removed) { swapGoogle(EMPTY_GOOGLE); driveT = null; driveW = null; } // the old grant is revoked: drop it
        } finally { googleGate.busy = false; health.invalidate(["google", "recovery"]); void health.refresh(true, ["google", "recovery"]); }
      })();
      return send(res, 200, JSON.stringify({ started: true }));
    }

    // ---- docs/gohan/47 §1.2 (author 11-27, 46 §7–8): the two switches on 设置. The body is only {"on": true|false} —
    // never a path, a command or plist text; the plists come from the fixed templates, launchctl gets an argv array.
    // 每晚帮你写日记: on = `nightly --install` + enabled, off = `nightly --uninstall` + off (a separate job, so launchctl is
    // fine). 开机自动打开: files only — never launchctl on com.gohan.assistant (gohan-dd 11-27), takes effect next login.
    if ((url.pathname === "/api/nightly/schedule" || url.pathname === "/api/autostart") && req.method === "POST") {
      let raw = "";
      try { raw = (await readCapped(req, 256)).toString("utf8"); } catch { return send(res, 400, JSON.stringify({ error: "bad request" })); }
      const on = parseSwitchBody(raw);
      if (on === null) return send(res, 400, JSON.stringify({ error: "bad request" }));
      const no = refusal(launchd);
      if (no) return send(res, 409, JSON.stringify({ error: no }));
      try {
        if (url.pathname === "/api/nightly/schedule") {
          await setNightly(on, launchd, projectRoot(), dataDir());
          health.invalidate(["nightly"]);
          void health.refresh(true, ["nightly"]);
        } else await setAutostart(on, launchd, projectRoot(), dataDir(), PORT);
        return send(res, 200, JSON.stringify({ on }));
      } catch (e: any) {
        console.error(`[launchd] ${url.pathname} failed: ${e?.message ?? e}`);
        return send(res, 500, JSON.stringify({ error: "没有成功，请稍后再试。" }));
      }
    }
    if (url.pathname === "/api/autostart" && req.method === "GET")
      return send(res, 200, JSON.stringify({ on: autostartOn(launchd), copy: launchd.mode === "copy" }));

    // ---- M4.2 phase D: the nightly's pause switch on /wiki (「每晚整理：开 / 今晚不整理」) ----
    if (url.pathname === "/api/nightly") {
      const np = new NightlyPaths(dataDir());
      const today = new Date().toLocaleDateString("sv-SE");
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (body.action === "skip_tonight" || body.action === "resume") {
          // 61 step 4 postreview S2-1: the button acts on the day the page SHOWED — past midnight the page is stale (409, the
          // page redraws and asks again); 今晚先别写 once today's page is written can't keep its promise (decision 2)
          if (typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)) return send(res, 400, JSON.stringify({ error: "bad request" }));
          if (body.day !== today) return send(res, 409, JSON.stringify({ error: "已经过了 0 点，页面已刷新，请再点一次", stale: true }));
          if (body.action === "skip_tonight" && await dayWritten(dataDir(), today)) return send(res, 409, JSON.stringify({ error: "今天的日记已经写好了。要撤回，见详情", written: true }));
        }
        const cfg = await readConfig(np);
        const next = nightlyAction(cfg, body.action, today); // null = unknown (incl. the removed "off") → 400, nothing written
        if (!next) return send(res, 400, JSON.stringify({ error: "unknown action" }));
        await writeJsonAtomic(np.config(), next);
        health.invalidate(["nightly"]);
        void health.refresh(true, ["nightly"]);
      }
      // 61 step 4 (brief §4): an unreadable config is its own state (the pages say 「整理设置读不了」), not a 500
      const cfg = await readConfig(np).catch(() => null);
      const scheduled = await nightlyOn(launchd).catch(() => false); // 47: the plist is there AND loaded
      const nightlyHealth = health.snapshot().checks.find((x) => x.id === "nightly");
      // 61 step 4 (B2): what really happened, in plain words — one output for both pages (烂笔头 home and 设置 · 记忆),
      // read from the run records, day pages, config, lastPlainRun and the lock already on disk; no model call
      const plain = nightlyPlain({ ...(await readNightFacts(dataDir())), nightAt: hourOf(nightlyHealth?.schedule?.next) }, nightlyHealth);
      const src = await buildSources(dataDir(), undefined, { calendarRunner: (async () => ({})) as any, googleRunner: gcal ? ((async () => ({})) as any) : null, drive: async () => null }).catch(() => ({ labels: [] as string[] })); // names only — never touch the calendar helper
      const enabled = cfg ? cfg.enabled : true;
      // postreview S2-2: `paused` = 「今晚先别写」 is in force for today — pausedUntil, or today in skippedDays (e.g. after off → on)
      return send(res, 200, JSON.stringify({ plain, today, weeklyPatterns: cfg?.weeklyPatterns !== false, homeMood: cfg?.homeMood === true, homeMoodAsked: cfg?.homeMood !== undefined, enabled, pausedUntil: cfg?.pausedUntil ?? null, paused: cfg ? isPaused(cfg, today) || plain.todayState === "excluded" : false, scheduled, on: enabled && scheduled, copy: launchd.mode === "copy", installed: !!nightlyHealth?.schedule?.installed, loaded: !!nightlyHealth?.schedule?.loaded, health: nightlyHealth, next: nightlyHealth?.schedule?.next ?? "23:00", sources: src.labels }));
    }

    // ---- M4 settings · linked projects: manage which projects the assistant may read ----
    if (url.pathname === "/api/sources/agents" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const src = (await discoverSources(knownRepos())).find((s) => s.id === body.id);
      const consent = new ConsentStore(dataDir());
      if (!src || !src.git || forbiddenDir(src.path)) return send(res, 400, JSON.stringify({ error: "修改和 Codex 只限 Git 项目（主目录等永远不读的文件夹除外）" }));
      // docs/gohan/19 re-review new S2-1: ON needs the read grant and the subscription tick first
      const refusal = await agentsSwitchRefusal(consent, src.id, body.allowed === true);
      if (refusal) return send(res, 400, JSON.stringify({ error: refusal }));
      await consent.decideOne(agentsConsentId(src.id), `修改和 Codex · ${src.label}`, body.allowed === true);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    // docs/gohan/19 S2-3: the user's explicit tick that Gohan may drive their Claude / ChatGPT subscriptions (off on a fresh install)
    if (url.pathname === "/api/sources/subscription" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const consent = new ConsentStore(dataDir());
      if (await consent.broken()) return send(res, 409, JSON.stringify({ error: "项目授权的记录文件读不了（文件没动）——修好之前这里改不了" }));
      await consent.decideOne(SUBSCRIPTION_CONSENT_ID, SUBSCRIPTION_LABEL, body.allowed === true);
      // switched off: whatever was running or waiting stops now
      if (body.allowed !== true) { await relaySvc.stopAll(); await agentSvc.stopAll(); }
      return send(res, 200, JSON.stringify({ ok: true, allowed: body.allowed === true }));
    }
    if (url.pathname.startsWith("/api/term")) {
      try {
        if (url.pathname === "/api/term" && req.method === "GET") return send(res, 200, JSON.stringify({ sessions: await termSvc.list(), projects: (await readProjects()).map((p) => ({ id: p.id, label: p.label })) }));
        const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
        if (url.pathname === "/api/term/new" && req.method === "POST") return send(res, 200, JSON.stringify({ session: await termSvc.create(typeof body.project === "string" && body.project ? body.project : null) }));
        if (url.pathname === "/api/term/open" && req.method === "POST") { await termSvc.open(String(body.name ?? "")); return send(res, 200, JSON.stringify({ opened: true })); }
      } catch (e) {
        if (e instanceof TermRefused || e instanceof TermUnavailable) return send(res, e instanceof TermUnavailable ? 503 : 400, JSON.stringify({ error: e.message }));
        throw e;
      }
    }
    // docs/gohan/40 §3: the author's click only (same-origin JSON POST through guard.ts; the model has no tool for it)
    if (url.pathname === "/api/codex/reverify") {
      const view = async () => ({ running: reverify.running, status: await readProbeStatus(dataDir()),
        subscription: await subscriptionConsented(new ConsentStore(dataDir())).catch(() => false) });
      if (req.method === "GET") return send(res, 200, JSON.stringify(agentsEnabled ? await view() : { off: true }));
      if (req.method === "POST") {
        await readBody(req);
        if (!agentsEnabled) return send(res, 404, JSON.stringify({ error: "这份测试副本不使用 Codex" }));
        // docs/gohan/19 S2-3: a run of the user's ChatGPT subscription by the program needs their tick
        if (!(await subscriptionConsented(new ConsentStore(dataDir())).catch(() => false))) return send(res, 409, JSON.stringify({ error: "先在下方勾选「允许 Gohan 用我的订阅调用 Claude Code 和 Codex」，再点「重新验证」" }));
        const refused = await reverify.start();
        if (refused) return send(res, 409, JSON.stringify({ error: refused, ...(await view()) }));
        return send(res, 202, JSON.stringify(await view()));
      }
    }
    if (url.pathname === "/api/agents" && req.method === "GET") return send(res, 200, JSON.stringify({ tasks: agentSvc.list().slice(0, 20).map((t) => agentSvc.view(t)) }));
    if (url.pathname === "/api/agents/discard" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      try { return send(res, 200, JSON.stringify({ discarded: await agentSvc.discard(String(body.id ?? "")) })); } catch (e) { if (e instanceof AgentLimitError) return send(res, 400, JSON.stringify({ error: e.message })); throw e; }
    }
    // T2 「接手」: the author's click only (no model tool); everything is decided by the server from the task record
    if (url.pathname === "/api/agents/takeover" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      // docs/gohan/69a §1.5: settings that bill an API account → 409 with the reasons; the page asks for the tick and sends billingOk
      try { return send(res, 200, JSON.stringify({ session: await takeOver({ agents: agentSvc, term: termSvc, dataDir: dataDir(), allowed: changeProjects, ...takeoverBin }, String(body.id ?? ""), { billingOk: body.billingOk === true }) })); }
      catch (e) { if (e instanceof TermNeedsBilling) return send(res, 409, JSON.stringify({ error: e.message, billing: e.reasons })); if (e instanceof AgentLimitError || e instanceof TermRefused || e instanceof TermUnavailable) return send(res, e instanceof TermUnavailable ? 503 : 400, JSON.stringify({ error: e.message })); throw e; }
    }
    if (url.pathname === "/api/agents/stop" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      // stopping one step of a relay cancels the whole relay (B7)
      const rel = relaySvc.ofTask(String(body.id ?? ""));
      if (rel) return send(res, 200, JSON.stringify({ stopped: await relaySvc.stop(rel.id) }));
      return send(res, 200, JSON.stringify({ stopped: await agentSvc.stop(String(body.id ?? "")) }));
    }
    // docs/gohan/16 §4A: relays — the list, and Stop for a whole relay
    if (url.pathname === "/api/relays" && req.method === "GET") return send(res, 200, JSON.stringify({ relays: await Promise.all(relaySvc.list().slice(0, 10).map((r) => relaySvc.view(r))) }));
    if (url.pathname === "/api/relays/stop" && req.method === "POST") { const body = JSON.parse((await readBody(req)) || "{}"); return send(res, 200, JSON.stringify({ stopped: await relaySvc.stop(String(body.id ?? "")) })); }
    // docs/gohan/69a §2.3: her click on 「开始」/「开始第二步」 — the only way a ready relay moves on (a button, never a voice word)
    if (url.pathname === "/api/relays/proceed" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        const r = await relaySvc.proceed(String(body.id ?? ""), { billingOk: body.billingOk === true });
        if ("needsBilling" in r) return send(res, 409, JSON.stringify({ error: "这一步按 API 计费——勾选确认后再点", needsBilling: r.needsBilling }));
        return send(res, 200, JSON.stringify({ relay: await relaySvc.view(r.relay) }));
      } catch (e) { if (e instanceof AgentLimitError) return send(res, 400, JSON.stringify({ error: e.message })); throw e; }
    }
    if (url.pathname === "/api/agents/events" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": hello\n\n");
      const on = (t: any) => res.write(`data: ${JSON.stringify(agentSvc.view(t))}\n\n`);
      // a relay's state rides the same stream as {relay: …}; a step's own update refreshes its relay too
      const onRelay = (r: Relay) => { void relaySvc.view(r).then((v) => res.write(`data: ${JSON.stringify({ relay: v })}\n\n`)).catch(() => {}); };
      const onStep = (t: any) => { const r = t.relay ? relaySvc.get(t.relay) : undefined; if (r) onRelay(r); };
      agentSvc.on("update", on); agentSvc.on("update", onStep); relaySvc.on("update", onRelay);
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => { agentSvc.off("update", on); agentSvc.off("update", onStep); relaySvc.off("update", onRelay); clearInterval(ping); });
      return;
    }
    // 设置 · 高级 (docs/gohan/21 §5.7): where things live and which author-only tools are on — paths and names only
    if (url.pathname === "/api/settings/advanced" && req.method === "GET") {
      return send(res, 200, JSON.stringify({ brief: !!configuredRepoPath(), dataDir: tildePath(dataDir()), docsRoot: tildePath(await resolveDocsRoot(dataDir())), keychain: [PROVIDERS_KEYCHAIN, "jarvis.google", "jarvis.notion"] }));
    }
    if (url.pathname === "/api/sources" || url.pathname === "/api/sources/consent") {
      const sources = await discoverSources(knownRepos());
      let purged: Record<string, number> | null = null;
      let purgeIncomplete: string[] = [];
      const consent = new ConsentStore(dataDir());
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        // one request carries the whole choice (allowed + not allowed), so a save is never half-applied
        const pick = (xs: unknown) => { const ids = new Set(Array.isArray(xs) ? xs : []); return sources.filter((s) => ids.has(s.id)); };
        // §13 B5: a forbidden folder is refused by the server, whatever the page sent — before anything is written
        const bad = [...pick(body.grant), ...pick(body.memoryOn)].filter((s) => forbiddenDir(s.path));
        if (bad.length) return send(res, 400, JSON.stringify({ error: `这些文件夹永远不读：${bad.map((s) => `${s.label}（${forbiddenDir(s.path)}）`).join("、")}——没有保存` }));
        try {
          // §3 授权页: "all projects, including later ones" or "only these" + whether project memory is on by default
          // docs/gohan/21 §17.1 S2-1 and the review of b3d2769: ONE store write for the whole choice, 授权方式 included
          const policy = body.policy && (body.policy.scope === "all" || body.policy.scope === "some") ? { scope: body.policy.scope as "all" | "some", memory: body.policy.memory === true } : undefined;
          await consent.applyDecisions({ policy, grant: pick(body.grant), deny: pick(body.deny), memoryOn: pick(body.memoryOn), memoryOff: pick(body.memoryOff) });
        } catch (e) {
          if (e instanceof ForbiddenDirError) return send(res, 400, JSON.stringify({ error: e.message }));
          throw e;
        }
        // revoking a project offers (default yes) to purge what was collected from it (PLAN_M4_2 §8) — only when neither
        // reading nor project memory is left on (§13 B3: switching memory off alone never deletes evidence)
        if (body.purge === true) {
          const now = await consent.all();
          // 21 §17.1 S2-2: whatever order she switched things off in — purge a project when NEITHER reading nor project memory
          // is on now. `purgeIds` lets the page ask for it as its own step, after both switches were saved.
          const revoked = pick(Array.isArray(body.purgeIds) ? body.purgeIds : body.deny).filter((s) => now[s.id]?.granted !== true && !memoryOn(now, s.id));
          const sum = { traces: 0, drafts: 0, entries: 0, beats: 0, summaries: 0, dayItems: 0 };
          for (const s of revoked) {
            const { incomplete, ...n } = await purgeProject(dataDir(), s);
            for (const [k, v] of Object.entries(n)) (sum as any)[k] += v;
            purgeIncomplete = [...new Set([...purgeIncomplete, ...incomplete])]; // 0.2: never a silent "done"
          }
          purged = sum;
        }
      }
      // §13 B1: with the "all projects" choice, a project found since then is granted now (audited; refused ones untouched)
      await consent.reconcile(sources).catch(() => []);
      const all = await consent.all();
      const policy = await consent.policy().catch(() => null);
      return send(res, 200, JSON.stringify({ ...(purged ? { purged } : {}), ...((await consent.broken()) ? { consentBroken: "项目授权的记录文件读不了（文件没动）——现在当作都没关联；修好之前这里改不了" } : {}), ...(purgeIncomplete.length ? { purgeIncomplete, purgeHint: `${brokenHint(purgeIncomplete)} —— 这几页没能清理` } : {}),
        policy,
        subscription: { allowed: await subscriptionConsented(consent).catch(() => false), label: SUBSCRIPTION_LABEL, limits: subscriptionLimits(agentSvc.limits) },
        sources: await Promise.all(sources.map(async (s) => {
          const forbidden = forbiddenDir(s.path);
          // own: Gohan's own code — the page doesn't pre-tick it (author 2026-11-10; reconcile skips it too)
          return { ...s, decision: all[s.id] ? (all[s.id]!.granted ? "granted" : "denied") : "undecided", decidedAt: all[s.id]?.at ?? null, forbidden, own: isGohanOwn(s.path),
            memory: !forbidden && memoryOn(all, s.id), memoryExplicit: !!all[memoryConsentId(s.id)],
            // change tasks + Codex: git projects only, never a forbidden folder (§13 B2)
            agents: s.git && !forbidden ? { allowed: all[agentsConsentId(s.id)]?.granted === true, surface: await projectAgentSurface(s.path) } : null };
        })),
      }));
    }

    // ---- M4 personal wiki ("我的维基"): local, editable; the author's edits always win ----
    if (url.pathname.startsWith("/api/wiki")) {
      const wiki = new JsonWikiStore(path.join(dataDir(), "wiki"));
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
      const ok = (v: unknown) => send(res, 200, JSON.stringify(v));
      // 61 step 6 B4 (post-review, security S3): a day and a page carry the source marks (her lines, read fresh) — not cached
      const fresh = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(v)); };
      const route = `${req.method} ${url.pathname}`;
      try {
      switch (route) {
        case "GET /api/wiki": {
          const reviewed = (d: { summary?: string; items?: unknown[] }) => !!(d.summary?.trim() || d.items?.length);
          // 0.2: readers skip broken files; the page names them in one line (files untouched)
          const [pages, days, about, broken] = await Promise.all([wiki.listReadablePages(), wiki.listReadableDays(), wiki.readableAbout(), wiki.listBroken()]);
          const open = await wiki.openQuestions(new Date().toLocaleDateString("sv-SE"));
          return ok({
            // 33 §2: 「还很薄」 = no summary and at most one record, never touched by the author — folded in the list, never deleted
            pages: pages.filter((p) => p.type !== "story").map((p) => ({ slug: p.slug, title: p.title, type: p.type, summary: p.summary, updated_at: p.updated_at,
              // review r3-2: an open conflict (or a question waiting on the author about this page) is never folded away
              ...(!p.summary.trim() && !(p.conflicts ?? []).some((c) => c.status === "open") && !open.some((q) => !q.answered && (q.slug === p.slug || q.other === p.slug)) && !p.authorTouched && !p.summaryUserEdited && !(p.goal ?? "").trim() && !(p.pending ?? []).some((q) => q.status === "open") && p.timeline.filter((e) => !e.deleted).length + (p.related ?? []).length <= 1 ? { thin: true } : {}),
              entries: p.timeline.filter((e) => !e.deleted).length, lastDate: p.timeline.find((e) => !e.deleted)?.date ?? null,
              conflicts: (p.conflicts ?? []).filter((c) => c.status === "open" && !c.foldedInto).length, // 34 review S3-1: a folded one is asked with its head
              ...(p.type === "project" ? { goal: p.goal ?? null, pending: (p.pending ?? []).filter((q) => q.status === "open").length } : {}) })),
            stories: pages.filter((p) => p.type === "story" && p.status !== "done").map((p) => {
              const live = (p.beats ?? []).filter((b) => !b.deleted);
              return { slug: p.slug, title: p.title, goal: p.goal, summary: p.summary, beats: live.length, inferred: live.filter((b) => b.provenance === "inferred" && !b.folded).length, // folded routine steps aren't asked about (ui plan U3)
                first: live[0]?.date ?? null, last: live[live.length - 1] ?? null };
            }),
            days: days.slice(0, 7),
            // 61 step 5: the left column — every day Gohan really wrote (a summary or items; a day left holding only the
            // author's answers is not one), newest first. Dates only: no state, count, source or exclusion is sent.
            dayList: days.filter(reviewed).map((d) => d.date),
            about,
            // open questions across ALL days, by id (a question from a caught-up night isn't lost)
            // 32 §2: a same-page question carries both titles (its buttons name them); one whose page is gone isn't shown
            pending: { about: about.filter((a) => a.status === "proposed"), questions: open.flatMap((q) => {
              if (q.kind !== "same") {
                // 33 §1: 「看起来 D 已经有答案」 — the item's current words from its day page (no mark shown when it is gone)
                const by = q.answeredBy?.status === "open" ? days.find((d) => d.date === q.answeredBy!.date)?.items.find((i) => i.id === q.answeredBy!.itemId) : undefined;
                const { answeredBy: _, ...rest } = q;
                return [by ? { ...rest, looks: { date: q.answeredBy!.date, text: by.text, ...(q.answeredBy!.kind === "moot" ? { kind: "moot" } : {}) } } : rest]; // 34 §1: moot = 「看起来不用再问了」
              }
              const A = pages.find((p) => p.slug === q.slug), B = pages.find((p) => p.slug === q.other);
              return q.answered || (A && B) ? [{ ...q, titleA: A?.title ?? "", titleB: B?.title ?? "" }] : [];
            }) },
            // ui plan U2: the weekly patterns card — the last two weeks that ended, with their state
            ...(await (async () => {
              const today = new Date().toLocaleDateString("sv-SE");
              const weekly = await weeklyView(new NightlyPaths(dataDir()), today).catch(() => null);
              // 30 §2.5 / direction ④: 心情和生活 on the wiki home — only when the person chose to show it
              // 61 step 4 (brief §4): an unreadable nightly config must not take the home down — the nightly card says it
              const show = (await readConfig(new NightlyPaths(dataDir())).catch(() => null))?.homeMood === true;
              // 61 step 7 (security S2-4): the feeling patterns pass the same check as the weekly card; none while it is off
              return { weekly, ...(show ? { lifeSide: lifeSide(days, weekly?.enabled ? weekly.weeks : [], today) } : {}) };
            })()),
            // 61 step 0: 「从你以前的记录生成」 is offered only while the home has no day to show (the days sent above) and no
            // topic page yet, AND the seed would really import something (a linked project with commits, or real speaking sessions).
            // 61 step 4: not on an excluded day; an unreadable nightly config (defaultSeedOptions throws) → not offered, no 500
            // 61 step 5: judged on every day (dayList), the same rule the middle column uses for its default day
            ...(!days.some(reviewed) && !pages.some((p) => p.type !== "story") ? { seedable: await defaultSeedOptions().then(seedAvailable).catch(() => false) } : {}),
            ...(broken.length ? { broken: broken.map((b) => ({ kind: b.kind, name: b.kind === "about" ? "关于我" : b.slug })), brokenHint: brokenHint(broken.map((b) => (b.kind === "about" ? "关于我" : b.slug))) } : {}),
          });
        }
        case "GET /api/wiki/page": {
          const asked = url.searchParams.get("slug") ?? "";
          let raw = await wiki.getPage(asked);
          let redirectedFrom: string | undefined;
          if (!raw) { // 32 §2: an old link to a merged-away page opens the page it was merged into
            const to = await wiki.redirectOf(asked);
            raw = to ? await wiki.getPage(to) : null;
            if (raw) redirectedFrom = asked;
          }
          if (!raw) return fresh(404, { error: "no such page" });
          // 30 §2.2: entries and beats that point at a daily item show its current words (resolved here, not in the browser)
          const idx = dayIndex(await wiki.listReadableDays());
          const all = await wiki.listReadablePages();
          const resolved = resolvePage(raw, idx, storyIndex(all)); // an item that is a story step shows 「见故事线」 here
          // ui plan U3/U4: the related items' own words (for 「还有 N 条相关记录」) and whether a stale summary will be rewritten
          const ncfg = await readConfig(new NightlyPaths(dataDir()));
          const today = new Date().toLocaleDateString("sv-SE");
          const merges = (raw.merges ?? []).map((m) => ({ ...m, canUndo: Math.round((new Date(`${today}T12:00:00`).getTime() - new Date(`${new Date(m.at).toLocaleDateString("sv-SE")}T12:00:00`).getTime()) / 86_400_000) <= SAME_UNDO_DAYS }));
          // 33 §2: an open 等我处理 that looks done shows 「看起来已完成（D）」 with the item's current words (none when it is gone)
          const pending = resolved.pending?.map((q) => { const it = q.status === "open" && q.doneAsk?.status === "open" && q.doneAsk.item ? idx(q.doneAsk.item.date, q.doneAsk.item.itemId) : undefined; return it !== undefined ? { ...q, looks: { date: q.doneAsk!.item!.date, text: it } } : q; });
          const pg = { ...resolved, ...(pending ? { pending } : {}), ...(redirectedFrom ? { redirectedFrom } : {}), ...(merges.length ? { merges } : {}), relatedItems: (raw.related ?? []).map((r) => ({ date: r.date, text: idx(r.date, r.itemId) })).filter((r) => r.text !== undefined),
            nightlyOn: ncfg.enabled && !isPaused(ncfg, new Date().toLocaleDateString("sv-SE")),
            ...(() => { const a = summaryAfter(raw, idx); return a ? { summaryAfter: a } : {}; })() }; // 34 §3: display only
          // S6: a project page carries its card (最近变化 computed by code; the page view then marks it seen)
          // 61 step 6: the 「对话」 sources of entries, steps, questions and the card — the same marks as a day's
          const withMarks = async <T extends object>(v: T) => ({ ...v, marks: await sourceMarks(dataDir(), [...chatSourceIds(v)]).catch(() => ({})) });
          if (pg.type !== "project") return fresh(200, await withMarks(pg));
          const stories = all.filter((p) => p.type === "story").map((p) => resolvePage(p, idx));
          return fresh(200, await withMarks({ ...pg, card: projectCard(pg, stories, new Date().toLocaleDateString("sv-SE")) }));
        }
        case "POST /api/wiki/seen": // S6: the author opened a project card — not an edit
          return ok({ lastSeenAt: (await wiki.markSeen(String(body.slug ?? ""))).lastSeenAt });
        case "POST /api/wiki/pending": {
          const op = body.op;
          if (op !== "done" && op !== "dismiss" && op !== "reopen" && op !== "notyet") return send(res, 400, JSON.stringify({ error: "unknown op" }));
          return ok(await wiki.pendingAction(String(body.slug ?? ""), String(body.pendingId ?? ""), op));
        }
        case "GET /api/wiki/day": {
          const d = await wiki.getDay(url.searchParams.get("date") ?? "");
          // 61 step 6 (brief §3 来源跳转): each 「对话」 source says whether it is the author's own line and whether
          // 「那天你说的话」 shows it now ({own, shown, why?} + the day/anchor to jump to) — read fresh, no conversation id added
          return d ? fresh(200, { ...d, marks: await sourceMarks(dataDir(), [...chatSourceIds(d)]).catch(() => ({})) }) : fresh(404, { error: "no such day" });
        }
        case "GET /api/wiki/week": {
          // 61 step 7 (brief §3): the 「这一周」 block — read fresh (today's grants), never cached. Only these fields leave:
          // {week, state, from, to, say?, lines:[{text, days, pid, undoable?}]}; a rejected line carries no words; no item, source
          // or conversation id, no run id, model, cost or dropped words. Any failure: one fixed state, no message. `say` is the
          // one copy of the state sentence (weekStateLine — the tool gives the same; B3 brief §6.7).
          const s = await weekSummary(new NightlyPaths(dataDir()), new Date().toLocaleDateString("sv-SE")).catch(() => null);
          const body = s
            ? { week: s.week, state: s.state, from: s.from, to: s.to, ...(s.say ? { say: s.say } : {}), lines: s.lines.map((l) => l.undoable ? { text: "", days: [], pid: l.pid, undoable: true } : { text: l.text, days: l.days, pid: l.pid }) }
            : { state: "unreadable", say: weekStateLine("unreadable"), lines: [] };
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          return void res.end(JSON.stringify(body));
        }
        case "GET /api/wiki/words": {
          // 61 step 6 (6a): 「那天你说的话」 — the author's own lines of one day, a page at a time (src/core/dayWords.ts).
          // Only {date, total, lines:[{anchor, time, text}], next?, state?} leaves; never stored by the browser.
          const date = url.searchParams.get("date") ?? "";
          const after = url.searchParams.get("after"), around = url.searchParams.get("around");
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (after !== null && !ANCHOR_RE.test(after)) || (around !== null && !ANCHOR_RE.test(around)))
            return send(res, 400, JSON.stringify({ error: "bad request" }));
          const w = await readDayWords(dataDir(), date, { ...(after !== null ? { after } : {}), ...(around !== null ? { around } : {}) });
          const body = { date: w.date, total: w.total, lines: w.lines.map(({ anchor, time, text }) => ({ anchor, time, text })), ...(w.next ? { next: w.next } : {}), ...(w.state ? { state: w.state } : {}) };
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          return void res.end(JSON.stringify(body));
        }
        case "GET /api/wiki/trace": {
          // the evidence behind a source chip: one stored, redacted trace
          const date = url.searchParams.get("date") ?? "";
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, JSON.stringify({ error: "bad date" }));
          const day = await readJsonStrict<{ traces: Trace[] }>(path.join(dataDir(), "wiki", "traces", `${date}.json`));
          const t = day?.traces.find((x) => x.id === url.searchParams.get("id"));
          // S8: a team file opens at Google (link checked when stored); a Gohan task's whole answer is one more request
          return t ? ok({ id: t.id, text: t.text, source: t.source, project: t.project ?? null, at: t.at, url: t.source === "drive" ? (t.meta?.url ?? null) : null, hasFull: !!t.full }) : send(res, 404, JSON.stringify({ error: "no such trace" }));
        }
        case "GET /api/wiki/agent-result": {
          // B14: the whole (redacted) answer of a task sent through Gohan, as stored with that night's evidence
          const r = await storedAgentResult(dataDir(), url.searchParams.get("date") ?? "", url.searchParams.get("id") ?? "");
          return r === "bad" ? send(res, 400, JSON.stringify({ error: "bad request" })) : r ? ok(r) : send(res, 404, JSON.stringify({ error: "no such answer" }));
        }
        case "POST /api/wiki/story":
          return ok(await wiki.storyAction(body.slug, body.action));
        case "POST /api/wiki/view": // 0.7: a count per route kind, never a slug
          await recordView(dataDir(), body.kind);
          return ok({ ok: true });
        case "GET /api/wiki/search": {
          // 61 step 1 (61-ink-step1-brief §3 #10, a): the same search and the same daily-page check as the model's search_wiki;
          // date words against the local day. Only what the box shows leaves: no internal flags, no model-only items.
          const hits = await wiki.search(url.searchParams.get("q") ?? "", { today: new Date().toLocaleDateString("sv-SE"), sendable: createDaySendable({ dataDir: dataDir() }) });
          return ok({ hits: hits.map(({ slug, title, snippet }) => ({ slug, title, snippet })) });
        }
        case "GET /api/wiki/export":
          res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": 'attachment; filename="my-wiki.md"' });
          return res.end(await wiki.exportMarkdown());
        case "POST /api/wiki/edit":
          return ok(await wiki.editPage(body.slug, { title: body.title, summary: body.summary, goal: typeof body.goal === "string" ? body.goal : undefined, entryId: body.entryId, entryText: body.entryText }));
        case "POST /api/wiki/confirm":
          return ok(await wiki.confirm(body.slug, body.entryId ? { entryId: body.entryId } : body.target === "goal" ? "goal" : "summary"));
        case "POST /api/wiki/entry":
          return ok(body.action === "restore" ? await wiki.restoreEntry(body.slug, body.entryId) : await wiki.deleteEntry(body.slug, body.entryId));
        case "POST /api/wiki/page/delete":
          await wiki.deletePage(body.slug);
          return ok({ ok: true });
        case "POST /api/wiki/page/restore":
          return ok(await wiki.restorePage(body.slug));
        case "POST /api/wiki/about": {
          const a = body.action;
          if (a === "add") return ok(await wiki.addAbout(body.kind ?? "fact", String(body.text ?? "")));
          if (a === "confirm") return ok(await wiki.confirmAbout(body.id));
          if (a === "edit") return ok(await wiki.editAbout(body.id, String(body.text ?? "")));
          if (a === "forget") return ok({ forgotten: await wiki.forgetAbout(body.id) });
          if (a === "restore") { await wiki.restoreAbout(body.item); return ok({ ok: true }); }
          return send(res, 400, JSON.stringify({ error: "unknown action" }));
        }
        case "POST /api/wiki/answered/not": // 33 §1: 「其实没有」 — the question stays open, never marked again
          return ok(await wiki.dismissAnswered(String(body.date ?? ""), String(body.questionId ?? "")));
        case "POST /api/wiki/answer":
          return ok(await wiki.answerDay(body.date, String(body.questionId ?? body.question ?? ""), String(body.answer ?? "")));
        case "POST /api/wiki/close": // 30 §5.4 / ui plan U1, U3: ONE way to put a story away (收起) or keep it (先不收, 30-day cooldown);
          // by slug it also answers the story's open close question, if any — a code-made dormant proposal has none
          return ok(body.slug
            ? await wiki.closeStory(String(body.slug), body.accept === true, new Date().toLocaleDateString("sv-SE"))
            : await wiki.answerClose(String(body.date ?? ""), String(body.questionId ?? ""), body.accept === true));
        case "POST /api/wiki/pattern": { // ui plan U2: 对，继续留意 / 不对 / 撤销 (7 days)
          const np = new NightlyPaths(dataDir());
          const week = String(body.week ?? ""), id = String(body.id ?? "");
          if (!/^\d{4}-W\d{2}$/.test(week)) return send(res, 400, JSON.stringify({ error: "bad week" }));
          if (body.answer === "undo") return ok(await unrejectPattern(np, week, id));
          if (body.answer !== "keep" && body.answer !== "reject") return send(res, 400, JSON.stringify({ error: "bad answer" }));
          return ok(await answerPattern(np, week, id, body.answer));
        }
        case "POST /api/wiki/same": { // 32 §2: 「是，合成一页，叫 A / B」 or 「不是」 (never asked again)
          const choice = body.choice;
          if (choice !== "a" && choice !== "b" && choice !== "no") return send(res, 400, JSON.stringify({ error: "unknown choice" }));
          return ok(await wiki.answerSame(String(body.date ?? ""), String(body.questionId ?? ""), choice));
        }
        case "POST /api/wiki/same/undo": // 32 §2: undo a merge within 7 days
          return ok(await wiki.undoMerge(String(body.id ?? ""), new Date().toLocaleDateString("sv-SE")));
        case "POST /api/wiki/pending-done": // an open 等我处理 that looks done: 已完成 closes it, 还没有 keeps it (30 days quiet)
          return ok(await wiki.answerPendingDone(String(body.date ?? ""), String(body.questionId ?? ""), body.accept === true));
        case "POST /api/wiki/conflict":
          return ok(await wiki.resolveConflict(body.slug, body.conflictId, body.choice === "keep" || body.choice === "take" ? body.choice : { text: String(body.text ?? "") }));
        case "POST /api/wiki/seed":
          return ok(await seedWiki(wiki, await defaultSeedOptions()));
      }
      } catch (e) {
        // 0.2: a broken file → a plain one-line answer, never a 500 (and never its path)
        if (e instanceof BrokenPage) return send(res, 409, JSON.stringify({ error: brokenHint(e.slugs.map((x) => (e.kind === "about" ? "关于我" : x))), broken: true }));
        throw e;
      }
      return send(res, 404, JSON.stringify({ error: "unknown wiki route" }));
    }

    if (req.method === "GET") {
      // First screen IS the assistant (M4). Speaking practice lives at /practice; brief at /brief.
      // First run: nothing works without the required keys. Data copies only do this when a test asks for it.
      // docs/gohan/21 §3, D1: the 设置 dialog is gone — an old link to it opens the 设置 page's 需要处理
      if (url.pathname === "/" && url.searchParams.has("settings")) { res.writeHead(302, { location: "/connections#status" }); return res.end(); }
      if (url.pathname === "/" && connections.needsSetup() && (!process.env.SP_DATA_DIR || process.env.SP_FIRST_RUN === "1")) {
        res.writeHead(302, { location: "/connections" });
        return res.end();
      }
      if (url.pathname === "/") return serveStatic(res, "/assistant.html");
      if (url.pathname === "/connections" || url.pathname === "/settings") return serveStatic(res, "/connections.html"); // 设置 (21 §2)
      if (url.pathname === "/practice") return serveStatic(res, "/session.html");
      // 核对项目说法 is the author's tool (author 2026-11-11): without REPO_PATH it says what it needs instead of an empty form
      if (url.pathname === "/brief") return serveStatic(res, configuredRepoPath() ? "/index.html" : "/brief-off.html");
      // the tool's file by its own name goes through the same gate (integration review S3: it bypassed REPO_PATH)
      if (url.pathname === "/index.html") { res.writeHead(302, { location: "/brief" }); return res.end(); }
      // docs/gohan/49 §1.2: four layers — 对话 / · 烂笔头 /ink · 工具 /tools · 任务 /tasks. The old /wiki address redirects
      // (the browser keeps the #… part across a redirect); API paths, data folders and internal names are unchanged.
      if (url.pathname === "/wiki") { res.writeHead(302, { location: "/ink" + url.search }); return res.end(); }
      if (url.pathname === "/ink") return serveStatic(res, "/wiki.html");
      if (url.pathname === "/tools") return serveStatic(res, "/tools.html");
      if (url.pathname === "/tasks") return serveStatic(res, "/tasks.html");
      if (url.pathname.startsWith("/vendor/")) return serveVendor(res, url.pathname);
      return serveStatic(res, url.pathname);
    }
    send(res, 405, "method not allowed", "text/plain");
  } catch (err: any) {
    // PLAN_IMPROVE 1.1: a broken / unreadable store is a plain refusal, not a crash
    if (err instanceof StoreBroken || err instanceof StoreUnreadable) return send(res, 409, JSON.stringify({ error: err.message, broken: true }));
    send(res, err?.status === 413 ? 413 : 500, JSON.stringify({ error: err?.message ?? String(err) }));
  }
});

// 127.0.0.1 only: the LAN can't reach this server at all (PLAN_M5 D7).
server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  Gohan`);
  console.log(`  assistant          http://localhost:${PORT}/`);
  console.log(`  practice cockpit   http://localhost:${PORT}/practice`);
  console.log(`  M0 brief viewer    http://localhost:${PORT}/brief`);
  console.log(`  ink (notes)        http://localhost:${PORT}/ink\n`);
});
